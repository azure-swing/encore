"""Generic plugin loader for optional local proprietary audio format decryptors.

This module contains NO decryption algorithms, magic headers, or keys.
Common audio formats (MP3, FLAC, Ogg, WAV, M4A, AAC, WMA, Opus, AIFF) are handled
directly by mutagen/FFmpeg. For any other audio extension, this loader looks
for a matching Python plugin inside ``backend/decryptors/`` (which is gitignored
so proprietary decryptors are never committed to open-source repositories).

Plugin contract (each ``backend/decryptors/<name>.py``):
    SUPPORTED_EXTS: tuple[str, ...]   # Optional; defaults to (f".{stem}",)
    decrypt_audio(path: Path) -> DecryptedAudio | dict
    read_metadata(path: Path) -> dict[str, Any]     # Optional
    extract_cover(path: Path) -> bytes | None       # Optional
"""

from __future__ import annotations

import importlib.util
import sys
import threading
from dataclasses import dataclass
from pathlib import Path
from types import ModuleType
from typing import Any

DECRYPTORS_DIR = Path(__file__).resolve().parent / "decryptors"

COMMON_AUDIO_EXTS = frozenset({".mp3", ".flac", ".ogg", ".wav", ".m4a", ".aac", ".wma", ".opus", ".aif", ".aiff"})

# Known proprietary container extensions solely for emitting helpful skip logs
# during library scanning (instead of warning on non-audio files like .jpg/.lrc).
# Custom plugins for extensions NOT listed here are still auto-discovered.
KNOWN_PROPRIETARY_EXTS = frozenset({
    ".ncm",
    ".qmc0", ".qmc3", ".qmcflac", ".qmcogg",
    ".mflac", ".mflac0", ".mgg", ".mgg1",
    ".kgm", ".kgma", ".vpr",
    ".kwm",
    ".tm0", ".tm2", ".tm3", ".tm6",
})


@dataclass
class DecryptedAudio:
    metadata: dict[str, Any]
    audio_bytes: bytes
    audio_format: str


class DecryptorNotFoundError(RuntimeError):
    """Raised when an audio file requires a proprietary decryptor that is absent."""


_lock = threading.Lock()
_registry_loaded = False
_ext_to_plugin_path: dict[str, Path] = {}
_loaded_modules: dict[Path, ModuleType] = {}


def _normalize_ext(ext: str) -> str:
    s = ext.strip().lower()
    if not s:
        return ""
    return s if s.startswith(".") else f".{s}"


def _extract_declared_exts(plugin_path: Path) -> list[str]:
    """Load plugin module and return normalized extensions it handles (empty if unusable)."""
    default_ext = _normalize_ext(plugin_path.stem)
    fallback = [default_ext] if default_ext else []
    try:
        mod = _load_plugin_module(plugin_path)
    except Exception as exc:
        print(f"[DECRYPTOR WARN] Skipping unusable plugin {plugin_path.name}: {exc}", file=sys.stderr)
        return []

    declared = getattr(mod, "SUPPORTED_EXTS", None)
    if not declared:
        return fallback
    exts = [_normalize_ext(str(e)) for e in declared if str(e).strip()]
    return exts or fallback


def _load_plugin_module(plugin_path: Path) -> ModuleType:
    resolved = plugin_path.resolve()
    cached = _loaded_modules.get(resolved)
    if cached is not None:
        return cached
    mod_name = f"_encore_decryptor_{resolved.stem}"
    spec = importlib.util.spec_from_file_location(mod_name, resolved)
    if spec is None or spec.loader is None:
        raise ImportError(f"Cannot load decryptor spec from {resolved}")
    mod = importlib.util.module_from_spec(spec)
    sys.modules[mod_name] = mod
    try:
        spec.loader.exec_module(mod)
    except Exception:
        sys.modules.pop(mod_name, None)
        raise
    _loaded_modules[resolved] = mod
    return mod


