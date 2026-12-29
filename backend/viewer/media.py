"""In-memory audio decryption cache (via optional plugins) and album cover art extractor."""

from __future__ import annotations

import base64
import hashlib
import mimetypes
import subprocess
import threading
from collections import OrderedDict
from io import BytesIO
from pathlib import Path

import mutagen
from mutagen.flac import Picture
from PIL import Image

from audio_decrypt import decrypt_audio, extract_proprietary_cover, is_common_audio_ext, prepare_audio_input
from config import resolve_ffmpeg_exe
from viewer.cache import save_cache

MIME_BY_FORMAT = {
    "mp3": "audio/mpeg",
    "flac": "audio/flac",
    "ogg": "audio/ogg",
    "opus": "audio/ogg; codecs=opus",
    "aiff": "audio/aiff",
    "wav": "audio/wav",
    "m4a": "audio/mp4",
    "aac": "audio/aac",
}


class MediaCache:
    def __init__(self, cover_cache_dir: Path, max_audio_entries: int = 8) -> None:
        self.cover_cache_dir = cover_cache_dir
        self._transcode_slots = threading.BoundedSemaphore(2)
        self.max_audio_entries = max_audio_entries
        self._audio_lock = threading.Lock()
        self._cover_lock = threading.Lock()
        self._audio_lru: OrderedDict[tuple, tuple[bytes, str]] = OrderedDict()
        self._no_cover_mtime: dict[int, int] = {}

    def audio_bytes(self, track_id: int, file_path: Path, compatible: bool = False) -> tuple[bytes, str]:
        stamp = file_path.stat()
        key = (track_id, file_path, stamp.st_mtime_ns, stamp.st_size, compatible)
        with self._audio_lock:
            if key in self._audio_lru:
                self._audio_lru.move_to_end(key)
                return self._audio_lru[key]

        if compatible:
            with self._transcode_slots:
                source, data = prepare_audio_input(file_path)
                result = subprocess.run(
                    [resolve_ffmpeg_exe(), "-nostdin", "-loglevel", "error", "-threads", "1",
                     "-i", str(source) if source else "pipe:0", "-map", "0:a:0", "-vn", "-map_metadata", "-1",
                     "-ac", "2", "-b:a", "160k", "-f", "mp3", "pipe:1"],
                    input=data, capture_output=True, check=True, timeout=120,
                )
                if not result.stdout:
                    raise ValueError("没有可解码的音轨")
                entry = (result.stdout, "audio/mpeg")
        else:
            dec = decrypt_audio(file_path)
            entry = (dec.audio_bytes, MIME_BY_FORMAT.get(dec.audio_format, "audio/mpeg"))

        with self._audio_lock:
            self._audio_lru[key] = entry
            self._audio_lru.move_to_end(key)
            while self._audio_lru and (len(self._audio_lru) > self.max_audio_entries or
                                       sum(len(data) for data, _ in self._audio_lru.values()) > 192 * 1024**2):
                self._audio_lru.popitem(last=False)
        return entry

    def get_cover(self, track_id: int, file_path: Path, title: str, artist: str, color_hex: str) -> tuple[bytes, str]:
        cache_file = self.cover_cache_dir / f"{track_id}.jpg"
        mtime_ns = -1
        try:
            if file_path.is_file():
                mtime_ns = file_path.stat().st_mtime_ns
            if cache_file.is_file() and cache_file.stat().st_mtime_ns >= mtime_ns:
                cached = cache_file.read_bytes()
                if cached.startswith(b"\xff\xd8") and cached.endswith(b"\xff\xd9"):
                    return cached, "image/jpeg"
        except OSError:
            mtime_ns = -1

        with self._cover_lock:
            cached_miss = self._no_cover_mtime.get(track_id)
        if cached_miss is not None and cached_miss == mtime_ns:
            svg = _fallback_cover_svg(title, artist, color_hex)
            return svg.encode("utf-8"), "image/svg+xml"

        raw_img = self._extract_embedded_cover(file_path) or self._find_folder_cover(file_path)
        if raw_img:
            try:
                img = Image.open(BytesIO(raw_img))
                img = img.convert("RGB")
                img.thumbnail((420, 420), Image.Resampling.LANCZOS)
                buf = BytesIO()
                img.save(buf, format="JPEG", quality=86, optimize=True)
                out = buf.getvalue()
                save_cache(cache_file, out)
                with self._cover_lock:
                    self._no_cover_mtime.pop(track_id, None)
                return out, "image/jpeg"
            except Exception:
                pass

        with self._cover_lock:
            self._no_cover_mtime[track_id] = mtime_ns
        # Fallback: crisp generated minimal vinyl-sleeve SVG (deterministic per track)
        svg = _fallback_cover_svg(title, artist, color_hex)
        return svg.encode("utf-8"), "image/svg+xml"

    def _find_folder_cover(self, file_path: Path) -> bytes | None:
        if not file_path.is_file():
            return None
        parent = file_path.parent
        candidates = (
            f"{file_path.stem}.jpg",
            f"{file_path.stem}.jpeg",
            f"{file_path.stem}.png",
            "cover.jpg",
            "cover.jpeg",
            "cover.png",
            "folder.jpg",
            "front.jpg",
        )
        for name in candidates:
            cand = parent / name
            try:
                if cand.is_file() and 0 < cand.stat().st_size <= 16 * 1024 * 1024:
                    return cand.read_bytes()
            except OSError:
                continue
        return None

    def _extract_embedded_cover(self, file_path: Path) -> bytes | None:
        if not file_path.is_file():
            return None
        ext = file_path.suffix.lower()
        try:
            if not is_common_audio_ext(ext):
                return extract_proprietary_cover(file_path)

            mf = mutagen.File(str(file_path))
            if mf is None:
                return None
            # FLAC
            pics = getattr(mf, "pictures", None)
            if pics:
                return pics[0].data
            # MP3 / ID3
            if mf.tags:
                for k, v in mf.tags.items():
                    if k.startswith("APIC") and getattr(v, "data", None):
                        return v.data
                # MP4 / M4A
                if "covr" in mf.tags and mf.tags["covr"]:
                    return bytes(mf.tags["covr"][0])
                # OGG Vorbis Comment (metadata_block_picture)
                if "metadata_block_picture" in mf.tags and mf.tags["metadata_block_picture"]:
                    b64_val = mf.tags["metadata_block_picture"][0]
                    pic = Picture(base64.b64decode(b64_val))
                    if pic.data:
                        return pic.data
        except Exception:
            return None
        return None


