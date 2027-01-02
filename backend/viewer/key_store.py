"""Cross-platform persistent storage for the user's Gemini API key.

Order of preference when saving from the web UI:
  1. Windows DPAPI (``win32crypt`` -> ``<home>/key.dpapi``)
  2. macOS Keychain (``/usr/bin/security -i`` over stdin, never in argv)
  3. Linux Secret Service (``secret-tool`` over stdin, never in argv)
  4. User-private local file (``<home>/key.local``, created with mode 0600 on POSIX)

All OS-vault entries are scoped by a hash of ``home.resolve()`` so isolated
``ENCORE_CONFIG_DIR`` test runs never collide with a real user's saved key.
"""

from __future__ import annotations

import hashlib
import os
import re
import shutil
import subprocess
import sys
import uuid
from dataclasses import dataclass
from pathlib import Path

try:
    import win32crypt
except ImportError:
    win32crypt = None

SERVICE_NAME = "Encore Gemini API Key"
_KEY_PATTERN = re.compile(r"[!-~]{8,512}")
_TIMEOUT_SEC = 5.0


@dataclass(frozen=True)
class StoredKey:
    value: str
    storage: str  # "dpapi" | "keychain" | "secret_service" | "private_file" | ""


def validate_api_key(value: object) -> str | None:
    if not isinstance(value, str):
        return None
    cleaned = value.strip()
    return cleaned if _KEY_PATTERN.fullmatch(cleaned) else None


def _scope_id(home: Path) -> str:
    digest = hashlib.sha256(str(home.resolve()).encode("utf-8", errors="replace")).hexdigest()
    return f"encore-{digest[:12]}"


def _dpapi_path(home: Path) -> Path:
    return home / "key.dpapi"


def _private_file_path(home: Path) -> Path:
    return home / "key.local"


def _ensure_private_dir(home: Path) -> None:
    home.mkdir(parents=True, exist_ok=True)
    if os.name == "posix":
        try:
            os.chmod(home, 0o700)
        except OSError:
            pass


def _security_exe() -> str | None:
    if sys.platform != "darwin":
        return None
    for candidate in ("/usr/bin/security", shutil.which("security")):
        if candidate and Path(candidate).is_file():
            return str(candidate)
    return None


def _secret_tool_exe() -> str | None:
    if not sys.platform.startswith("linux"):
        return None
    if not os.environ.get("DBUS_SESSION_BUS_ADDRESS", "").strip():
        return None
    return shutil.which("secret-tool")


def _escape_security_arg(value: str) -> str:
    return '"' + value.replace("\\", "\\\\").replace('"', '\\"') + '"'


def _dpapi_read(home: Path) -> str:
    path = _dpapi_path(home)
    if not (path.is_file() and win32crypt):
        return ""
    try:
        raw = win32crypt.CryptUnprotectData(path.read_bytes(), None, None, None, 1)[1].decode("utf-8")
        return raw.strip()
    except Exception:
        # A copied DPAPI file cannot be opened under another Windows account.
        return ""


def _dpapi_write(home: Path, value: str) -> bool:
    if not win32crypt:
        return False
    _ensure_private_dir(home)
    tmp = _dpapi_path(home).with_suffix(f".{uuid.uuid4().hex}.tmp")
    try:
        blob = win32crypt.CryptProtectData(value.encode("utf-8"), "Encore", None, None, None, 1)
        tmp.write_bytes(blob)
        tmp.replace(_dpapi_path(home))
        return True
    except Exception:
        tmp.unlink(missing_ok=True)
        return False


def _dpapi_delete(home: Path) -> None:
    _dpapi_path(home).unlink(missing_ok=True)