def _ensure_registry(force: bool = False) -> None:
    global _registry_loaded
    with _lock:
        if _registry_loaded and not force:
            return
        _ext_to_plugin_path.clear()
        if force:
            _loaded_modules.clear()
        if DECRYPTORS_DIR.is_dir():
            for py_file in sorted(DECRYPTORS_DIR.glob("*.py")):
                if py_file.name.startswith("_"):
                    continue
                for ext in _extract_declared_exts(py_file):
                    if ext and ext not in _ext_to_plugin_path:
                        _ext_to_plugin_path[ext] = py_file.resolve()
        _registry_loaded = True


def reset_decryptor_cache() -> None:
    """Force re-scanning ``backend/decryptors/`` on the next lookup."""
    _ensure_registry(force=True)


def is_common_audio_ext(ext: str) -> bool:
    return _normalize_ext(ext) in COMMON_AUDIO_EXTS


def is_known_proprietary_ext(ext: str) -> bool:
    return _normalize_ext(ext) in KNOWN_PROPRIETARY_EXTS


def list_available_decryptors() -> dict[str, Path]:
    _ensure_registry()
    return dict(_ext_to_plugin_path)


def has_decryptor(ext: str) -> bool:
    _ensure_registry()
    return _normalize_ext(ext) in _ext_to_plugin_path


def can_handle_audio_ext(ext: str) -> bool:
    norm = _normalize_ext(ext)
    return norm in COMMON_AUDIO_EXTS or has_decryptor(norm)


def _get_plugin_for_path(path: Path) -> ModuleType | None:
    ext = _normalize_ext(path.suffix)
    _ensure_registry()
    plugin_path = _ext_to_plugin_path.get(ext)
    if plugin_path is None:
        return None
    with _lock:
        return _load_plugin_module(plugin_path)


def decrypt_audio(path: Path) -> DecryptedAudio:
    """Decrypt a proprietary audio file in memory using its local plugin."""
    ext = _normalize_ext(path.suffix)
    mod = _get_plugin_for_path(path)
    if mod is None:
        raise DecryptorNotFoundError(
            f"No decryptor plugin found for format '{ext}' in {DECRYPTORS_DIR}"
        )
    fn = getattr(mod, "decrypt_audio", None)
    if not callable(fn):
        raise DecryptorNotFoundError(
            f"Decryptor plugin for '{ext}' does not define decrypt_audio(path)"
        )
    res = fn(path)
    if isinstance(res, DecryptedAudio):
        return res
    if isinstance(res, dict):
        return DecryptedAudio(
            metadata=dict(res.get("metadata") or {}),
            audio_bytes=bytes(res["audio_bytes"]),
            audio_format=str(res.get("audio_format") or "mp3").lower(),
        )
    # Duck-typed dataclass returned by plugin (e.g., metadata, audio_bytes, audio_format)
    return DecryptedAudio(
        metadata=dict(getattr(res, "metadata", {}) or {}),
        audio_bytes=bytes(getattr(res, "audio_bytes")),
        audio_format=str(getattr(res, "audio_format", "mp3") or "mp3").lower(),
    )


def prepare_audio_input(path: Path) -> tuple[Path | None, bytes | None]:
    """Return ``(input_path, None)`` for common formats or ``(None, raw_bytes)`` for decrypted files."""
    if is_common_audio_ext(path.suffix):
        return path, None
    dec = decrypt_audio(path)
    return None, dec.audio_bytes


def read_proprietary_metadata(path: Path) -> dict[str, Any] | None:
    """Read metadata via a format plugin if present, else return None."""
    mod = _get_plugin_for_path(path)
    if mod is None:
        return None
    fn = getattr(mod, "read_metadata", None)
    if not callable(fn):
        return None
    meta = fn(path)
    return dict(meta) if isinstance(meta, dict) else None


def extract_proprietary_cover(path: Path) -> bytes | None:
    """Extract embedded cover bytes via a format plugin if present, else return None."""
    mod = _get_plugin_for_path(path)
    if mod is None:
        return None
    fn = getattr(mod, "extract_cover", None)
    if not callable(fn):
        return None
    data = fn(path)
    return bytes(data) if data else None
