"""Local library management, scan/tag/embedding runner, and DPAPI key controls."""

from __future__ import annotations

from viewer.i18n import msg

import importlib.util
import os
import re
import sqlite3
import subprocess
import sys
import threading
import time
import uuid
from collections import deque
from pathlib import Path
from typing import Literal
from urllib.parse import urlsplit

from fastapi import APIRouter, HTTPException, Request
from pydantic import BaseModel, ConfigDict, Field, StrictBool, StrictStr, ValidationError

from catalog import eligible_sql, snapshot, tables_in
from embeddings import (
    DEFAULT_EMBED_CONCURRENCY, DEFAULT_EMBED_DIMENSIONS, DEFAULT_EMBED_MODEL,
    DEFAULT_EMBED_RPD, DEFAULT_EMBED_RPM, DEFAULT_EMBED_TPM, DEFAULT_MAX_SEGMENT_SEC,
)
from gemini_api import mask_secret, proxy_secrets
from config import (
    BACKEND_DIR,
    DEFAULT_DB_PATH,
    DEFAULT_MODEL,
    DEFAULT_MUSIC_DIR,
    DEFAULT_MAX_CONCURRENCY, DEFAULT_RPD_LIMIT, DEFAULT_RPM_LIMIT, DEFAULT_TPM_LIMIT,
    MIN_DURATION_SEC,
    detect_default_proxy,
    resolve_api_key,
    resolve_ffmpeg_exe,
    resolve_gemini_api_exe,
)
from viewer.key_store import (
    delete_stored_key,
    preferred_storage,
    read_stored_key,
    save_stored_key,
    validate_api_key,
)

HOME = Path(os.getenv("ENCORE_CONFIG_DIR") or Path(os.getenv("LOCALAPPDATA") or Path.home()) / "Encore")
KEY_FILE = HOME / "key.dpapi"
SETTINGS_FILE = HOME / "preferences.json"
_LOOPBACK_CLIENTS = frozenset({"127.0.0.1", "::1", "::ffff:127.0.0.1"})


def is_testclient_request(request: Request) -> bool:
    """Return True only for Starlette TestClient's synthetic transport under a test runner."""
    if "unittest" not in sys.modules and "pytest" not in sys.modules:
        return False
    client = request.scope.get("client")
    server = request.scope.get("server")
    return (
        isinstance(client, (tuple, list))
        and len(client) >= 1
        and client[0] == "testclient"
        and isinstance(server, (tuple, list))
        and len(server) >= 1
        and server[0] == "testserver"
    )

router = APIRouter(prefix="/api/control")
_lock = threading.RLock()
_dialog_lock = threading.Lock()
_HAS_DIALOG = bool((sys.platform in ("win32", "darwin") or os.getenv("DISPLAY")) and importlib.util.find_spec("tkinter"))
_process: subprocess.Popen[str] | None = None
_output: deque[str] = deque(maxlen=40)
_job: dict[str, object] = {"state": "idle", "kind": "", "completed": 0, "failed": 0, "total": 0}
_API_KEY_ENV_VARS = ("GEMINI_API_KEY", "GOOGLE_API_KEY", "GEMINI_FREE_API_KEY")
_PROXY_ENV_VARS = (
    "ENCORE_PROXY",
    "HTTPS_PROXY",
    "https_proxy",
    "HTTP_PROXY",
    "http_proxy",
    "ALL_PROXY",
    "all_proxy",
)
_PROXY_DETECT_TTL_SEC = 30.0
_api_key_cache: tuple[tuple[str, tuple[str, ...]], tuple[str, str, str]] | None = None
_api_key_cache_gen: int = 0
_proxy_detect_cache: tuple[tuple[str, ...], float, str] | None = None