def guess_audio_mime(path: Path) -> str:
    ext = path.suffix.lower().lstrip(".")
    if ext in MIME_BY_FORMAT:
        return MIME_BY_FORMAT[ext]
    mime, _ = mimetypes.guess_type(str(path))
    return mime or "audio/mpeg"


def _escape_xml(text: str) -> str:
    return (
        text.replace("&", "&amp;")
        .replace("<", "&lt;")
        .replace(">", "&gt;")
        .replace('"', "&quot;")
    )


def _fallback_cover_svg(title: str, artist: str, color_hex: str) -> str:
    seed = hashlib.blake2s(f"{title}:{artist}".encode("utf-8"), digest_size=5).digest()
    paper, ink = (
        ("#ee633e", "#231a2a"), ("#b0ccef", "#20396f"), ("#e1afcf", "#491540"),
        ("#f5cd55", "#281f1a"), ("#9cd7be", "#0e3c34"), ("#1e2965", "#f6b46d"),
        ("#292424", "#f5e2bd"), ("#d5cfb9", "#4d5032"),
    )[seed[0] % 8]
    label = _escape_xml((title or "?")[:4].upper())
    cx, cy = 44 + seed[1] % 160, 100 + seed[2] % 136
    gap = 10 + seed[3] % 12
    rings = "".join(f'<circle r="{r}"/>' for r in range(12, 314, gap))
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" width="420" height="420" viewBox="0 0 240 240">'
        '<defs><clipPath id="cut"><rect y="68" width="240" height="172"/></clipPath></defs>'
        f'<rect width="240" height="240" fill="{paper}"/>'
        f'<g clip-path="url(#cut)"><g fill="none" stroke="{ink}" stroke-width="{gap * 0.62}" '
        f'transform="translate({cx} {cy}) rotate({seed[4]}) scale(1 .55)">{rings}</g></g>'
        f'<text x="12" y="49" fill="{ink}" font-family="sans-serif" font-size="37" font-weight="700">{label}</text>'
        f'<circle cx="216" cy="30" r="10" fill="{color_hex}"/>'
        f'<circle cx="216" cy="30" r="3" fill="{paper}"/></svg>'
    )
