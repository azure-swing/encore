"""Whole-track time/frequency thumbnails. Only the derived PNG goes to disk."""
from __future__ import annotations

import hashlib
import os
import subprocess
import tempfile
import threading
import time
from collections import OrderedDict
from dataclasses import dataclass
from pathlib import Path
from typing import BinaryIO

import numpy as np
from PIL import Image

from audio_decrypt import prepare_audio_input
from config import resolve_ffmpeg_exe

RATE = 44_100
FFT_SIZE = 4096
HOP = FFT_SIZE // 2
COLUMNS = 360
BANDS = 56
_WINDOW = np.hanning(FFT_SIZE).astype(np.float32)
# Log-spaced above the bass, with enough bandwidth for at least one FFT bin.
_EDGES = np.rint((np.geomspace(130, 20_100, BANDS + 1) - 100) * FFT_SIZE / RATE).astype(int)


def _spectrum(pcm: BinaryIO) -> np.ndarray:
    """Read mono s16le in bounded batches. Each window overlaps the next by 50%."""
    blocks = []
    tail = np.zeros(HOP, dtype=np.int16)
    while chunk := pcm.read(128 * HOP * 2):
        samples = np.frombuffer(chunk, dtype="<i2")
        # Keep the real end for the final half-window. Including padding here
        # would fade a sustained note if the last hop was only partially full.
        signal = np.concatenate((tail, samples))
        tail = signal[-HOP:].copy()
        pad = (-len(samples)) % HOP
        if pad:
            signal = np.pad(signal, (0, pad))
        frames = np.lib.stride_tricks.sliding_window_view(signal, FFT_SIZE)[::HOP]
        power = np.abs(np.fft.rfft(frames * _WINDOW, axis=1)) ** 2
        blocks.append(np.add.reduceat(power[:, :_EDGES[-1]], _EDGES[:-1], axis=1))
    if not blocks:
        raise ValueError("Empty audio stream")
    # The final overlapping window prevents the fade of the Hann window from
    # suppressing the very end of the recording.
    power = np.abs(np.fft.rfft(tail * _WINDOW[:HOP], n=FFT_SIZE)) ** 2
    blocks.append(np.add.reduceat(power[:_EDGES[-1]], _EDGES[:-1])[None, :])
    bands = np.concatenate(blocks, axis=0)
    # Pool power, not dB. Use decoded sample positions rather than tag duration.
    edges = np.linspace(0, len(bands), COLUMNS + 1, dtype=int)
    pooled = np.add.reduceat(bands, edges[:-1], axis=0) / np.maximum(1, np.diff(edges))[:, None]
    ref = np.percentile(pooled, 99.7)
    if ref <= 0:
        ref = pooled.max()
    if ref <= 0:
        return np.zeros((BANDS, COLUMNS), dtype=np.uint8)
    level = 10.0 * np.log10(np.maximum(pooled / ref, 1e-10))
    opacity = np.clip((level + 32.0) / 32.0, 0, 1) ** 1.55
    return np.rint(255 * opacity.T[::-1]).astype(np.uint8)


def _decode(path: Path) -> np.ndarray:
    source, audio = prepare_audio_input(path)
    command = [
        resolve_ffmpeg_exe(), "-hide_banner", "-v", "error", "-nostdin",
        "-threads", "1", "-filter_threads", "1", "-i", str(source) if source else "pipe:0",
        "-map", "0:a:0", "-vn", "-sn", "-dn", "-ac", "1", "-ar", str(RATE),
        "-f", "s16le", "pipe:1",
    ]
    with subprocess.Popen(
        command, stdin=subprocess.PIPE if audio is not None else subprocess.DEVNULL,
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
    ) as proc:
        # A separate writer keeps the plugin's in-memory stream and stdout from
        # blocking each other. No uncompressed audio file is ever created.
        def feed() -> None:
            try:
                with proc.stdin as pipe:
                    pipe.write(audio)
            except OSError:
                pass

        writer = threading.Thread(target=feed, daemon=True) if audio is not None else None
        timeout = threading.Timer(120, proc.kill)
        timeout.start()
        try:
            if writer:
                writer.start()
            image = _spectrum(proc.stdout)
            if proc.wait() != 0:
                raise ValueError("Audio decoding failed")
            return image
        finally:
            timeout.cancel()
            if proc.poll() is None:
                proc.kill()
            if writer:
                writer.join()


