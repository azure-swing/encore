"""Configuration for the local music MIR tagging pipeline."""

from __future__ import annotations

import os
import shutil
import socket
from dataclasses import dataclass
from pathlib import Path

BACKEND_DIR = Path(__file__).resolve().parent
WORKSPACE_DIR = BACKEND_DIR.parent
DATABASE_DIR = WORKSPACE_DIR / "database"
_env_music_dir = os.environ.get("ENCORE_MUSIC_DIR", "").strip()
DEFAULT_MUSIC_DIR: Path | None = Path(_env_music_dir).expanduser() if _env_music_dir else None
MIN_DURATION_SEC = 60
DEFAULT_CACHE_DIR = BACKEND_DIR / "viewer" / ".cache"


def cache_for_database(db_path: Path) -> Path:
    """Keep custom catalogues (including their covers) isolated from the default one."""
    path = db_path.resolve()
    return DEFAULT_CACHE_DIR if path == DEFAULT_DB_PATH.resolve() else path.parent / f".{path.name}.cache"


DEFAULT_TAXONOMY_PATH = BACKEND_DIR / "music_mir_taxonomy_v1.6.json"
DEFAULT_DB_PATH = DATABASE_DIR / "music_tags.db"
DEFAULT_COMPILED_QUESTIONS_PATH = BACKEND_DIR / "compiled_questions.json"


def detect_default_proxy() -> str:
    """Return explicit env proxy, or local 127.0.0.1:7890 if reachable, else direct ('')."""
    for var in (
        "ENCORE_PROXY",
        "HTTPS_PROXY",
        "https_proxy",
        "HTTP_PROXY",
        "http_proxy",
        "ALL_PROXY",
        "all_proxy",
    ):
        val = os.environ.get(var, "").strip()
        if val:
            return val
    try:
        with socket.create_connection(("127.0.0.1", 7890), timeout=0.08):
            return "http://127.0.0.1:7890"
    except OSError:
        return ""


DEFAULT_PROXY_URL = detect_default_proxy()
DEFAULT_MODEL = "gemini-decision-2"

# Rate limit: 1 request per minute (single-flight) to stay well within quotas.
DEFAULT_RPM_LIMIT = 1
DEFAULT_TPM_LIMIT = 46_000
DEFAULT_RPD_LIMIT = 9_800
DEFAULT_MAX_CONCURRENCY = 1


EXCLUDED_DIR_NAMES = {"__pycache__", ".git", ".venv", "venv", "node_modules"}

# Compact full-track MP3 transcode settings (always keeps entire song duration).
FFMPEG_AUDIO_BITRATE = "64k"
FFMPEG_AUDIO_SAMPLE_RATE = 24000
FFMPEG_AUDIO_CHANNELS = 2
MAX_INLINE_BYTES = 18 * 1024 * 1024  # Safe margin under gemini-api 20MB inline budget


def resolve_gemini_api_exe() -> str:
    """Locate gemini-api executable on PATH or default Windows install dir."""
    found = shutil.which("gemini-api")
    if found:
        return found
    if os.name == "nt" and (local := os.environ.get("LOCALAPPDATA")):
        default_win = Path(local) / "Programs" / "gemini-api" / "gemini-api.exe"
        if default_win.is_file():
            return str(default_win)
    raise FileNotFoundError("gemini-api executable not found on PATH or %LOCALAPPDATA%\\Programs\\gemini-api")


def resolve_ffmpeg_exe() -> str:
    """Locate ffmpeg executable."""
    found = shutil.which("ffmpeg")
    if found:
        return found
    try:
        from imageio_ffmpeg import get_ffmpeg_exe

        return get_ffmpeg_exe()
    except (ImportError, RuntimeError, OSError) as exc:
        raise FileNotFoundError("未找到 FFmpeg，可安装 imageio-ffmpeg 或将 ffmpeg 加入 PATH") from exc


def resolve_api_key() -> str:
    """Resolve Gemini API key from environment variables without using GCP/Vertex."""
    for name in ("GEMINI_API_KEY", "GOOGLE_API_KEY", "GEMINI_FREE_API_KEY"):
        val = os.environ.get(name, "").strip()
        if val:
            return val
    raise RuntimeError(
        "No Gemini API key found in environment variables "
        "(checked GEMINI_API_KEY, GOOGLE_API_KEY, GEMINI_FREE_API_KEY)."
    )


@dataclass(frozen=True)
class PipelineConfig:
    music_dir: Path | None = DEFAULT_MUSIC_DIR
    taxonomy_path: Path = DEFAULT_TAXONOMY_PATH
    db_path: Path = DEFAULT_DB_PATH
    compiled_questions_path: Path = DEFAULT_COMPILED_QUESTIONS_PATH
    proxy_url: str = DEFAULT_PROXY_URL
    model: str = DEFAULT_MODEL
    rpm_limit: int = DEFAULT_RPM_LIMIT
    tpm_limit: int = DEFAULT_TPM_LIMIT
    rpd_limit: int = DEFAULT_RPD_LIMIT
    max_concurrency: int = DEFAULT_MAX_CONCURRENCY
    bitrate: str = FFMPEG_AUDIO_BITRATE
    sample_rate: int = FFMPEG_AUDIO_SAMPLE_RATE
    channels: int = FFMPEG_AUDIO_CHANNELS
    analyze_audio: bool = True
