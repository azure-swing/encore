"""Full-track audio preparation (optional plugin decryption) and FFmpeg MP3 standardization."""

from __future__ import annotations

import contextlib
import subprocess
import tempfile
from pathlib import Path
from typing import Iterator

from audio_decrypt import prepare_audio_input
from config import MAX_INLINE_BYTES, PipelineConfig, resolve_ffmpeg_exe


def _run_ffmpeg_transcode(
    ffmpeg_exe: str,
    input_path: Path | None,
    input_bytes: bytes | None,
    output_path: Path,
    bitrate: str,
    sample_rate: int,
    channels: int,
) -> None:
    cmd = [
        ffmpeg_exe,
        "-y",
        "-hide_banner",
        "-loglevel",
        "error",
    ]
    if input_path is not None:
        cmd.extend(["-i", str(input_path)])
    else:
        cmd.extend(["-i", "pipe:0"])

    cmd.extend(
        [
            "-vn",
            "-sn",
            "-dn",
            "-map_metadata",
            "-1",
            "-acodec",
            "libmp3lame",
            "-b:a",
            bitrate,
            "-ar",
            str(sample_rate),
            "-ac",
            str(channels),
            "-f",
            "mp3",
            str(output_path),
        ]
    )

    proc = subprocess.run(
        cmd,
        input=input_bytes,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
        timeout=240,
    )
    if proc.returncode != 0 or not output_path.is_file() or output_path.stat().st_size == 0:
        err = proc.stderr.decode("utf-8", errors="replace").strip()
        raise RuntimeError(f"ffmpeg failed (code {proc.returncode}): {err or 'empty output'}")


@contextlib.contextmanager
def prepare_temp_mp3(source_path: Path, config: PipelineConfig) -> Iterator[Path]:
    """Decrypt (if proprietary format with plugin) in memory and transcode full song to a temporary MP3."""
    ffmpeg_exe = resolve_ffmpeg_exe()

    with tempfile.TemporaryDirectory(prefix="mir_mp3_") as tmp_dir:
        out_mp3 = Path(tmp_dir) / "track.mp3"

        in_path, raw_bytes = prepare_audio_input(source_path)

        _run_ffmpeg_transcode(
            ffmpeg_exe=ffmpeg_exe,
            input_path=in_path,
            input_bytes=raw_bytes,
            output_path=out_mp3,
            bitrate=config.bitrate,
            sample_rate=config.sample_rate,
            channels=config.channels,
        )

        # Ensure inline size stays safely under gemini-api's 20MB inline budget for very long tracks
        if out_mp3.stat().st_size > MAX_INLINE_BYTES:
            _run_ffmpeg_transcode(
                ffmpeg_exe=ffmpeg_exe,
                input_path=in_path,
                input_bytes=raw_bytes,
                output_path=out_mp3,
                bitrate="32k",
                sample_rate=16000,
                channels=1,
            )

        if out_mp3.stat().st_size > MAX_INLINE_BYTES:
            raise ValueError("转码后音频仍超出单次发送上限")
        # Release decrypted audio bytes promptly before API upload
        raw_bytes = None
        yield out_mp3
