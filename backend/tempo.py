"""BPM / tempo estimation with 3-tier automatic fallback and offline batch rescan.

Backend priority (``backend="auto"``):
1. ``md_beat_this`` (ISMIR 2026 Masked Diffusion beat/downbeat tracker, optional PyTorch)
   — preferred automatically when CUDA/MPS GPU is available.
2. ``deeprhythm`` (compact 5MB HCQM CNN, optional PyTorch)
   — preferred automatically on CPU-only machines (~0.2s/track) and as GPU fallback.
3. ``dsp`` (pure FFmpeg + NumPy + SciPy multi-band Log-Mel local-window autocorrelation)
   — zero extra dependencies, always available as final fallback.

All backends accept in-memory decoded PCM from FFmpeg (never writing decrypted
proprietary audio to disk).
"""

from __future__ import annotations

import argparse
import contextlib
import importlib.util
import os
import subprocess
import sys
import threading
import time
import warnings
from bisect import bisect_right
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Any, Callable, Iterator

import numpy as np
from scipy.ndimage import uniform_filter1d

from config import DEFAULT_DB_PATH, MIN_DURATION_SEC, DEFAULT_PROXY_URL, resolve_ffmpeg_exe
from task_control import stop_requested

DECODE_SR = 22050
DEFAULT_WINDOW_SEC = 120.0
MD_SNIPPET_SEC = 120.0
MD_DEFAULT_STEPS = 4
MD_DEFAULT_CHECKPOINT = "run1"
DEEPRHYTHM_MIN_CONFIDENCE = 0.18
MD_MIN_CONFIDENCE = 0.25

VALID_BACKENDS = ("auto", "md_beat_this", "deeprhythm", "dsp")

_MODEL_LOCK = threading.Lock()
_MODEL_CACHE: dict[tuple[Any, ...], Any] = {}
_WARNED_BACKENDS: set[str] = set()
_DSP_FB_CACHE: dict[tuple[int, int], tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]] = {}


def tempo_range(bpm: float) -> str:
    return (
        "very_slow",
        "slow",
        "mid_slow",
        "moderate",
        "upbeat",
        "fast",
        "extreme_fast",
    )[bisect_right((65, 85, 105, 125, 145, 175), bpm)]


def clear_model_cache() -> None:
    """Release cached neural models (mainly for tests or freeing VRAM)."""
    with _MODEL_LOCK:
        _MODEL_CACHE.clear()
        _WARNED_BACKENDS.clear()


def _has_package(name: str) -> bool:
    try:
        return importlib.util.find_spec(name) is not None
    except (ImportError, ValueError):
        return False


def _detect_torch_device(preferred: str | None = None) -> str:
    if preferred and preferred != "auto":
        return preferred
    if not _has_package("torch"):
        return "cpu"
    try:
        import torch

        if torch.cuda.is_available():
            return "cuda"
        if getattr(torch.backends, "mps", None) and torch.backends.mps.is_available():
            return "mps"
    except Exception:
        pass
    return "cpu"


def resolve_backend_chain(backend: str = "auto", device: str | None = None) -> list[str]:
    """Return ordered list of backends to attempt."""
    req = (backend or "auto").strip().lower()
    if req == "auto":
        env_req = os.environ.get("SONORA_BPM_BACKEND", "").strip().lower()
        if env_req in VALID_BACKENDS and env_req != "auto":
            req = env_req

    if req != "auto":
        if req not in VALID_BACKENDS:
            raise ValueError(f"Unsupported BPM backend: {backend!r} (expected one of {VALID_BACKENDS})")
        return [req]

    dev = _detect_torch_device(device)
    has_torch = _has_package("torch")
    has_md = has_torch and _has_package("md_beat_this")
    has_dr = has_torch and _has_package("deeprhythm")

    chain: list[str] = []
    if dev in ("cuda", "mps"):
        if has_md:
            chain.append("md_beat_this")
        if has_dr:
            chain.append("deeprhythm")
    else:
        # On CPU-only hosts, deeprhythm (~0.2s/track) is ~60x faster than md_beat_this.
        if has_dr:
            chain.append("deeprhythm")
        if has_md:
            chain.append("md_beat_this")
    chain.append("dsp")
    return chain


@contextlib.contextmanager
def _with_default_proxy() -> Iterator[None]:
    """Temporarily expose DEFAULT_PROXY_URL for first-time weight download if unset."""
    if not DEFAULT_PROXY_URL:
        yield
        return
    saved: dict[str, str | None] = {}
    for key in ("HTTPS_PROXY", "HTTP_PROXY"):
        if not os.environ.get(key):
            saved[key] = None
            os.environ[key] = DEFAULT_PROXY_URL
    try:
        yield
    finally:
        for key in saved:
            os.environ.pop(key, None)


