"""Bounded local audio work. The caller owns the catalogue writer lock."""
from __future__ import annotations

from concurrent.futures import FIRST_COMPLETED, Future, ThreadPoolExecutor, wait
from pathlib import Path
from typing import Callable, Iterable, Iterator, TypeVar

from config import cache_for_database
from task_control import stop_requested

T = TypeVar("T")
R = TypeVar("R")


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
