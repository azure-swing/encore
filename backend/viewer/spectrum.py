"""Whole-track time/frequency thumbnails. Only the derived PNG goes to disk."""
from __future__ import annotations

import hashlib
import subprocess
import tempfile
import threading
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
    return target


def available_ids(cache_dir: Path, tracks: list[dict], id_to_idx: dict[int, int]) -> list[int]:
    """Validate existing graphics only. Avoid probing every audio file at startup."""
    ready = []
    for image in cache_dir.glob("*-*.png"):
        prefix = image.name.partition("-")[0]
        if not prefix.isdecimal() or len(prefix) > 19:
            continue
        track_id = int(prefix)
        idx = id_to_idx.get(track_id)
        if idx is None:
            continue
        try:
            if image == thumbnail_path(track_id, Path(tracks[idx]["file_path"]), cache_dir):
                ready.append(track_id)
        except OSError:
            continue
    return sorted(ready)