def _warn_once(backend_name: str, exc: Exception) -> None:
    if backend_name not in _WARNED_BACKENDS:
        _WARNED_BACKENDS.add(backend_name)
        print(f"[BPM WARN] backend={backend_name} unavailable ({exc}); falling back.", file=sys.stderr, flush=True)


# ---------------------------------------------------------------------------
# Pure NumPy + SciPy DSP Estimator (Tier 3 / zero-PyTorch fallback)
# ---------------------------------------------------------------------------
def _get_dsp_filterbank(sr: int, n_fft: int) -> tuple[np.ndarray, np.ndarray, np.ndarray, np.ndarray, np.ndarray]:
    key = (sr, n_fft)
    cached = _DSP_FB_CACHE.get(key)
    if cached is not None:
        return cached

    n_mels = 32
    fmin = 30.0
    fmax = min(7800.0, sr * 0.49)
    freqs = np.fft.rfftfreq(n_fft, d=1.0 / sr)
    m_min = 2595.0 * np.log10(1.0 + fmin / 700.0)
    m_max = 2595.0 * np.log10(1.0 + fmax / 700.0)
    mels = np.linspace(m_min, m_max, n_mels + 2)
    hz = 700.0 * (10.0 ** (mels / 2595.0) - 1.0)

    fb = np.zeros((n_mels, len(freqs)), dtype=np.float32)
    for m in range(n_mels):
        lo, mid, hi = hz[m], hz[m + 1], hz[m + 2]
        up = (freqs - lo) / max(1e-6, mid - lo)
        dn = (hi - freqs) / max(1e-6, hi - mid)
        fb[m] = np.maximum(0.0, np.minimum(up, dn))
    row_sum = fb.sum(axis=1, keepdims=True)
    fb /= np.where(row_sum > 1e-6, row_sum, 1.0)

    centers = hz[1:-1]
    low_mask = centers <= 250.0
    if not np.any(low_mask):
        low_mask[:4] = True
    mid_mask = (centers > 250.0) & (centers <= min(2200.0, fmax * 0.65))
    if not np.any(mid_mask):
        mid_mask = ~low_mask
    hi_mask = centers > min(2200.0, fmax * 0.65)
    if not np.any(hi_mask):
        hi_mask = mid_mask
    win = np.hanning(n_fft).astype(np.float32)

    entry = (win, fb, low_mask, mid_mask, hi_mask)
    _DSP_FB_CACHE[key] = entry
    return entry


