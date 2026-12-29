"""Local offline chorus detector using centered Chroma + Log-Mel Self-Similarity Matrix.

Pure ffmpeg + numpy + scipy (zero paid API calls, zero PyTorch dependency).
Supports common formats (.mp3/.flac/.ogg/.wav/.m4a) directly, and optional
in-memory decryption plugins from ``backend/decryptors/`` for proprietary formats.
Tracks shorter than 60 seconds are skipped and play from 0:00.
"""

from __future__ import annotations

import argparse
import sqlite3
import subprocess
import sys
import time
from pathlib import Path
from typing import Callable

import numpy as np
from scipy.ndimage import uniform_filter1d

from audio_decrypt import DecryptorNotFoundError, prepare_audio_input
from config import DEFAULT_DB_PATH, MIN_DURATION_SEC, resolve_ffmpeg_exe
from local_analysis import completed_jobs
from catalog import snapshot
from db import DatabaseLockedError, acquire_db_lock, get_connection, utc_now_iso

SR = 11025
FRAME_SEC = 0.50
HOP_SEC = 0.25
CLIP_SEC = 18.0
MIN_LAG_SEC = 28.0
CHORUS_LEAD_SEC = 2.0

CHORUS_COLUMNS = (
    ("chorus_start_sec", "REAL"),
    ("chorus_confidence", "REAL"),
    ("chorus_method", "TEXT"),
)


def ensure_chorus_columns(conn: sqlite3.Connection) -> None:
    cols = {r[1] for r in conn.execute("PRAGMA table_info(tracks)")}
    for name, kind in CHORUS_COLUMNS:
        if name not in cols:
            conn.execute(f"ALTER TABLE tracks ADD COLUMN {name} {kind}")


def _build_chroma_filterbank(n_fft: int, sr: int) -> np.ndarray:
    freqs = np.fft.rfftfreq(n_fft, d=1.0 / sr)
    fb = np.zeros((12, len(freqs)), dtype=np.float32)
    valid = (freqs >= 65.0) & (freqs <= 2100.0)
    midi = 69.0 + 12.0 * np.log2(freqs[valid] / 440.0)
    chroma = np.mod(midi, 12.0)
    for c in range(12):
        dist = np.abs(chroma - c)
        dist = np.minimum(dist, 12.0 - dist)
        fb[c, valid] = np.maximum(0.0, 1.0 - dist)
    row_sum = fb.sum(axis=1, keepdims=True)
    fb /= np.where(row_sum > 1e-6, row_sum, 1.0)
    return fb


def _build_mel_filterbank(n_fft: int, sr: int, n_mels: int = 24) -> np.ndarray:
    freqs = np.fft.rfftfreq(n_fft, d=1.0 / sr)
    mel_min = 2595.0 * np.log10(1.0 + 50.0 / 700.0)
    mel_max = 2595.0 * np.log10(1.0 + (sr * 0.48) / 700.0)
    mels = np.linspace(mel_min, mel_max, n_mels + 2)
    hz = 700.0 * (10.0 ** (mels / 2595.0) - 1.0)
    fb = np.zeros((n_mels, len(freqs)), dtype=np.float32)
    for m in range(n_mels):
        lo, mid, hi = hz[m], hz[m + 1], hz[m + 2]
        up = (freqs - lo) / max(1e-6, mid - lo)
        dn = (hi - freqs) / max(1e-6, hi - mid)
        fb[m] = np.maximum(0.0, np.minimum(up, dn))
    return fb


# Precompute filterbanks once per process (exact same STFT grid for all tracks)
_N_FFT = int(round(FRAME_SEC * SR))
_HOP = int(round(HOP_SEC * SR))
_WINDOW = np.hanning(_N_FFT).astype(np.float32)
_FREQS = np.fft.rfftfreq(_N_FFT, d=1.0 / SR)
_CHROMA_FB = _build_chroma_filterbank(_N_FFT, SR)
_MEL_FB = _build_mel_filterbank(_N_FFT, SR, 24)
_HI_MASK = (_FREQS >= 800.0) & (_FREQS <= 3500.0)