class Preferences(BaseModel):
    directory: str = str(DEFAULT_MUSIC_DIR) if DEFAULT_MUSIC_DIR else ""
    proxy: str = ""
    concurrency: int = Field(DEFAULT_MAX_CONCURRENCY, ge=1, le=8)
    rpm: int = Field(DEFAULT_RPM_LIMIT, ge=1, le=10000)
    tpm: int = Field(DEFAULT_TPM_LIMIT, ge=1, le=10_000_000)
    rpd: int = Field(DEFAULT_RPD_LIMIT, ge=0, le=100_000)
    embed_concurrency: int = Field(DEFAULT_EMBED_CONCURRENCY, ge=1, le=8)
    embed_rpm: int = Field(DEFAULT_EMBED_RPM, ge=1, le=10000)
    embed_tpm: int = Field(DEFAULT_EMBED_TPM, ge=1, le=10_000_000)
    embed_rpd: int = Field(DEFAULT_EMBED_RPD, ge=0, le=100_000)
    embed_mode: Literal["center", "mean_pool"] = "center"


class TaskRequest(BaseModel):
    kind: Literal["scan", "run", "embed"]
    directory: str | None = None
    embed_mode: Literal["center", "mean_pool"] | None = None
    limit: int = Field(0, ge=0, le=1_000_000)
    rescan: bool = False
    metadata_only: bool = False
    retry: bool = False
    upgrade: bool = False


class ApiKeyUpdate(BaseModel):
    model_config = ConfigDict(extra="forbid")
    value: StrictStr | None = None
    delete: StrictBool = False


def _cached_detect_default_proxy() -> str:
    global _proxy_detect_cache
    env_key = tuple(os.environ.get(name, "").strip() for name in _PROXY_ENV_VARS)
    now = time.monotonic()
    with _lock:
        if (
            _proxy_detect_cache is not None
            and _proxy_detect_cache[0] == env_key
            and now - _proxy_detect_cache[1] < _PROXY_DETECT_TTL_SEC
        ):
            return _proxy_detect_cache[2]
    detected = detect_default_proxy()
    with _lock:
        _proxy_detect_cache = (env_key, time.monotonic(), detected)
    return detected


def _invalidate_api_key_cache() -> None:
    global _api_key_cache, _api_key_cache_gen
    with _lock:
        _api_key_cache_gen += 1
        _api_key_cache = None


def load_settings() -> Preferences:
    if SETTINGS_FILE.exists():
        try:
            return Preferences.model_validate_json(SETTINGS_FILE.read_text(encoding="utf-8"))
        except Exception:
            pass
    # First run without saved preferences: auto-adopt reachable local proxy (e.g. 127.0.0.1:7890)
    return Preferences(proxy=_cached_detect_default_proxy())


def _api_key_info() -> tuple[str, str, str]:
    """Return (value, source, storage)."""
    global _api_key_cache
    cache_key = (
        str(HOME),
        tuple(os.environ.get(name, "").strip() for name in _API_KEY_ENV_VARS),
    )
    with _lock:
        if _api_key_cache is not None and _api_key_cache[0] == cache_key:
            return _api_key_cache[1]
        gen = _api_key_cache_gen
    stored = read_stored_key(HOME)
    if stored.value:
        result = (stored.value, "local", stored.storage)
    else:
        try:
            result = (resolve_api_key(), "environment", "")
        except RuntimeError:
            result = ("", "", "")
    with _lock:
        cur_key = (
            str(HOME),
            tuple(os.environ.get(name, "").strip() for name in _API_KEY_ENV_VARS),
        )
        if _api_key_cache_gen == gen and cur_key == cache_key:
            _api_key_cache = (cache_key, result)
    return result


def _api_key() -> tuple[str, str]:
    value, source, _ = _api_key_info()
    return value, source


def get_api_key_value() -> str:
    return _api_key_info()[0]


def _proxy_secret(proxy: str) -> tuple[str, ...]:
    return proxy_secrets(proxy)