def _windowed_autocorr(env: np.ndarray, fps: float, max_lag: int) -> np.ndarray | None:
    n = len(env)
    win_frames = int(round(16.0 * fps))
    hop_frames = int(round(8.0 * fps))
    if n < max_lag + int(fps):
        return None
    if n <= win_frames:
        starts = [0]
    else:
        s0 = int(n * 0.08)
        s1 = max(s0 + 1, int(n * 0.92) - win_frames)
        starts = list(range(s0, s1 + 1, hop_frames)) or [max(0, (n - win_frames) // 2)]

    acs: list[np.ndarray] = []
    energies: list[float] = []
    for st in starts:
        seg = env[st : st + win_frames]
        if len(seg) < max_lag + int(0.5 * fps):
            continue
        e = float(np.mean(seg ** 2))
        if e < 1e-8:
            continue
        energies.append(e)
        s = seg - seg.mean()
        nfft = 1 << (2 * len(s) - 1).bit_length()
        raw = np.fft.irfft(np.abs(np.fft.rfft(s, nfft)) ** 2, nfft)[: max_lag + 1]
        if raw[0] <= 1e-12:
            continue
        denom = np.arange(len(s), len(s) - max_lag - 1, -1, dtype=np.float64)
        ac = (raw / denom) / (raw[0] / len(s))
        acs.append(ac)
    if not acs:
        return None
    med_e = float(np.median(energies))
    kept = [a for a, e in zip(acs, energies) if e >= 0.30 * med_e] or acs
    return np.median(np.stack(kept, axis=0), axis=0).astype(np.float64)


def _quad_interp(arr: np.ndarray, pos: np.ndarray) -> np.ndarray:
    k = np.clip(np.round(pos).astype(int), 1, len(arr) - 2)
    dx = pos - k
    y0, y1, y2 = arr[k - 1], arr[k], arr[k + 1]
    return y1 + 0.5 * dx * (y2 - y0) + 0.5 * (dx ** 2) * (y2 - 2.0 * y1 + y0)


def estimate(x: np.ndarray, sr: int = 8000) -> tuple[float, float] | None:
    """Estimate (bpm, confidence) using pure NumPy + SciPy multi-band local autocorrelation."""
    x = np.asarray(x, dtype=np.float32)
    if x.ndim > 1:
        x = x.mean(axis=-1)
    if len(x) < sr * 10:
        return None

    # Cap ultra-long buffers to center 4 minutes
    max_samples = sr * 240
    if len(x) > max_samples:
        st = (len(x) - max_samples) // 2
        x = x[st : st + max_samples]

    # Target ~64ms STFT window and ~200 fps hop across any sample rate
    n_fft = 1 << max(9, int(np.ceil(np.log2(max(512, sr * 0.06)))))
    hop = max(1, int(round(sr / 200.0)))
    fps = sr / float(hop)
    if len(x) < n_fft + hop * 10:
        return None

    win, mel_fb, low_mask, mid_mask, hi_mask = _get_dsp_filterbank(sr, n_fft)
    n_frames = 1 + (len(x) - n_fft) // hop
    strides = (x.strides[0] * hop, x.strides[0])
    frames = np.lib.stride_tricks.as_strided(x, shape=(n_frames, n_fft), strides=strides)
    mag = np.abs(np.fft.rfft(frames * win[None, :], axis=1)).astype(np.float32)
    mel = np.log1p(25.0 * (mag @ mel_fb.T))
    df = np.maximum(mel[1:] - mel[:-1], 0.0)

    low_flux = df[:, low_mask].mean(axis=1)
    mid_flux = df[:, mid_mask].mean(axis=1)
    hi_flux = df[:, hi_mask].mean(axis=1)
    full_flux = 0.45 * low_flux + 0.30 * mid_flux + 0.25 * hi_flux

    bg_size = max(11, int(round(0.4 * fps)) | 1)

    def _clean_env(f: np.ndarray) -> np.ndarray:
        bg = uniform_filter1d(f, size=bg_size, mode="nearest")
        e = np.maximum(f - bg, 0.0)
        cap = float(np.percentile(e, 99.5))
        if cap > 1e-6:
            e = np.minimum(e, cap)
        return e.astype(np.float64)

    env_full = _clean_env(full_flux)
    env_low = _clean_env(low_flux)
    if float(env_full.max()) < 0.005:
        return None

    max_lag = int(fps * 60.0 / 48.0 * 4) + 10
    ac_full = _windowed_autocorr(env_full, fps, max_lag)
    ac_low = _windowed_autocorr(env_low, fps, max_lag)
    if ac_full is None:
        return None
    if ac_low is None:
        ac_low = ac_full

    ac_f = uniform_filter1d(ac_full, size=3)
    ac_l = uniform_filter1d(ac_low, size=3)
    lags_idx = np.arange(len(ac_f), dtype=np.float64)

    bpms = np.arange(52.0, 215.1, 0.25)
    lag = (60.0 * fps) / bpms

    def _comb_vec(ac: np.ndarray, lg: np.ndarray) -> np.ndarray:
        return (
            0.45 * np.interp(lg, lags_idx, ac)
            + 0.30 * np.interp(lg * 2.0, lags_idx, ac)
            + 0.15 * np.interp(lg * 3.0, lags_idx, ac)
            + 0.10 * np.interp(lg * 4.0, lags_idx, ac)
        )

    strength = 0.65 * _comb_vec(ac_f, lag) + 0.35 * _comb_vec(ac_l, lag)

    # Broad flat-top prior across [68, 176] BPM, gentle taper outside
    prior = np.ones_like(bpms)
    slow_mask = bpms < 68.0
    fast_mask = bpms > 176.0
    prior[slow_mask] = np.exp(-1.5 * np.log2(bpms[slow_mask] / 68.0) ** 2)
    prior[fast_mask] = np.exp(-1.5 * np.log2(bpms[fast_mask] / 176.0) ** 2)
    score = strength * prior

    best_i = int(np.argmax(score))
    best_bpm = float(bpms[best_i])

    def _eval_at(b: float) -> tuple[float, float, float]:
        lg = (60.0 * fps) / b
        s_f = sum(w * float(np.interp(lg * k, lags_idx, ac_f)) for k, w in ((1, 0.45), (2, 0.30), (3, 0.15), (4, 0.10)))
        s_l = sum(w * float(np.interp(lg * k, lags_idx, ac_l)) for k, w in ((1, 0.45), (2, 0.30), (3, 0.15), (4, 0.10)))
        p1_f = float(np.interp(lg, lags_idx, ac_f))
        p1_l = float(np.interp(lg, lags_idx, ac_l))
        return 0.65 * s_f + 0.35 * s_l, p1_f, p1_l

    # Symmetric octave & 3/2 harmonic disambiguation
    if best_bpm >= 128.0 and best_bpm / 2.0 >= 56.0:
        s_cur, p1f_cur, p1l_cur = _eval_at(best_bpm)
        s_half, p1f_half, p1l_half = _eval_at(best_bpm / 2.0)
        if (p1l_half > p1l_cur * 1.12 and s_half >= s_cur * 0.88) or (
            p1f_half > p1f_cur * 1.18 and s_half >= s_cur * 0.90
        ):
            best_bpm = best_bpm / 2.0
    elif best_bpm <= 92.0 and best_bpm * 2.0 <= 190.0:
        s_cur, p1f_cur, p1l_cur = _eval_at(best_bpm)
        s_dbl, p1f_dbl, p1l_dbl = _eval_at(best_bpm * 2.0)
        if p1f_dbl > 0.78 * p1f_cur and s_dbl >= 0.88 * s_cur and p1l_dbl >= 0.75 * p1l_cur:
            best_bpm = best_bpm * 2.0

    if 85.0 <= best_bpm <= 135.0 and best_bpm * 1.5 <= 200.0:
        s_cur, p1f_cur, _ = _eval_at(best_bpm)
        s_32, p1f_32, _ = _eval_at(best_bpm * 1.5)
        if p1f_32 > p1f_cur * 1.10 and s_32 >= s_cur * 0.92:
            best_bpm = best_bpm * 1.5

    # Sub-frame quadratic peak refinement (+-1.5 BPM, 0.05 step)
    ac_mix = 0.65 * ac_f + 0.35 * ac_l
    fine_bpms = np.arange(max(50.0, best_bpm - 1.5), min(220.0, best_bpm + 1.5), 0.05)
    fine_lag = (60.0 * fps) / fine_bpms
    fine_str = (
        0.45 * _quad_interp(ac_mix, fine_lag)
        + 0.30 * _quad_interp(ac_mix, fine_lag * 2.0)
        + 0.15 * _quad_interp(ac_mix, fine_lag * 3.0)
        + 0.10 * _quad_interp(ac_mix, fine_lag * 4.0)
    )
    fi = int(np.argmax(fine_str))
    final_bpm = float(fine_bpms[fi])
    final_str = float(fine_str[fi])

    lo_bg = int(round(fps * 60.0 / 240.0))
    hi_bg = min(len(ac_mix), int(round(fps * 60.0 / 30.0)))
    bg_slice = ac_mix[lo_bg:hi_bg]
    med = float(np.median(bg_slice))
    mad = float(np.median(np.abs(bg_slice - med))) + 1e-6
    snr = (final_str - med) / (1.4826 * mad)
    if final_str < 0.09 or snr < 2.8:
        return None
    conf = max(0.0, min(1.0, (final_str - 0.08) / 0.35))
    return round(final_bpm, 1), round(conf, 3)


# ---------------------------------------------------------------------------
# Neural Backend Tier 1: md_beat_this (ISMIR 2026)
# ---------------------------------------------------------------------------
def beats_to_bpm(beats: np.ndarray) -> tuple[float | None, float]:
    """Convert beat timestamps (seconds) to continuous (bpm, confidence).

    Uses a 10%-90% trimmed mean of inlier inter-beat intervals to eliminate the
    50 fps (20ms) frame-grid quantization inherent in single-step medians.
    """
    beats = np.asarray(beats, dtype=np.float64)
    if len(beats) < 8:
        return None, 0.0
    ibis = np.diff(beats)
    valid = ibis[(ibis >= 0.22) & (ibis <= 2.0)]
    if len(valid) < 6:
        return None, 0.0
    med = float(np.median(valid))
    inliers = valid[np.abs(valid - med) <= 0.12 * med]
    if len(inliers) < 6:
        return None, 0.0
    lo, hi = np.percentile(inliers, [10, 90])
    core = inliers[(inliers >= lo) & (inliers <= hi)]
    mean_ibi = float(np.mean(core)) if len(core) else float(np.mean(inliers))
    if mean_ibi <= 1e-6:
        return None, 0.0
    bpm = 60.0 / mean_ibi
    inlier_ratio = len(inliers) / max(1, len(ibis))
    rel_mad = float(np.median(np.abs(inliers - med))) / max(1e-6, med)
    conf = max(0.0, min(1.0, inlier_ratio * (1.0 - min(1.0, rel_mad * 5.0))))
    if conf < MD_MIN_CONFIDENCE:
        return None, round(conf, 3)
    return round(bpm, 1), round(conf, 3)


def _get_md_beat_this(device: str, steps: int = MD_DEFAULT_STEPS, checkpoint: str = MD_DEFAULT_CHECKPOINT):
    key = ("md_beat_this", device, steps, checkpoint)
    with _MODEL_LOCK:
        model = _MODEL_CACHE.get(key)
        if model is not None:
            return model
        with _with_default_proxy():
            from md_beat_this.inference import Audio2Beats

            model = Audio2Beats(
                checkpoint_path=checkpoint,
                device=device,
                steps=steps,
                snippets=True,
                num_models=1,
            )
        _MODEL_CACHE[key] = model
        return model


def _estimate_md_beat_this(
    pcm: np.ndarray,
    sr: int,
    device: str,
    full_track: bool = False,
    steps: int = MD_DEFAULT_STEPS,
) -> dict[str, Any]:
    model = _get_md_beat_this(device=device, steps=steps)
    sig = pcm
    if not full_track:
        max_len = int(round(MD_SNIPPET_SEC * sr))
        if len(sig) > max_len:
            # Start from 0s (intro -> verse -> chorus 1) so block-autoregressive chunks stay phrase-aligned.
            sig = sig[:max_len]
    beats, downbeats = model(sig, sr)
    bpm, conf = beats_to_bpm(beats)
    return {
        "bpm": bpm,
        "confidence": conf,
        "backend": "md_beat_this",
        "beats": int(len(beats)),
        "downbeats": int(len(downbeats)),
    }


# ---------------------------------------------------------------------------
# Neural Backend Tier 2: deeprhythm (lightweight HCQM CNN, CPU & GPU fast)
# ---------------------------------------------------------------------------
def _get_deeprhythm(device: str):
    key = ("deeprhythm", device)
    with _MODEL_LOCK:
        pred = _MODEL_CACHE.get(key)
        if pred is not None:
            return pred
        with _with_default_proxy():
            from deeprhythm import DeepRhythmPredictor

            pred = DeepRhythmPredictor(device=device, quiet=True)
        _MODEL_CACHE[key] = pred
        return pred


def _estimate_deeprhythm(pcm: np.ndarray, sr: int, device: str) -> dict[str, Any]:
    import torch
    from deeprhythm.audio_proc.hcqm import compute_hcqm
    from deeprhythm.utils import split_audio

    pred = _get_deeprhythm(device=device)
    clips = split_audio(pcm, sr)
    if clips is None or len(clips) == 0:
        return {"bpm": None, "confidence": 0.0, "backend": "deeprhythm", "beats": 0, "downbeats": 0}
    with warnings.catch_warnings():
        warnings.filterwarnings("ignore", message="Using padding='same' with even kernel lengths")
        with torch.no_grad():
            inp = compute_hcqm(clips.to(pred.device), *pred.specs).permute(0, 3, 1, 2).to(pred.device)
            probs = torch.softmax(pred.model(inp), dim=1).mean(dim=0).cpu().numpy()

    idx = int(np.argmax(probs))
    conf = float(probs[idx])
    if conf < DEEPRHYTHM_MIN_CONFIDENCE:
        return {"bpm": None, "confidence": round(conf, 3), "backend": "deeprhythm", "beats": 0, "downbeats": 0}

    # Probability-weighted bin-center expectation (+0.5 fixes upstream floor bias)
    lo = max(0, idx - 2)
    hi = min(len(probs), idx + 3)
    weights = probs[lo:hi]
    centers = 30.0 + np.arange(lo, hi, dtype=np.float64) + 0.5
    bpm = float(np.sum(weights * centers) / max(1e-12, float(np.sum(weights))))
    return {
        "bpm": round(bpm, 1),
        "confidence": round(conf, 3),
        "backend": "deeprhythm",
        "beats": 0,
        "downbeats": 0,
    }


# ---------------------------------------------------------------------------
# Audio decoding & unified analyze entrypoint
# ---------------------------------------------------------------------------
def decode_pcm_mono(
    path: Path,
    duration: float | None = None,
    *,
    sr: int = DECODE_SR,
    full_track: bool = False,
    window_sec: float = DEFAULT_WINDOW_SEC,
) -> np.ndarray | None:
    """Decode mono float32 PCM via FFmpeg (in-memory decryption for proprietary formats)."""
    from audio_decrypt import DecryptorNotFoundError, prepare_audio_input

    try:
        in_path, data = prepare_audio_input(path)
    except DecryptorNotFoundError:
        return None

    cmd = [resolve_ffmpeg_exe(), "-v", "error", "-threads", "1"]
    cmd += ["-i", "pipe:0"] if in_path is None else ["-i", str(in_path)]
    if not full_track:
        cmd += ["-t", f"{window_sec:.2f}"]

    cmd += ["-vn", "-ac", "1", "-ar", str(sr), "-f", "f32le", "-"]
    pcm_bytes = subprocess.run(
        cmd, input=data, capture_output=True, check=True, timeout=90
    ).stdout
    if not pcm_bytes:
        return None
    return np.frombuffer(pcm_bytes, dtype="<f4").copy()


def estimate_from_pcm(
    pcm: np.ndarray,
    sr: int = DECODE_SR,
    *,
    backend: str = "auto",
    device: str | None = None,
    full_track: bool = False,
) -> dict[str, Any]:
    """Run BPM estimation on decoded mono PCM with automatic fallback when backend='auto'."""
    chain = resolve_backend_chain(backend=backend, device=device)
    dev = _detect_torch_device(device)
    allow_fallback = (backend or "auto").strip().lower() == "auto"

    last_exc: Exception | None = None
    for name in chain:
        try:
            if name == "md_beat_this":
                return _estimate_md_beat_this(pcm, sr, device=dev, full_track=full_track)
            if name == "deeprhythm":
                return _estimate_deeprhythm(pcm, sr, device=dev)
            if name == "dsp":
                res = estimate(pcm, sr=sr)
                if res is None:
                    return {"bpm": None, "confidence": 0.0, "backend": "dsp", "beats": 0, "downbeats": 0}
                return {"bpm": res[0], "confidence": res[1], "backend": "dsp", "beats": 0, "downbeats": 0}
        except Exception as exc:
            last_exc = exc
            if not allow_fallback:
                raise
            _warn_once(name, exc)

    if last_exc is not None:
        raise last_exc
    return {"bpm": None, "confidence": 0.0, "backend": "none", "beats": 0, "downbeats": 0}


def analyze_detailed(
    path: Path,
    duration: float | None = None,
    *,
    backend: str = "auto",
    device: str | None = None,
    full_track: bool = False,
) -> dict[str, Any]:
    """Decode audio and estimate BPM, returning detailed metadata dict."""
    chain = resolve_backend_chain(backend=backend, device=device)
    sr = 16000 if chain == ["dsp"] else DECODE_SR
    pcm = decode_pcm_mono(path, duration=duration, sr=sr, full_track=full_track)
    if pcm is None or len(pcm) == 0:
        return {"bpm": None, "confidence": 0.0, "backend": "none", "beats": 0, "downbeats": 0}
    return estimate_from_pcm(pcm, sr=sr, backend=backend, device=device, full_track=full_track)


def analyze(
    path: Path,
    duration: float | None = None,
    *,
    backend: str = "auto",
    device: str | None = None,
    full_track: bool = False,
) -> tuple[float, float] | None:
    """Estimate (bpm, confidence) for an audio file, or None if pulse is weak/unreadable."""
    info = analyze_detailed(path, duration=duration, backend=backend, device=device, full_track=full_track)
    if info["bpm"] is None:
        return None
    return float(info["bpm"]), float(info["confidence"])


# ---------------------------------------------------------------------------
# Offline Batch Rescan & CLI (mirrors backend/chorus.py)
# ---------------------------------------------------------------------------
def _flush_bpm_updates(db_path: Path, updates: list[tuple[float | None, str, int]]) -> None:
    from db import get_connection

    conn = get_connection(db_path)
    try:
        conn.executemany(
            "UPDATE tracks SET bpm = ?, updated_at = ? WHERE id = ?",
            updates,
        )
        conn.commit()
    finally:
        conn.close()


def scan_library_bpm(
    db_path: Path = DEFAULT_DB_PATH,
    *,
    backend: str = "auto",
    device: str | None = None,
    workers: int = 2,
    force: bool = False,
    limit: int = 0,
    full_track: bool = False,
    progress_cb: Callable[[int, int, str], None] | None = None,
) -> dict[str, Any]:
    """Compute or refresh BPM for library tracks >= 60s without calling Gemini API."""
    from db import get_connection, utc_now_iso


    conn = get_connection(db_path)
    try:
        t_cols = {r[1] for r in conn.execute("PRAGMA table_info(tracks)")}
        if "bpm" not in t_cols:
            conn.execute("ALTER TABLE tracks ADD COLUMN bpm REAL")
            conn.commit()
        miss_sql = "AND COALESCE(is_missing, 0) = 0" if "is_missing" in t_cols else ""
        where = f"is_duplicate = 0 {miss_sql} AND (duration_sec IS NULL OR duration_sec >= ?)"
        if not force:
            where += " AND bpm IS NULL"
        sql = f"SELECT id, file_path, title, duration_sec FROM tracks WHERE {where} ORDER BY id ASC"
        rows = conn.execute(sql, (MIN_DURATION_SEC,)).fetchall()
        if limit > 0:
            rows = rows[:limit]
    finally:
        conn.close()

    total = len(rows)
    if total == 0:
        return {"total": 0, "done": 0, "detected": 0, "unknown": 0, "failed": 0, "backends": {}}

    chain = resolve_backend_chain(backend=backend, device=device)
    dev = _detect_torch_device(device)
    uses_gpu = dev in ("cuda", "mps") and chain[0] in ("md_beat_this", "deeprhythm")
    sr = 16000 if chain == ["dsp"] else DECODE_SR

    done = 0
    detected = 0
    unknown = 0
    failed = 0
    backend_counts: dict[str, int] = {}
    pending_updates: list[tuple[float | None, str, int]] = []

    def _record_result(tid: int, title: str, info: dict[str, Any]) -> None:
        nonlocal done, detected, unknown
        done += 1
        bpm_val = info["bpm"]
        used_be = str(info.get("backend") or "none")
        backend_counts[used_be] = backend_counts.get(used_be, 0) + 1
        if bpm_val is not None:
            detected += 1
        else:
            unknown += 1
        pending_updates.append((bpm_val, utc_now_iso(), tid))
        if progress_cb:
            bpm_str = f"{bpm_val:.1f} BPM" if bpm_val is not None else "None"
            progress_cb(done, total, f"[BPM OK] {title} -> {bpm_str} ({used_be}, conf={info['confidence']:.2f})")
        if len(pending_updates) >= 20:
            _flush_bpm_updates(db_path, pending_updates)
            pending_updates.clear()

    if uses_gpu:
        # Overlap CPU FFmpeg decoding in a bounded prefetch queue with single-thread GPU inference.
        prefetch = max(1, min(4, workers))
        with ThreadPoolExecutor(max_workers=prefetch) as decoder_pool:
            future_queue: list[tuple[Any, Any]] = []
            row_iter = iter(rows)

            def _submit_next() -> bool:
                try:
                    r = next(row_iter)
                except StopIteration:
                    return False
                fpath = Path(r["file_path"])
                fut = decoder_pool.submit(
                    decode_pcm_mono, fpath, r["duration_sec"], sr=sr, full_track=full_track
                )
                future_queue.append((r, fut))
                return True

            for _ in range(prefetch * 2):
                if not _submit_next():
                    break

            while future_queue:
                if stop_requested():
                    break
                r, fut = future_queue.pop(0)
                _submit_next()
                fpath = Path(r["file_path"])
                title = r["title"] or fpath.stem
                try:
                    if not fpath.is_file():
                        raise FileNotFoundError(str(fpath))
                    pcm = fut.result()
                    if pcm is None or len(pcm) == 0:
                        info = {"bpm": None, "confidence": 0.0, "backend": "none", "beats": 0, "downbeats": 0}
                    else:
                        info = estimate_from_pcm(pcm, sr=sr, backend=backend, device=dev, full_track=full_track)
                    _record_result(int(r["id"]), title, info)
                except Exception as exc:
                    done += 1
                    failed += 1
                    if progress_cb:
                        progress_cb(done, total, f"[BPM ERR] {title}: {exc}")
    else:
        def _work(r):
            fpath = Path(r["file_path"])
            if not fpath.is_file():
                raise FileNotFoundError(str(fpath))
            info = analyze_detailed(
                fpath, duration=r["duration_sec"], backend=backend, device=dev, full_track=full_track
            )
            return int(r["id"]), r["title"] or fpath.stem, info

        with ThreadPoolExecutor(max_workers=max(1, workers)) as ex:
            futs = [ex.submit(_work, r) for r in rows]
            for fut in as_completed(futs):
                if stop_requested():
                    break
                try:
                    tid, title, info = fut.result()
                    _record_result(tid, title, info)
                except Exception as exc:
                    done += 1
                    failed += 1
                    if progress_cb:
                        progress_cb(done, total, f"[BPM ERR] {exc}")

    if pending_updates:
        _flush_bpm_updates(db_path, pending_updates)

    return {
        "total": total,
        "done": done,
        "detected": detected,
        "unknown": unknown,
        "failed": failed,
        "backends": backend_counts,
    }


def main() -> int:
    from catalog import snapshot
    from db import DatabaseLockedError, acquire_db_lock

    parser = argparse.ArgumentParser(description="Local BPM detector & batch scanner for Sonora Atlas")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_scan = sub.add_parser("scan", help="Compute or refresh BPM for library tracks (>=60s)")
    p_scan.add_argument("--db", type=Path, default=DEFAULT_DB_PATH)
    p_scan.add_argument("--backend", choices=VALID_BACKENDS, default="auto")
    p_scan.add_argument("--device", default="auto", help="auto | cuda | mps | cpu")
    p_scan.add_argument("--workers", type=int, default=2)
    p_scan.add_argument("--force", action="store_true", help="Recompute tracks that already have BPM")
    p_scan.add_argument("--limit", type=int, default=0)
    p_scan.add_argument("--full", action="store_true", help="Analyze full track instead of 90-120s window")

    p_status = sub.add_parser("status", help="Show BPM coverage and available backends")
    p_status.add_argument("--db", type=Path, default=DEFAULT_DB_PATH)

    p_test = sub.add_parser("analyze", aliases=["test"], help="Analyze a single audio file and print detailed output")
    p_test.add_argument("--path", type=Path, required=True)
    p_test.add_argument("--backend", choices=VALID_BACKENDS, default="auto")
    p_test.add_argument("--device", default="auto")
    p_test.add_argument("--full", action="store_true")

    args = parser.parse_args()

    if args.cmd == "status":
        chain = resolve_backend_chain("auto")
        dev = _detect_torch_device("auto")
        print(f"Auto backend chain: {' -> '.join(chain)} (device={dev})")
        if not args.db.is_file():
            print(f"Database not found: {args.db}")
            return 0
        with snapshot(args.db) as conn:
            t_cols = {r[1] for r in conn.execute("PRAGMA table_info(tracks)")}
            miss_sql = "AND COALESCE(is_missing, 0) = 0" if "is_missing" in t_cols else ""
            row = conn.execute(
                f"""
                SELECT COUNT(*) AS total,
                       COUNT(bpm) AS with_bpm
                FROM tracks
                WHERE is_duplicate = 0 {miss_sql} AND (duration_sec IS NULL OR duration_sec >= ?)
                """,
                (MIN_DURATION_SEC,),
            ).fetchone()
            print(f"Eligible tracks (>=60s): {row['total']} | with BPM: {row['with_bpm']} | missing: {row['total'] - row['with_bpm']}")
        return 0

    if args.cmd in ("analyze", "test"):
        t0 = time.perf_counter()
        info = analyze_detailed(args.path, backend=args.backend, device=args.device, full_track=args.full)
        dt = time.perf_counter() - t0
        bpm_s = f"{info['bpm']:.1f} ({tempo_range(info['bpm'])})" if info["bpm"] is not None else "None"
        print(
            f"File: {args.path.name} | BPM: {bpm_s} | conf={info['confidence']:.3f} | "
            f"backend={info['backend']} | beats={info['beats']} | downbeats={info['downbeats']} | {dt:.2f}s"
        )
        return 0

    t0 = time.perf_counter()
    chain = resolve_backend_chain(args.backend, args.device)
    print(f"Starting BPM scan | backend_chain={' -> '.join(chain)} | device={_detect_torch_device(args.device)}", flush=True)

    def _log(done: int, total: int, msg: str) -> None:
        if done <= 3 or done % 20 == 0 or done == total or "[BPM ERR]" in msg:
            print(f"[{done}/{total}] {msg}", flush=True)

    try:
        with acquire_db_lock(args.db):
            summary = scan_library_bpm(
                db_path=args.db,
                backend=args.backend,
                device=args.device,
                workers=args.workers,
                force=args.force,
                limit=args.limit,
                full_track=args.full,
                progress_cb=_log,
            )
    except DatabaseLockedError as exc:
        print(str(exc), file=sys.stderr)
        return 1

    print(f"Finished in {time.perf_counter() - t0:.1f}s: {summary}", flush=True)
    return 0 if summary["failed"] == 0 else 1


if __name__ == "__main__":
    raise SystemExit(main())