# Bounded thread-safe in-memory cache for available_ids().
# Guard against filesystem timestamp granularity (racy-mtime window) by
# re-checking only the PNG filenames via os.scandir until dir_mtime_ns settles.
_RACY_MTIME_NS = 1_000_000_000
_MAX_CACHE_DIRS = 16


@dataclass
class _AvailableIdsEntry:
    dir_mtime_ns: int
    dir_ctime_ns: int
    tracks_fp: tuple
    png_names_fp: bytes
    settled: bool
    ready_ids: tuple[int, ...]


_CACHE_LOCK = threading.Lock()
_AVAILABLE_IDS_CACHE: OrderedDict[Path, _AvailableIdsEntry] = OrderedDict()
_CACHE_GENERATION = 0


def invalidate_available_ids_cache(cache_dir: Path | None = None) -> None:
    """Clear cached available_ids() results for one directory or all directories."""
    global _CACHE_GENERATION
    resolved = Path(os.path.realpath(cache_dir)) if cache_dir is not None else None
    with _CACHE_LOCK:
        _CACHE_GENERATION += 1
        if resolved is None:
            _AVAILABLE_IDS_CACHE.clear()
        else:
            _AVAILABLE_IDS_CACHE.pop(resolved, None)


def _tracks_fingerprint(tracks: list[dict], id_to_idx: dict[int, int]) -> tuple:
    n = len(tracks)
    items = []
    for tid, idx in id_to_idx.items():
        if not isinstance(idx, int) or idx < 0 or idx >= n:
            continue
        track = tracks[idx]
        items.append((
            tid,
            str(track.get("file_path", "")),
            track.get("duration_sec"),
            track.get("file_size"),
            track.get("file_mtime"),
        ))
    return tuple(items)


def _scan_png_entries(cache_dir: Path) -> tuple[list[tuple[int, str]], bytes]:
    """List candidate `<track_id>-*.png` files in cache_dir without statting audio files."""
    candidates: list[tuple[int, str]] = []
    names: list[str] = []
    with os.scandir(cache_dir) as it:
        for entry in it:
            name = entry.name
            if not name.endswith(".png") or "-" not in name:
                continue
            prefix = name.partition("-")[0]
            if not prefix.isdecimal() or len(prefix) > 19:
                continue
            try:
                if not entry.is_file():
                    continue
            except OSError:
                continue
            candidates.append((int(prefix), name))
            names.append(name)
    names.sort()
    digest = hashlib.blake2b(digest_size=16)
    digest.update("\0".join(names).encode("utf-8", "surrogatepass"))
    return candidates, digest.digest()


def thumbnail_path(track_id: int, path: Path, cache_dir: Path) -> Path:
    stat = path.stat()
    stamp = f"v1\0{path}\0{stat.st_size}\0{stat.st_mtime_ns}".encode("utf-8", "surrogatepass")
    key = hashlib.blake2s(stamp, digest_size=12).hexdigest()
    return cache_dir / f"{track_id}-{key}.png"