def _write_private_text(path: Path, text: str) -> None:
    parent = path.parent
    created = not parent.exists()
    parent.mkdir(parents=True, exist_ok=True)
    if os.name == "posix" and created:
        try:
            os.chmod(parent, 0o700)
        except OSError:
            pass
    tmp = path.with_suffix(f".{uuid.uuid4().hex}.tmp")
    fd: int | None = None
    try:
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
        fd = os.open(str(tmp), flags, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fd = None
            fh.write(text)
            fh.flush()
            try:
                os.fsync(fh.fileno())
            except OSError:
                pass
        if os.name == "posix":
            os.chmod(tmp, 0o600)
        tmp.replace(path)
    except Exception:
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass
        tmp.unlink(missing_ok=True)
        raise


def _require_loopback(request: Request | None) -> None:
    if request is None:
        return
    if request.client and request.client.host in _LOOPBACK_CLIENTS:
        return
    if is_testclient_request(request):
        return
    raise HTTPException(403, msg("api.control.localOnly"))


def _ready(fn) -> bool:
    try:
        fn()
        return True
    except FileNotFoundError:
        return False


def task_active() -> bool:
    with _lock:
        return _job["state"] in ("running", "stopping")


def _require_idle() -> None:
    if task_active():
        raise HTTPException(409, msg("api.control.001"))


def _db_inventory(db_path: Path = DEFAULT_DB_PATH) -> dict:
    inventory = dict.fromkeys((
        "total", "eligible", "done", "pending", "error", "duplicates", "short", "missing",
        "bpm_count", "chorus_done", "embed_done", "embed_missing", "embed_error",
    ), 0)
    inventory.update(dup_samples=[], short_samples=[])
    with snapshot(db_path) as conn:
        tables = tables_in(conn)
        if "tracks" not in tables:
            return inventory
        cols = {r[1] for r in conn.execute("PRAGMA table_info(tracks)")}
        live = "COALESCE(is_missing,0)=0" if "is_missing" in cols else "1"
        eligible = eligible_sql(cols)
        bpm = "bpm IS NOT NULL" if "bpm" in cols else "0"
        chorus = "chorus_start_sec IS NOT NULL" if "chorus_start_sec" in cols else "0"
        short = f"is_duplicate=0 AND duration_sec < {MIN_DURATION_SEC}"
        inventory.update(conn.execute(
            f"""SELECT COUNT(*) FILTER (WHERE {live}) AS total,
                       COUNT(*) FILTER (WHERE NOT ({live})) AS missing,
                       COUNT(*) FILTER (WHERE {live} AND is_duplicate=1) AS duplicates,
                       COUNT(*) FILTER (WHERE {live} AND {short}) AS short,
                       COUNT(*) FILTER (WHERE {eligible}) AS eligible,
                       COUNT(*) FILTER (WHERE {eligible} AND status='done') AS done,
                       COUNT(*) FILTER (WHERE {eligible} AND status IN ('processing','pending')) AS pending,
                       COUNT(*) FILTER (WHERE {eligible} AND status='error') AS error,
                       COUNT(*) FILTER (WHERE {eligible} AND {bpm}) AS bpm_count,
                       COUNT(*) FILTER (WHERE {eligible} AND {chorus}) AS chorus_done
                FROM tracks"""
        ).fetchone())
        if "track_embeddings" in tables:
            inventory.update(conn.execute(
                f"""SELECT COUNT(*) FILTER (WHERE e.status='done' AND e.dimensions>0
                                         AND length(e.vector_blob)=e.dimensions*4) AS embed_done,
                           COUNT(*) FILTER (WHERE e.status='error') AS embed_error
                    FROM track_embeddings e JOIN tracks t ON t.id=e.track_id
                    WHERE e.model=? AND {eligible_sql(cols, "t.")}""", (DEFAULT_EMBED_MODEL,),
            ).fetchone())
        inventory["embed_missing"] = max(0, inventory["eligible"] - inventory["embed_done"])
        inventory["dup_samples"] = [dict(r) for r in conn.execute(
            f"SELECT id,title,artist,file_name,duplicate_reason FROM tracks WHERE {live} AND is_duplicate=1 ORDER BY id DESC LIMIT 40"
        )]
        inventory["short_samples"] = [dict(r) for r in conn.execute(
            f"""SELECT id,title,artist,file_name,ROUND(duration_sec,1) AS duration_sec FROM tracks
                WHERE {live} AND {short} ORDER BY duration_sec LIMIT 40"""
        )]
    return inventory


@router.get("/status")
def control_status(request: Request):
    _require_loopback(request)
    state = request.app.state
    with _lock:
        cfg = load_settings()
        job = {**_job, "lines": list(_output)}
    try:
        inventory = _db_inventory(getattr(state, "db_path", DEFAULT_DB_PATH))
    except sqlite3.Error as exc:
        raise HTTPException(503, msg("api.control.002")) from exc
    _, key_source, key_storage = _api_key_info()
    return {
        "settings": cfg.model_dump(),
        "directory_ready": bool(cfg.directory.strip()) and Path(cfg.directory).is_dir(),
        "detected_proxy": _cached_detect_default_proxy(),
        "embed_max_segment_sec": DEFAULT_MAX_SEGMENT_SEC,
        "model": DEFAULT_MODEL, "embed_model": DEFAULT_EMBED_MODEL,
        "key_source": key_source,
        "key_storage": key_storage,
        "preferred_key_storage": preferred_storage(),
        "can_pick_directory": _HAS_DIALOG,
        "can_save_key": True, "ffmpeg": _ready(resolve_ffmpeg_exe),
        "cli": _ready(resolve_gemini_api_exe), "job": job, "inventory": inventory,
        "revision": getattr(state, "revision", 0),
        "index_error": msg(getattr(state, "index_error", "")),
    }


@router.post("/directory")
def select_directory(request: Request):
    _require_loopback(request)
    if not _HAS_DIALOG or request.headers.get("X-Encore-Dialog") != "directory":
        raise HTTPException(400, msg("api.control.003"))
    if not _dialog_lock.acquire(blocking=False):
        raise HTTPException(409, msg("api.control.004"))
    try:
        dialog = Path(__file__).with_name("folder_dialog.py")
        cur_dir = load_settings().directory or str(Path.home())
        proc = subprocess.run(
            [sys.executable, "-I", "-X", "utf8", str(dialog), cur_dir],
            capture_output=True, text=True, encoding="utf-8", timeout=180, check=True,
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        return {"directory": proc.stdout.rstrip("\r\n")}
    except (OSError, subprocess.SubprocessError) as exc:
        raise HTTPException(503, msg("api.control.005")) from exc
    finally:
        _dialog_lock.release()


@router.post("/settings")
def save_settings(data: Preferences, request: Request):
    _require_loopback(request)
    with _lock:
        _require_idle()
        raw_dir = data.directory.strip().strip('"')
        if raw_dir:
            try:
                path = Path(raw_dir).expanduser()
            except (ValueError, RuntimeError) as exc:
                raise HTTPException(400, msg("api.control.006")) from exc
            if not path.is_absolute() or str(path).startswith("\\\\") or not path.is_dir():
                raise HTTPException(400, msg("api.control.007"))
            data.directory = str(path.resolve())
        else:
            data.directory = ""
        data.proxy = data.proxy.strip()
        if data.proxy:
            try:
                u = urlsplit(data.proxy)
                if u.scheme not in ("http", "https", "socks5") or not u.hostname or not u.port:
                    raise ValueError()
            except ValueError:
                raise HTTPException(400, msg("api.control.008"))
        _write_private_text(SETTINGS_FILE, data.model_dump_json(indent=2))
        return {"ok": True, "settings": data.model_dump()}


@router.post("/key")
async def update_key(request: Request):
    _require_loopback(request)
    content_type = (request.headers.get("content-type") or "").split(";", 1)[0].strip().lower()
    if content_type != "application/json":
        raise HTTPException(415, "Unsupported Media Type")
    raw = await request.body()
    try:
        payload = ApiKeyUpdate.model_validate_json(raw)
    except (ValidationError, ValueError):
        raise HTTPException(400, msg("api.control.009")) from None
    with _lock:
        _require_idle()
        if payload.delete is True:
            try:
                delete_stored_key(HOME)
            finally:
                _invalidate_api_key_cache()
            return {"ok": True, "key_storage": ""}
        cleaned = validate_api_key(payload.value)
        if not cleaned:
            raise HTTPException(400, msg("api.control.009"))
        try:
            storage = save_stored_key(HOME, cleaned)
        except (OSError, ValueError) as exc:
            raise HTTPException(500, msg("api.control.009")) from exc
        finally:
            _invalidate_api_key_cache()
        return {"ok": True, "key_storage": storage}


def parse_monitor_line(line: str, job: dict[str, object]) -> None:
    """Update job progress counters from either main.py or embeddings.py stdout."""
    m = re.search(r"Starting (?:batch|embedding) run: (\d+) tracks|Pending.*?(\d+)", line)
    if m:
        num = m.group(1) or m.group(2)
        if num and int(num) > 0:
            job["total"] = int(num)
    m_idx = re.match(r"^\[(\d+)/(\d+)\]", line)
    if m_idx and int(job.get("total") or 0) == 0 and int(m_idx.group(2)) > 0:
        job["total"] = int(m_idx.group(2))

    m_res = re.search(r"\[(OK|ERR|SKIP)\]", line) or re.match(r"^\[\d+/\d+\]\s+(OK|ERR|SKIP)\b", line)
    if m_res:
        tag = m_res.group(1)
        job["completed"] = int(job.get("completed") or 0) + 1
        if tag == "ERR":
            job["failed"] = int(job.get("failed") or 0) + 1


def _monitor(proc: subprocess.Popen[str], secrets: tuple[str, ...], refresh, early_load: bool) -> None:
    global _process
    assert proc.stdout is not None and proc.stdin is not None
    with proc.stdout:
        for raw in proc.stdout:
            line = raw.strip()
            if not line:
                continue
            line = mask_secret(line, *secrets)
            if early_load and line.startswith("[INDEXED]"):
                threading.Thread(target=refresh, daemon=True).start()
            with _lock:
                parse_monitor_line(line, _job)
                _output.append(line[:320])
    code = proc.wait()
    with _lock:
        was_stopping = _job["state"] == "stopping"
        try:
            proc.stdin.close()
        except OSError:
            pass
        _process = None
    # Always expose work committed before an interruption or a provider failure.
    try:
        refresh()
    finally:
        with _lock:
            stopped = was_stopping or code == 75
            _job["state"] = "stopped" if stopped else ("failed" if code else "done")


@router.post("/start")
def start_task(task: TaskRequest, request: Request):
    global _process
    _require_loopback(request)
    db_path = getattr(request.app.state, "db_path", DEFAULT_DB_PATH)
    with _lock:
        _require_idle()
        cfg = load_settings()
        if task.directory is not None and task.directory != cfg.directory:
            raise HTTPException(409, msg("api.control.010"))
        if task.kind == "embed" and task.embed_mode is not None and task.embed_mode != cfg.embed_mode:
            raise HTTPException(409, msg("api.control.changedMode"))
        if not cfg.directory.strip() or not Path(cfg.directory).is_dir():
            raise HTTPException(400, msg("api.control.011"))

        env = os.environ.copy()
        secret = ""
        proxy_args: list[str]
        if cfg.proxy:
            # Pass proxy via env so embedded proxy credentials never appear in argv.
            env["ENCORE_PROXY"] = cfg.proxy
            proxy_args = []
        else:
            env.pop("ENCORE_PROXY", None)
            proxy_args = ["--proxy", ""]

        if task.kind == "embed":
            secret = get_api_key_value()
            if not secret or not _ready(resolve_ffmpeg_exe):
                raise HTTPException(400, msg("api.control.012"))
            env["GEMINI_API_KEY"] = secret
            env.pop("GOOGLE_API_KEY", None)
            env.pop("GEMINI_FREE_API_KEY", None)
            cmd = [
                sys.executable, "-X", "utf8", "-u", str(BACKEND_DIR / "embeddings.py"),
                "--db", str(db_path),
                "--model", DEFAULT_EMBED_MODEL,
                *proxy_args,
                "run", "--music-dir", cfg.directory, "--mode", cfg.embed_mode, "--dim", str(DEFAULT_EMBED_DIMENSIONS),
                "--rpm", str(cfg.embed_rpm), "--tpm", str(cfg.embed_tpm), "--rpd", str(cfg.embed_rpd),
                "--concurrency", str(cfg.embed_concurrency),
            ]
            if task.limit:
                cmd.extend(["--limit", str(task.limit)])
            if task.retry:
                cmd.append("--retry-errors")
        else:
            cmd = [
                sys.executable, "-X", "utf8", "-u", str(BACKEND_DIR / "main.py"),
                "--db", str(db_path),
                "--music-dir", cfg.directory,
                *proxy_args,
            ]
            for name in ("rpm", "tpm", "rpd", "concurrency"):
                cmd.extend([f"--{name}", str(getattr(cfg, name))])
            cmd.append(task.kind)
            if task.kind == "scan":
                env.pop("GEMINI_API_KEY", None)
                env.pop("GOOGLE_API_KEY", None)
                env.pop("GEMINI_FREE_API_KEY", None)
                if task.metadata_only:
                    cmd.append("--metadata-only")
            if task.kind == "run":
                secret = get_api_key_value()
                if not secret or not _ready(resolve_ffmpeg_exe):
                    raise HTTPException(400, msg("api.control.013"))
                env["GEMINI_API_KEY"] = secret
                env.pop("GOOGLE_API_KEY", None)
                env.pop("GEMINI_FREE_API_KEY", None)
                if task.limit:
                    cmd.extend(["--limit", str(task.limit)])
                if task.rescan:
                    cmd.append("--rescan")
                if task.upgrade:
                    cmd.append("--upgrade")
                if not task.retry:
                    cmd.append("--no-retry-errors")

        env["ENCORE_CONTROLLER_PIPE"] = "1"
        secrets = tuple(dict.fromkeys(item for item in (secret, *_proxy_secret(cfg.proxy)) if item))

        _process = subprocess.Popen(
            cmd,
            cwd=BACKEND_DIR,
            env=env,
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            encoding="utf-8",
            errors="replace",
            creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        _output.clear()
        _job.update(state="running", kind=task.kind, completed=0, failed=0, total=0)
        refresh = getattr(request.app.state, "refresh_catalogue", lambda: None)
        early_load = task.kind == "scan" and not task.metadata_only
        threading.Thread(target=_monitor, args=(_process, secrets, refresh, early_load), daemon=True).start()
        return {"ok": True}


def stop_task(wait_timeout: float = 0.0) -> None:
    proc: subprocess.Popen[str] | None = None
    with _lock:
        if _job["state"] == "running" and _process is not None:
            proc = _process
            if proc.stdin is not None:
                try:
                    proc.stdin.close()
                except OSError:
                    pass
            _job["state"] = "stopping"
        elif _job["state"] == "stopping" and _process is not None and wait_timeout > 0:
            proc = _process
    if proc is None or wait_timeout <= 0:
        return
    try:
        proc.wait(timeout=wait_timeout)
        return
    except subprocess.TimeoutExpired:
        pass
    except OSError:
        return
    try:
        proc.terminate()
    except OSError:
        return
    escalate_timeout = min(1.0, wait_timeout)
    try:
        proc.wait(timeout=escalate_timeout)
        return
    except subprocess.TimeoutExpired:
        pass
    except OSError:
        return
    try:
        proc.kill()
    except OSError:
        return
    try:
        proc.wait(timeout=escalate_timeout)
    except (subprocess.TimeoutExpired, OSError):
        pass


@router.post("/stop")
def stop_task_route(request: Request):
    _require_loopback(request)
    stop_task()
    return {"ok": True}