def _keychain_read(home: Path) -> str:
    exe = _security_exe()
    if not exe:
        return ""
    account = _scope_id(home)
    try:
        proc = subprocess.run(
            [exe, "find-generic-password", "-w", "-a", account, "-s", SERVICE_NAME],
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            timeout=_TIMEOUT_SEC, check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return ""
    return proc.stdout.strip() if proc.returncode == 0 else ""


def _keychain_write(home: Path, value: str) -> bool:
    exe = _security_exe()
    if not exe:
        return False
    account = _scope_id(home)
    # Pass the secret via `security -i` stdin so it never appears in process argv.
    command = (
        f"add-generic-password -U -a {_escape_security_arg(account)} "
        f"-s {_escape_security_arg(SERVICE_NAME)} -w {_escape_security_arg(value)}\n"
    )
    try:
        proc = subprocess.run(
            [exe, "-i"],
            input=command,
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            timeout=_TIMEOUT_SEC, check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return False
    return proc.returncode == 0 and _keychain_read(home) == value


def _keychain_delete(home: Path) -> None:
    exe = _security_exe()
    if not exe:
        return
    account = _scope_id(home)
    try:
        subprocess.run(
            [exe, "delete-generic-password", "-a", account, "-s", SERVICE_NAME],
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            timeout=_TIMEOUT_SEC, check=False,
        )
    except (OSError, subprocess.SubprocessError):
        pass


def _secret_service_read(home: Path) -> str:
    exe = _secret_tool_exe()
    if not exe:
        return ""
    scope = _scope_id(home)
    try:
        proc = subprocess.run(
            [exe, "lookup", "app", "encore", "scope", scope],
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            timeout=_TIMEOUT_SEC, check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return ""
    return proc.stdout.strip() if proc.returncode == 0 else ""


def _secret_service_write(home: Path, value: str) -> bool:
    exe = _secret_tool_exe()
    if not exe:
        return False
    scope = _scope_id(home)
    try:
        proc = subprocess.run(
            [exe, "store", f"--label={SERVICE_NAME}", "app", "encore", "scope", scope],
            input=value,
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            timeout=_TIMEOUT_SEC, check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return False
    return proc.returncode == 0


def _secret_service_delete(home: Path) -> None:
    exe = _secret_tool_exe()
    if not exe:
        return
    scope = _scope_id(home)
    try:
        subprocess.run(
            [exe, "clear", "app", "encore", "scope", scope],
            capture_output=True, text=True, encoding="utf-8", errors="replace",
            timeout=_TIMEOUT_SEC, check=False,
        )
    except (OSError, subprocess.SubprocessError):
        pass


def _private_file_read(home: Path) -> str:
    path = _private_file_path(home)
    if not path.is_file():
        return ""
    try:
        return path.read_text(encoding="utf-8").strip()
    except OSError:
        return ""


def _private_file_write(home: Path, value: str) -> bool:
    _ensure_private_dir(home)
    target = _private_file_path(home)
    tmp = target.with_suffix(f".{uuid.uuid4().hex}.tmp")
    fd: int | None = None
    try:
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL
        fd = os.open(str(tmp), flags, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as fh:
            fd = None
            fh.write(value)
            fh.flush()
            try:
                os.fsync(fh.fileno())
            except OSError:
                pass
        if os.name == "posix":
            os.chmod(tmp, 0o600)
        tmp.replace(target)
        return True
    except OSError:
        if fd is not None:
            try:
                os.close(fd)
            except OSError:
                pass
        tmp.unlink(missing_ok=True)
        return False


def _private_file_delete(home: Path) -> None:
    _private_file_path(home).unlink(missing_ok=True)


def preferred_storage() -> str:
    if sys.platform == "win32" and win32crypt:
        return "dpapi"
    if _security_exe():
        return "keychain"
    if _secret_tool_exe():
        return "secret_service"
    return "private_file"


def read_stored_key(home: Path) -> StoredKey:
    if value := _dpapi_read(home):
        return StoredKey(value, "dpapi")
    if value := _keychain_read(home):
        return StoredKey(value, "keychain")
    if value := _secret_service_read(home):
        return StoredKey(value, "secret_service")
    if value := _private_file_read(home):
        return StoredKey(value, "private_file")
    return StoredKey("", "")


def save_stored_key(home: Path, value: str) -> str:
    """Persist ``value`` using the strongest available backend and return its storage id."""
    cleaned = validate_api_key(value)
    if not cleaned:
        raise ValueError("Invalid API key format")
    if _dpapi_write(home, cleaned):
        _private_file_delete(home)
        return "dpapi"
    if _keychain_write(home, cleaned):
        _private_file_delete(home)
        return "keychain"
    if _secret_service_write(home, cleaned):
        _private_file_delete(home)
        return "secret_service"
    if _private_file_write(home, cleaned):
        return "private_file"
    raise OSError("Unable to persist API key")


def delete_stored_key(home: Path) -> None:
    _dpapi_delete(home)
    _keychain_delete(home)
    _secret_service_delete(home)
    _private_file_delete(home)
