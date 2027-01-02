"""In-memory audio decryption cache (via optional plugins) and album cover art extractor."""

from __future__ import annotations

import base64
import hashlib
import mimetypes
import os
import re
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

_MAX_AUDIO_CACHE_BYTES = 192 * 1024**2
_MAX_COVER_IMAGE_BYTES = 16 * 1024 * 1024
_DEFAULT_COVER_COLOR = "#929bb0"
_COLOR_HEX_RE = re.compile(r"#[0-9a-fA-F]{3,8}")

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


class _InFlightAudio:
    __slots__ = ("event", "result", "error")

    def __init__(self) -> None:
        self.event = threading.Event()
        self.result: tuple[bytes, str] | None = None
        self.error: BaseException | None = None


class MediaCache:
    def __init__(self, cover_cache_dir: Path, max_audio_entries: int = 8) -> None:
        self.cover_cache_dir = cover_cache_dir
        self._transcode_slots = threading.BoundedSemaphore(2)
        self.max_audio_entries = max_audio_entries
        self._audio_lock = threading.Lock()
        self._cover_lock = threading.Lock()
        self._audio_lru: OrderedDict[tuple, tuple[bytes, str]] = OrderedDict()
        self._inflight_audio: dict[tuple, _InFlightAudio] = {}
        self._no_cover_sig: dict[int, str] = {}

    def _load_audio_bytes(self, file_path: Path, compatible: bool) -> tuple[bytes, str]:
        if compatible:
            with self._transcode_slots:
                source, data = prepare_audio_input(file_path)
                result = subprocess.run(
                    [resolve_ffmpeg_exe(), "-nostdin", "-loglevel", "error", "-threads", "1",
                     "-i", str(source) if source else "pipe:0", "-map", "0:a:0", "-vn", "-map_metadata", "-1",
                     "-ac", "2", "-b:a", "160k", "-f", "mp3", "pipe:1"],
                    input=data, capture_output=True, check=True, timeout=120,
                    creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
                )
                if not result.stdout:
                    raise ValueError("没有可解码的音轨")
                return (result.stdout, "audio/mpeg")
        dec = decrypt_audio(file_path)
        return (dec.audio_bytes, MIME_BY_FORMAT.get(dec.audio_format, "audio/mpeg"))

    def audio_bytes(self, track_id: int, file_path: Path, compatible: bool = False) -> tuple[bytes, str]:
        _ = track_id
        stamp = file_path.stat()
        key = (str(file_path), stamp.st_size, stamp.st_mtime_ns, compatible)
        with self._audio_lock:
            if key in self._audio_lru:
                self._audio_lru.move_to_end(key)
                return self._audio_lru[key]
            inflight = self._inflight_audio.get(key)
            if inflight is None:
                inflight = _InFlightAudio()
                self._inflight_audio[key] = inflight
                leader = True
            else:
                leader = False

        if not leader:
            inflight.event.wait()
            if inflight.error is not None:
                raise inflight.error
            assert inflight.result is not None
            return inflight.result

        try:
            entry = self._load_audio_bytes(file_path, compatible)
        except BaseException as exc:
            inflight.error = exc
            raise
        else:
            with self._audio_lock:
                self._audio_lru[key] = entry
                self._audio_lru.move_to_end(key)
                while len(self._audio_lru) > 1 and (
                    len(self._audio_lru) > self.max_audio_entries
                    or sum(len(data) for data, _ in self._audio_lru.values()) > _MAX_AUDIO_CACHE_BYTES
                ):
                    self._audio_lru.popitem(last=False)
            inflight.result = entry
            return entry
        finally:
            with self._audio_lock:
                if self._inflight_audio.get(key) is inflight:
                    self._inflight_audio.pop(key, None)
            inflight.event.set()

    def _cover_cache_digest(
        self,
        track_id: int,
        file_path: Path,
        file_size: int,
        file_mtime_ns: int,
        folder_cover_info: tuple[Path, int, int] | None,
    ) -> str:
        hasher = hashlib.blake2s(digest_size=8)
        hasher.update(f"{track_id}\0".encode("utf-8"))
        hasher.update(os.fsencode(file_path))
        hasher.update(f"\0{file_size}\0{file_mtime_ns}\0".encode("utf-8"))
        if folder_cover_info is not None:
            cand_path, cand_size, cand_mtime_ns = folder_cover_info
            hasher.update(os.fsencode(cand_path.name))
            hasher.update(f"\0{cand_size}\0{cand_mtime_ns}".encode("utf-8"))
        return hasher.hexdigest()

    def _cleanup_stale_covers(self, track_id: int, keep: Path | None = None) -> None:
        if not self.cover_cache_dir.is_dir():
            return
        try:
            for stale in self.cover_cache_dir.glob(f"{track_id}_*.jpg"):
                if keep is not None and stale == keep:
                    continue
                stale.unlink(missing_ok=True)
            legacy = self.cover_cache_dir / f"{track_id}.jpg"
            if legacy != keep:
                legacy.unlink(missing_ok=True)
        except OSError:
            pass

    def get_cover(self, track_id: int, file_path: Path, title: str, artist: str, color_hex: str) -> tuple[bytes, str]:
        file_size = -1
        file_mtime_ns = -1
        try:
            if file_path.is_file():
                st = file_path.stat()
                file_size = st.st_size
                file_mtime_ns = st.st_mtime_ns
        except OSError:
            file_size = -1
            file_mtime_ns = -1

        folder_cover_info = self._find_folder_cover_info(file_path)
        digest = self._cover_cache_digest(track_id, file_path, file_size, file_mtime_ns, folder_cover_info)
        cache_file = self.cover_cache_dir / f"{track_id}_{digest}.jpg"

        try:
            if cache_file.is_file():
                cached = cache_file.read_bytes()
                if cached.startswith(b"\xff\xd8") and cached.endswith(b"\xff\xd9"):
                    return cached, "image/jpeg"
        except OSError:
            pass

        with self._cover_lock:
            cached_miss = self._no_cover_sig.get(track_id)
        if cached_miss is not None and cached_miss == digest:
            svg = _fallback_cover_svg(title, artist, color_hex)
            return svg.encode("utf-8"), "image/svg+xml"

        raw_img = self._extract_embedded_cover(file_path)
        if not raw_img or len(raw_img) > _MAX_COVER_IMAGE_BYTES:
            raw_img = self._find_folder_cover(file_path)
        if raw_img and 0 < len(raw_img) <= _MAX_COVER_IMAGE_BYTES:
            try:
                with Image.open(BytesIO(raw_img)) as opened:
                    with opened.convert("RGB") as img:
                        img.thumbnail((420, 420), Image.Resampling.LANCZOS)
                        buf = BytesIO()
                        img.save(buf, format="JPEG", quality=86, optimize=True)
                        out = buf.getvalue()
                save_cache(cache_file, out)
                with self._cover_lock:
                    self._no_cover_sig.pop(track_id, None)
                    self._cleanup_stale_covers(track_id, keep=cache_file)
                return out, "image/jpeg"
            except Exception:
                pass

        with self._cover_lock:
            self._no_cover_sig[track_id] = digest
            self._cleanup_stale_covers(track_id, keep=None)
        # Fallback: crisp generated minimal vinyl-sleeve SVG (deterministic per track)
        svg = _fallback_cover_svg(title, artist, color_hex)
        return svg.encode("utf-8"), "image/svg+xml"

    def _find_folder_cover_info(self, file_path: Path) -> tuple[Path, int, int] | None:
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
                if cand.is_file():
                    st = cand.stat()
                    if 0 < st.st_size <= _MAX_COVER_IMAGE_BYTES:
                        return cand, st.st_size, st.st_mtime_ns
            except OSError:
                continue
        return None

    def _find_folder_cover(self, file_path: Path) -> bytes | None:
        info = self._find_folder_cover_info(file_path)
        if info is None:
            return None
        cand, _, _ = info
        try:
            data = cand.read_bytes()
            if 0 < len(data) <= _MAX_COVER_IMAGE_BYTES:
                return data
        except OSError:
            return None
        return None

    def _extract_embedded_cover(self, file_path: Path) -> bytes | None:
        if not file_path.is_file():
            return None
        ext = file_path.suffix.lower()
        data: bytes | None = None
        try:
            if not is_common_audio_ext(ext):
                data = extract_proprietary_cover(file_path)
            else:
                mf = mutagen.File(str(file_path))
                if mf is None:
                    return None
                # FLAC
                pics = getattr(mf, "pictures", None)
                if pics and getattr(pics[0], "data", None):
                    data = pics[0].data
                # MP3 / ID3
                elif mf.tags:
                    for k, v in mf.tags.items():
                        if k.startswith("APIC") and getattr(v, "data", None):
                            data = v.data
                            break
                    # MP4 / M4A
                    if data is None and "covr" in mf.tags and mf.tags["covr"]:
                        data = bytes(mf.tags["covr"][0])
                    # OGG Vorbis Comment (metadata_block_picture)
                    if data is None and "metadata_block_picture" in mf.tags and mf.tags["metadata_block_picture"]:
                        b64_val = mf.tags["metadata_block_picture"][0]
                        if len(b64_val) <= (_MAX_COVER_IMAGE_BYTES * 4 // 3) + 4096:
                            pic = Picture(base64.b64decode(b64_val))
                            if pic.data:
                                data = pic.data
        except Exception:
            return None
        if data and 0 < len(data) <= _MAX_COVER_IMAGE_BYTES:
            return data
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


def _sanitize_color_hex(color_hex: str | None) -> str:
    if isinstance(color_hex, str) and _COLOR_HEX_RE.fullmatch(color_hex):
        return color_hex
    return _DEFAULT_COVER_COLOR


def _fallback_cover_svg(title: str, artist: str, color_hex: str) -> str:
    safe_color = _sanitize_color_hex(color_hex)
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
        f'<circle cx="216" cy="30" r="10" fill="{safe_color}"/>'
        f'<circle cx="216" cy="30" r="3" fill="{paper}"/></svg>'
    )