def decode_mono_f32(path: Path, ext: str, ffmpeg_exe: str) -> np.ndarray:
    in_path, raw_bytes = prepare_audio_input(path)
    cmd = [
        ffmpeg_exe, "-y", "-hide_banner", "-loglevel", "error",
        "-i", str(in_path) if in_path is not None else "pipe:0",
        "-f", "f32le", "-acodec", "pcm_f32le",
        "-ac", "1", "-ar", str(SR),
        "pipe:1",
    ]
    proc = subprocess.run(cmd, input=raw_bytes, capture_output=True, check=True, timeout=180)
    return np.frombuffer(proc.stdout, dtype=np.float32)


def detect_chorus_from_samples(samples: np.ndarray) -> dict[str, float | str | None]:
    dur = len(samples) / SR
    if dur < MIN_DURATION_SEC or len(samples) < _N_FFT * 4:
        return {"chorus_start_sec": None, "confidence": 0.0, "method": "skipped_short"}

    n_frames = 1 + (len(samples) - _N_FFT) // _HOP
    strides = (samples.strides[0] * _HOP, samples.strides[0])
    frames = np.lib.stride_tricks.as_strided(samples, shape=(n_frames, _N_FFT), strides=strides)
    mag = np.abs(np.fft.rfft(frames * _WINDOW[None, :], axis=1)).astype(np.float32)

    # Zero-centered Chroma + Log-Mel timbre
    chroma = np.log1p(mag @ _CHROMA_FB.T)
    chroma -= chroma.mean(axis=0, keepdims=True)
    chroma -= chroma.mean(axis=1, keepdims=True)
    chroma = uniform_filter1d(chroma, size=3, axis=0)
    cn = np.linalg.norm(chroma, axis=1, keepdims=True)
    chroma /= np.where(cn > 1e-6, cn, 1.0)

    mel = np.log1p(mag @ _MEL_FB.T)
    mel -= mel.mean(axis=0, keepdims=True)
    mel = uniform_filter1d(mel, size=4, axis=0)
    mn = np.linalg.norm(mel, axis=1, keepdims=True)
    mel /= np.where(mn > 1e-6, mn, 1.0)

    rms = np.sqrt(np.mean(frames ** 2, axis=1) + 1e-10)
    log_rms = np.log1p(rms * 20.0)
    hi_e = np.log1p(np.sqrt(np.mean(mag[:, _HI_MASK] ** 2, axis=1)))

    def znorm(x: np.ndarray) -> np.ndarray:
        s = float(np.std(x))
        return (x - float(np.mean(x))) / (s if s > 1e-6 else 1.0)

    rms_z = znorm(log_rms)
    hi_z = znorm(hi_e)

    feat = np.concatenate([chroma * 0.78, mel * 0.62], axis=1).astype(np.float32)
    fn = np.linalg.norm(feat, axis=1, keepdims=True)
    feat /= np.where(fn > 1e-6, fn, 1.0)

    T = feat.shape[0]
    W = min(int(round(CLIP_SEC / HOP_SEC)), max(8, T // 4))
    min_lag = min(int(round(MIN_LAG_SEC / HOP_SEC)), max(8, T // 4))
    valid_len = max(1, T - W)

    # Cap matrix size for ultra-long tracks (>12 min) to keep memory & speed bounded
    if T > 2800:
        step = int(np.ceil(T / 2400))
        feat_s = feat[::step]
        Ts = feat_s.shape[0]
        Ws = max(6, W // step)
        min_lags = max(6, min_lag // step)
        ssm = feat_s @ feat_s.T
        baseline = float(np.median(ssm))
        best_rep_s = np.full(Ts, -1.0, dtype=np.float32)
        for lag in range(min_lags, Ts - Ws):
            diag = np.diagonal(ssm, offset=lag)
            if len(diag) < Ws:
                continue
            cs = np.concatenate(([0.0], np.cumsum(diag, dtype=np.float64)))
            seg_mean = (cs[Ws:] - cs[:-Ws]) / Ws
            m = len(seg_mean)
            best_rep_s[:m] = np.maximum(best_rep_s[:m], seg_mean)
            best_rep_s[lag : lag + m] = np.maximum(best_rep_s[lag : lag + m], seg_mean)
        best_rep = np.repeat(best_rep_s, step)[:T]
    else:
        ssm = feat @ feat.T
        baseline = float(np.median(ssm))
        best_rep = np.full(T, -1.0, dtype=np.float32)
        for lag in range(min_lag, T - W):
            diag = np.diagonal(ssm, offset=lag)
            if len(diag) < W:
                continue
            cs = np.concatenate(([0.0], np.cumsum(diag, dtype=np.float64)))
            seg_mean = (cs[W:] - cs[:-W]) / W
            m = len(seg_mean)
            best_rep[:m] = np.maximum(best_rep[:m], seg_mean)
            best_rep[lag : lag + m] = np.maximum(best_rep[lag : lag + m], seg_mean)

    comb_e = 0.60 * rms_z + 0.40 * hi_z
    cs_e = np.concatenate(([0.0], np.cumsum(comb_e, dtype=np.float64)))
    seg_e = ((cs_e[W:] - cs_e[:-W]) / W)[:valid_len]

    pre = int(round(3.5 / HOP_SEC))
    lift = np.zeros(valid_len, dtype=np.float32)
    if valid_len > pre + 2:
        cs_l = np.concatenate(([0.0], np.cumsum(comb_e, dtype=np.float64)))
        idx_arr = np.arange(pre, valid_len)
        post_m = (cs_l[idx_arr + pre] - cs_l[idx_arr]) / pre
        pre_m = (cs_l[idx_arr] - cs_l[idx_arr - pre]) / pre
        lift[pre:] = np.clip((post_m - pre_m).astype(np.float32), -1.5, 2.0)

    t_lo = int(0.14 * T)
    t_hi = min(valid_len - 1, int(0.72 * T))
    if t_hi <= t_lo:
        t_lo, t_hi = 0, valid_len - 1

    r_slice = best_rep[t_lo:t_hi]
    r_mean = float(np.mean(r_slice))
    r_std = float(np.std(r_slice)) or 1.0
    rep_z = (best_rep[:valid_len] - r_mean) / r_std

    early_bias = np.linspace(0.25, -0.15, valid_len, dtype=np.float32)
    salience = 1.25 * rep_z + 0.80 * seg_e + 0.35 * lift + early_bias
    salience[:t_lo] = -999.0
    salience[t_hi:] = -999.0

    best_t = int(np.argmax(salience))
    rep_sim = float(best_rep[best_t])
    conf = round(float(max(0.0, min(1.0, (rep_sim - baseline) / 0.38))), 3)

    method = "ssm_chorus" if conf >= 0.35 else "energy_peak"
    if method == "energy_peak":
        e_score = seg_e + 0.25 * lift
        e_score[: int(0.15 * T)] = -999.0
        e_score[min(valid_len - 1, int(0.72 * T)) :] = -999.0
        best_t = int(np.argmax(e_score))

    return {
        "chorus_start_sec": round(float(best_t * HOP_SEC), 2),
        "confidence": conf,
        "method": method,
    }


def analyze_track_chorus(path: Path, ext: str, duration_sec: float | None, ffmpeg_exe: str) -> dict[str, float | str | None]:
    if duration_sec is not None and duration_sec < MIN_DURATION_SEC:
        return {"chorus_start_sec": None, "confidence": 0.0, "method": "skipped_short"}
    try:
        samples = decode_mono_f32(path, ext.lower(), ffmpeg_exe)
    except DecryptorNotFoundError:
        return {"chorus_start_sec": None, "confidence": 0.0, "method": "skipped_no_decryptor"}
    return detect_chorus_from_samples(samples)


def scan_missing_chorus(
    db_path: Path = DEFAULT_DB_PATH,
    workers: int = 4,
    force: bool = False,
    limit: int = 0,
    progress_cb: Callable[[int, int, str], None] | None = None,
) -> dict[str, int]:
    ffmpeg_exe = resolve_ffmpeg_exe()

    conn = get_connection(db_path)
    try:
        ensure_chorus_columns(conn)
        t_cols = {r[1] for r in conn.execute("PRAGMA table_info(tracks)")}
        miss_sql = "AND COALESCE(is_missing, 0) = 0" if "is_missing" in t_cols else ""
        # Mark any short (<60s) tracks as skipped_short immediately
        conn.execute(
            f"""
            UPDATE tracks
            SET chorus_start_sec = NULL, chorus_confidence = 0.0, chorus_method = 'skipped_short'
            WHERE is_duplicate = 0 {miss_sql} AND duration_sec IS NOT NULL AND duration_sec < ?
            """,
            (MIN_DURATION_SEC,),
        )
        conn.commit()

        where = f"is_duplicate = 0 {miss_sql} AND (duration_sec IS NULL OR duration_sec >= ?)"
        if not force:
            where += " AND (chorus_method IS NULL OR chorus_method = '')"
        sql = f"SELECT id, file_path, ext, title, duration_sec FROM tracks WHERE {where} ORDER BY id ASC"
        rows = conn.execute(sql, (MIN_DURATION_SEC,)).fetchall()
        if limit > 0:
            rows = rows[:limit]
    finally:
        conn.close()

    total = len(rows)
    if total == 0:
        return {"total": 0, "done": 0, "failed": 0, "ssm": 0, "energy": 0}

    done = 0
    failed = 0
    ssm_cnt = 0
    energy_cnt = 0
    pending_updates: list[tuple[float | None, float, str, str, int]] = []

    def _work(r):
        fpath = Path(r["file_path"])
        if not fpath.is_file():
            raise FileNotFoundError(str(fpath))
        res = analyze_track_chorus(fpath, r["ext"], r["duration_sec"], ffmpeg_exe)
        return r["id"], r["title"] or fpath.stem, res

    for fut in completed_jobs(_work, rows, workers):
        done += 1
        try:
            tid, title, res = fut.result()
            method = str(res["method"])
            if method == "ssm_chorus":
                ssm_cnt += 1
            elif method == "energy_peak":
                energy_cnt += 1
            pending_updates.append((res["chorus_start_sec"], float(res["confidence"] or 0.0), method, utc_now_iso(), tid))
            if progress_cb:
                progress_cb(done, total, f"[CHORUS OK] {title} -> {res['chorus_start_sec']}s ({method})")
        except Exception as exc:
            failed += 1
            if progress_cb:
                progress_cb(done, total, f"[CHORUS ERR] {exc}")

        if len(pending_updates) >= 40:
            _flush_updates(db_path, pending_updates)
            pending_updates.clear()

    if pending_updates:
        _flush_updates(db_path, pending_updates)

    return {"total": total, "done": done, "failed": failed, "ssm": ssm_cnt, "energy": energy_cnt}


def _flush_updates(db_path: Path, updates: list[tuple]) -> None:
    conn = get_connection(db_path)
    try:
        conn.executemany(
            """
            UPDATE tracks
            SET chorus_start_sec = ?,
                chorus_confidence = ?,
                chorus_method = ?,
                updated_at = ?
            WHERE id = ?
            """,
            updates,
        )
        conn.commit()
    finally:
        conn.close()


def main() -> None:
    parser = argparse.ArgumentParser(description="Local chorus detector for Sonora Atlas")
    sub = parser.add_subparsers(dest="cmd", required=True)
    p_scan = sub.add_parser("scan", help="Compute chorus timestamps for library tracks")
    p_scan.add_argument("--db", type=Path, default=DEFAULT_DB_PATH)
    p_scan.add_argument("--workers", type=int, default=4)
    p_scan.add_argument("--force", action="store_true")
    p_scan.add_argument("--limit", type=int, default=0)

    p_status = sub.add_parser("status", help="Show chorus coverage stats")
    p_status.add_argument("--db", type=Path, default=DEFAULT_DB_PATH)
    args = parser.parse_args()

    if args.cmd == "status":
        with snapshot(args.db) as conn:
            if conn is None or "chorus_method" not in {r[1] for r in conn.execute("PRAGMA table_info(tracks)")}:
                print("尚无副歌数据，请先扫描音乐目录")
                return
            for r in conn.execute(
                "SELECT chorus_method, COUNT(*) c FROM tracks WHERE is_duplicate=0 GROUP BY chorus_method ORDER BY c DESC"
            ):
                print(r["chorus_method"], r["c"])
        return

    t0 = time.perf_counter()

    def _log(done: int, total: int, msg: str) -> None:
        if done == 1 or done % 50 == 0 or done == total or "[ERR]" in msg:
            print(f"[{done}/{total}] {msg}", flush=True)

    try:
        with acquire_db_lock(args.db):
            summary = scan_missing_chorus(
                db_path=args.db,
                workers=args.workers,
                force=args.force,
                limit=args.limit,
                progress_cb=_log,
            )
    except DatabaseLockedError as exc:
        print(str(exc), file=sys.stderr)
        raise SystemExit(1)
    print(f"Finished in {time.perf_counter()-t0:.1f}s: {summary}", flush=True)


if __name__ == "__main__":
    main()
