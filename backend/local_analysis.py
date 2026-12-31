"""Bounded local audio work. The caller owns the catalogue writer lock."""
from __future__ import annotations

import sqlite3
from contextlib import closing
from concurrent.futures import FIRST_COMPLETED, Future, ThreadPoolExecutor, wait
from pathlib import Path
from typing import Callable, Iterable, Iterator, TypeVar

import numpy as np

from config import MIN_DURATION_SEC, cache_for_database
from db import CHORUS_COLUMNS, ensure_track_columns, get_connection
from task_control import stop_requested

T = TypeVar("T")
R = TypeVar("R")


def mel_filterbank(freqs: np.ndarray, n_mels: int, fmin: float, fmax: float) -> tuple[np.ndarray, np.ndarray]:
    """Triangular filters and their centers in Hz. Only tempo normalizes the bands."""
    bounds = 2595.0 * np.log10(1.0 + np.array([fmin, fmax]) / 700.0)
    mels = np.linspace(*bounds, n_mels + 2)
    hz = 700.0 * (10.0 ** (mels / 2595.0) - 1.0)
    fb = np.empty((n_mels, len(freqs)), dtype=np.float32)
    for m in range(n_mels):
        lo, mid, hi = hz[m:m + 3]
        up = (freqs - lo) / max(1e-6, mid - lo)
        dn = (hi - freqs) / max(1e-6, hi - mid)
        fb[m] = np.maximum(0.0, np.minimum(up, dn))
    return fb, hz[1:-1]


def analysis_tracks(db_path: Path, *, chorus: bool, force: bool, limit: int) -> list[sqlite3.Row]:
    """Prepare a bounded selection, including for older catalogues missing analysis columns."""
    with closing(get_connection(db_path)) as conn, conn:
        fields = CHORUS_COLUMNS if chorus else (("bpm", "REAL"),)
        columns = ensure_track_columns(conn, fields)
        live = "is_duplicate = 0"
        if "is_missing" in columns:
            live += " AND COALESCE(is_missing, 0) = 0"
        if chorus:
            conn.execute(
                f"""UPDATE tracks SET chorus_start_sec = NULL, chorus_confidence = 0.0, chorus_method = 'skipped_short'
                    WHERE {live} AND duration_sec < ?""",
                (MIN_DURATION_SEC,),
            )
        where = f"{live} AND (duration_sec IS NULL OR duration_sec >= ?)"
        if not force:
            where += " AND (chorus_method IS NULL OR chorus_method = '')" if chorus else " AND bpm IS NULL"
        return conn.execute(
            f"SELECT id, file_path, title, duration_sec FROM tracks WHERE {where} ORDER BY id LIMIT ?",
            (MIN_DURATION_SEC, limit if limit > 0 else -1),
        ).fetchall()


def completed_jobs(work: Callable[[T], R], items: Iterable[T], workers: int) -> Iterator[Future[R]]:
    """Only enqueue work that can run now, including when the stop flag is set mid-scan."""
    workers = max(1, workers)
    remaining = iter(items)
    with ThreadPoolExecutor(max_workers=workers) as executor:
        pending = set()
        while True:
            while len(pending) < workers and not stop_requested():
                try:
                    task = next(remaining)
                except StopIteration:
                    break
                pending.add(executor.submit(work, task))
            if not pending:
                return
            finished, pending = wait(pending, return_when=FIRST_COMPLETED)
            yield from finished


def prepare_spectra(db_path: Path, tracks: list[tuple[int, Path]], workers: int) -> dict[str, int]:
    from viewer.spectrum import prepare_thumbnail, thumbnail_path

    cache = cache_for_database(db_path) / "spectra"
    missing = []
    failed = 0
    for tid, path in tracks:
        if stop_requested():
            break
        try:
            if not thumbnail_path(tid, path, cache).is_file():
                missing.append((tid, path))
        except OSError:
            failed += 1

    done = 0
    for future in completed_jobs(lambda item: prepare_thumbnail(*item, cache), missing, workers):
        try:
            future.result()
            done += 1
        except Exception as exc:
            failed += 1
            print(f"[WARN] 音高线生成失败，已跳过该曲：{exc}", flush=True)
        if done % 10 == 0 or done + failed >= len(missing):
            print(f"音高线已生成 {done} / {len(missing)}，失败 {failed}", flush=True)
    return {"spectra_generated": done, "spectra_failed": failed}