def prepare_thumbnail(track_id: int, path: Path, cache_dir: Path) -> Path:
    """Offline only. The viewer never decodes media to fill a missing thumbnail."""
    target = thumbnail_path(track_id, path, cache_dir)
    if target.is_file():
        return target
    alpha = _decode(path)
    image = Image.new("LA", (COLUMNS, BANDS), (255, 0))
    image.putalpha(Image.fromarray(alpha))
    cache_dir.mkdir(exist_ok=True, parents=True)
    with tempfile.NamedTemporaryFile(dir=cache_dir, delete=False) as tmp:
        temp = Path(tmp.name)
    try:
        image.save(temp, format="PNG")
        temp.replace(target)
    finally:
        temp.unlink(missing_ok=True)
    invalidate_available_ids_cache(cache_dir)
    return target


def available_ids(cache_dir: Path, tracks: list[dict], id_to_idx: dict[int, int]) -> list[int]:
    """Validate existing graphics only. Avoid probing every audio file at startup."""
    resolved_dir = Path(os.path.realpath(cache_dir))
    try:
        dir_stat = os.stat(resolved_dir)
    except OSError:
        invalidate_available_ids_cache(resolved_dir)
        return []

    dir_mtime_ns = dir_stat.st_mtime_ns
    dir_ctime_ns = dir_stat.st_ctime_ns
    tracks_fp = _tracks_fingerprint(tracks, id_to_idx)
    now_ns = time.time_ns()

    with _CACHE_LOCK:
        entry = _AVAILABLE_IDS_CACHE.get(resolved_dir)
        gen_before = _CACHE_GENERATION
        if (
            entry is not None
            and entry.dir_mtime_ns == dir_mtime_ns
            and entry.dir_ctime_ns == dir_ctime_ns
            and entry.tracks_fp == tracks_fp
        ):
            if entry.settled:
                _AVAILABLE_IDS_CACHE.move_to_end(resolved_dir)
                return list(entry.ready_ids)
            candidate_entry = entry
        else:
            candidate_entry = None

    try:
        png_entries, png_names_fp = _scan_png_entries(resolved_dir)
    except OSError:
        invalidate_available_ids_cache(resolved_dir)
        return []

    if candidate_entry is not None and candidate_entry.png_names_fp == png_names_fp:
        if (now_ns - dir_mtime_ns) >= _RACY_MTIME_NS:
            with _CACHE_LOCK:
                current = _AVAILABLE_IDS_CACHE.get(resolved_dir)
                if current is candidate_entry:
                    current.settled = True
                    _AVAILABLE_IDS_CACHE.move_to_end(resolved_dir)
        return list(candidate_entry.ready_ids)

    ready = []
    n_tracks = len(tracks)
    for track_id, name in png_entries:
        idx = id_to_idx.get(track_id)
        if not isinstance(idx, int) or idx < 0 or idx >= n_tracks:
            continue
        try:
            if name == thumbnail_path(track_id, Path(tracks[idx]["file_path"]), cache_dir).name:
                ready.append(track_id)
        except (OSError, KeyError):
            continue
    ready_tuple = tuple(sorted(ready))

    try:
        post_stat = os.stat(resolved_dir)
        dir_stable = (
            post_stat.st_mtime_ns == dir_mtime_ns
            and post_stat.st_ctime_ns == dir_ctime_ns
        )
    except OSError:
        dir_stable = False

    if dir_stable:
        settled = (time.time_ns() - dir_mtime_ns) >= _RACY_MTIME_NS
        new_entry = _AvailableIdsEntry(
            dir_mtime_ns=dir_mtime_ns,
            dir_ctime_ns=dir_ctime_ns,
            tracks_fp=tracks_fp,
            png_names_fp=png_names_fp,
            settled=settled,
            ready_ids=ready_tuple,
        )
        with _CACHE_LOCK:
            if _CACHE_GENERATION == gen_before:
                _AVAILABLE_IDS_CACHE[resolved_dir] = new_entry
                _AVAILABLE_IDS_CACHE.move_to_end(resolved_dir)
                while len(_AVAILABLE_IDS_CACHE) > _MAX_CACHE_DIRS:
                    _AVAILABLE_IDS_CACHE.popitem(last=False)

    return list(ready_tuple)
