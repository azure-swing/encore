"""Offline tests for cross-platform API key storage, control guards, and log masking."""

from __future__ import annotations

import asyncio
from contextlib import closing
import io
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi import FastAPI
from fastapi.testclient import TestClient

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
import db
import embeddings
import gemini_cli
import main
from config import PipelineConfig
from rate_limiter import SlidingWindowRateLimiter
from viewer import control, key_store


class _FakeDPAPI:
    def __init__(self, fail_decrypt: bool = False, fail_protect: bool = False):
        self.fail_decrypt = fail_decrypt
        self.fail_protect = fail_protect

    def CryptProtectData(self, data: bytes, desc, entropy, reserved, prompt, flags):
        assert flags == 1
        if self.fail_protect:
            raise RuntimeError("DPAPI protect failed")
        return b"ENC:" + data

    def CryptUnprotectData(self, blob: bytes, entropy, reserved, prompt, flags):
        if self.fail_decrypt or not blob.startswith(b"ENC:"):
            raise RuntimeError("DPAPI decrypt failed")
        return desc_and_data("Encore", blob[4:])


def desc_and_data(desc: str, data: bytes):
    return (desc, data)


class KeyStoreTests(unittest.TestCase):
    def setUp(self):
        self.home = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()

    def test_validate_api_key(self):
        self.assertEqual(key_store.validate_api_key("  test-key-12345  "), "test-key-12345")
        self.assertIsNone(key_store.validate_api_key("short"))
        self.assertIsNone(key_store.validate_api_key("bad key with spaces"))
        self.assertIsNone(key_store.validate_api_key("bad\nkey-12345"))
        self.assertIsNone(key_store.validate_api_key(1234567890))

    def test_dpapi_round_trip_and_cleanup(self):
        fake = _FakeDPAPI()
        with (
            patch.object(key_store, "win32crypt", fake),
            patch.object(key_store, "_security_exe", return_value=None),
            patch.object(key_store, "_secret_tool_exe", return_value=None),
        ):
            # Stale private file should be removed when OS vault succeeds.
            stale = self.home / "key.local"
            stale.write_text("old-fallback-key", encoding="utf-8")
            self.assertEqual(key_store.save_stored_key(self.home, "dpapi-secret-key"), "dpapi")
            self.assertFalse(stale.exists())
            stored = key_store.read_stored_key(self.home)
            self.assertEqual((stored.value, stored.storage), ("dpapi-secret-key", "dpapi"))
            key_store.delete_stored_key(self.home)
            self.assertEqual(key_store.read_stored_key(self.home).value, "")

    def test_dpapi_decrypt_failure_returns_empty(self):
        (self.home / "key.dpapi").write_bytes(b"corrupt")
        with (
            patch.object(key_store, "win32crypt", _FakeDPAPI(fail_decrypt=True)),
            patch.object(key_store, "_security_exe", return_value=None),
            patch.object(key_store, "_secret_tool_exe", return_value=None),
        ):
            self.assertEqual(key_store.read_stored_key(self.home).value, "")

    def test_macos_keychain_uses_stdin_never_argv(self):
        vault: dict[str, str] = {}
        calls: list[tuple[list[str], str | None]] = []

        def fake_run(cmd, input=None, **kwargs):
            calls.append((list(cmd), input))
            if "-i" in cmd:
                assert input is not None and "mac-secret-999" in input
                vault["val"] = "mac-secret-999"
                return subprocess.CompletedProcess(cmd, 0, "", "")
            if "find-generic-password" in cmd:
                if "val" in vault:
                    return subprocess.CompletedProcess(cmd, 0, vault["val"] + "\n", "")
                return subprocess.CompletedProcess(cmd, 44, "", "not found")
            if "delete-generic-password" in cmd:
                vault.pop("val", None)
                return subprocess.CompletedProcess(cmd, 0, "", "")
            return subprocess.CompletedProcess(cmd, 1, "", "")

        with (
            patch.object(key_store, "win32crypt", None),
            patch.object(key_store, "_security_exe", return_value="/usr/bin/security"),
            patch.object(key_store, "_secret_tool_exe", return_value=None),
            patch.object(key_store.subprocess, "run", side_effect=fake_run),
        ):
            self.assertEqual(key_store.save_stored_key(self.home, "mac-secret-999"), "keychain")
            for cmd, _ in calls:
                self.assertNotIn("mac-secret-999", " ".join(cmd))
            stored = key_store.read_stored_key(self.home)
            self.assertEqual((stored.value, stored.storage), ("mac-secret-999", "keychain"))
            key_store.delete_stored_key(self.home)
            self.assertEqual(key_store.read_stored_key(self.home).value, "")

    def test_linux_secret_service_uses_stdin_never_argv(self):
        vault: dict[str, str] = {}
        calls: list[tuple[list[str], str | None]] = []

        def fake_run(cmd, input=None, **kwargs):
            calls.append((list(cmd), input))
            if "store" in cmd:
                vault["val"] = input or ""
                return subprocess.CompletedProcess(cmd, 0, "", "")
            if "lookup" in cmd:
                if "val" in vault:
                    return subprocess.CompletedProcess(cmd, 0, vault["val"] + "\n", "")
                return subprocess.CompletedProcess(cmd, 1, "", "")
            if "clear" in cmd:
                vault.pop("val", None)
                return subprocess.CompletedProcess(cmd, 0, "", "")
            return subprocess.CompletedProcess(cmd, 1, "", "")

        with (
            patch.object(key_store, "win32crypt", None),
            patch.object(key_store, "_security_exe", return_value=None),
            patch.object(key_store, "_secret_tool_exe", return_value="/usr/bin/secret-tool"),
            patch.object(key_store.subprocess, "run", side_effect=fake_run),
        ):
            self.assertEqual(key_store.save_stored_key(self.home, "linux-secret-777"), "secret_service")
            for cmd, _ in calls:
                self.assertNotIn("linux-secret-777", " ".join(cmd))
            stored = key_store.read_stored_key(self.home)
            self.assertEqual((stored.value, stored.storage), ("linux-secret-777", "secret_service"))
            key_store.delete_stored_key(self.home)
            self.assertEqual(key_store.read_stored_key(self.home).value, "")

    def test_private_file_fallback_persists_and_deletes(self):
        with (
            patch.object(key_store, "win32crypt", None),
            patch.object(key_store, "_security_exe", return_value=None),
            patch.object(key_store, "_secret_tool_exe", return_value=None),
        ):
            self.assertEqual(key_store.save_stored_key(self.home, "fallback-key-123"), "private_file")
            path = self.home / "key.local"
            self.assertTrue(path.is_file())
            if os.name == "posix":
                self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            stored = key_store.read_stored_key(self.home)
            self.assertEqual((stored.value, stored.storage), ("fallback-key-123", "private_file"))
            key_store.delete_stored_key(self.home)
            self.assertFalse(path.exists())

    def test_dpapi_save_failure_removes_stale_entry_before_fallback(self):
        with (
            patch.object(key_store, "win32crypt", _FakeDPAPI()),
            patch.object(key_store, "_security_exe", return_value=None),
            patch.object(key_store, "_secret_tool_exe", return_value=None),
        ):
            self.assertEqual(key_store.save_stored_key(self.home, "old-dpapi-key"), "dpapi")
            self.assertTrue((self.home / "key.dpapi").is_file())

        with (
            patch.object(key_store, "win32crypt", _FakeDPAPI(fail_protect=True)),
            patch.object(key_store, "_security_exe", return_value=None),
            patch.object(key_store, "_secret_tool_exe", return_value=None),
        ):
            self.assertEqual(key_store.save_stored_key(self.home, "new-fallback-key"), "private_file")
            self.assertFalse((self.home / "key.dpapi").exists())
            stored = key_store.read_stored_key(self.home)
            self.assertEqual((stored.value, stored.storage), ("new-fallback-key", "private_file"))

    def test_dpapi_save_failure_raises_if_stale_dpapi_cannot_be_removed(self):
        with (
            patch.object(key_store, "win32crypt", _FakeDPAPI()),
            patch.object(key_store, "_security_exe", return_value=None),
            patch.object(key_store, "_secret_tool_exe", return_value=None),
        ):
            self.assertEqual(key_store.save_stored_key(self.home, "old-dpapi-key"), "dpapi")

        dpapi_path = self.home / "key.dpapi"
        real_unlink = Path.unlink

        def guarded_unlink(p: Path, missing_ok: bool = False):
            if p == dpapi_path:
                raise PermissionError("locked")
            return real_unlink(p, missing_ok=missing_ok)

        with (
            patch.object(key_store, "win32crypt", _FakeDPAPI(fail_protect=True)),
            patch.object(key_store, "_security_exe", return_value=None),
            patch.object(key_store, "_secret_tool_exe", return_value=None),
            patch.object(Path, "unlink", guarded_unlink),
        ):
            with self.assertRaises(RuntimeError):
                key_store.save_stored_key(self.home, "new-fallback-key")
            self.assertFalse((self.home / "key.local").exists())
            stored = key_store.read_stored_key(self.home)
            self.assertEqual((stored.value, stored.storage), ("old-dpapi-key", "dpapi"))

    def test_dpapi_unavailable_cleans_or_guards_stale_dpapi_file(self):
        dpapi_path = self.home / "key.dpapi"
        dpapi_path.write_bytes(b"ENC:old-dpapi-key")
        real_unlink = Path.unlink

        def guarded_unlink(p: Path, missing_ok: bool = False):
            if p == dpapi_path:
                raise PermissionError("locked")
            return real_unlink(p, missing_ok=missing_ok)

        with (
            patch.object(key_store, "win32crypt", None),
            patch.object(key_store, "_security_exe", return_value=None),
            patch.object(key_store, "_secret_tool_exe", return_value=None),
            patch.object(Path, "unlink", guarded_unlink),
        ):
            with self.assertRaises(RuntimeError):
                key_store.save_stored_key(self.home, "new-fallback-key")
            self.assertFalse((self.home / "key.local").exists())

        with (
            patch.object(key_store, "win32crypt", None),
            patch.object(key_store, "_security_exe", return_value=None),
            patch.object(key_store, "_secret_tool_exe", return_value=None),
        ):
            self.assertEqual(key_store.save_stored_key(self.home, "new-fallback-key"), "private_file")
            self.assertFalse(dpapi_path.exists())
            self.assertEqual(
                key_store.read_stored_key(self.home),
                key_store.StoredKey("new-fallback-key", "private_file"),
            )

    def test_keychain_save_failure_removes_stale_entry_or_raises(self):
        vault: dict[str, str] = {"val": "old-mac-secret"}
        delete_should_fail = False

        def fake_run(cmd, input=None, **kwargs):
            if "-i" in cmd:
                return subprocess.CompletedProcess(cmd, 1, "", "keychain write failed")
            if "find-generic-password" in cmd:
                if "val" in vault:
                    return subprocess.CompletedProcess(cmd, 0, vault["val"] + "\n", "")
                return subprocess.CompletedProcess(cmd, 44, "", "not found")
            if "delete-generic-password" in cmd:
                if delete_should_fail:
                    return subprocess.CompletedProcess(cmd, 36, "", "auth failed")
                vault.pop("val", None)
                return subprocess.CompletedProcess(cmd, 0, "", "")
            return subprocess.CompletedProcess(cmd, 1, "", "")

        with (
            patch.object(key_store, "win32crypt", None),
            patch.object(key_store, "_security_exe", return_value="/usr/bin/security"),
            patch.object(key_store, "_secret_tool_exe", return_value=None),
            patch.object(key_store.subprocess, "run", side_effect=fake_run),
        ):
            delete_should_fail = True
            with self.assertRaises(RuntimeError):
                key_store.save_stored_key(self.home, "new-mac-secret")
            self.assertFalse((self.home / "key.local").exists())
            self.assertEqual(
                key_store.read_stored_key(self.home),
                key_store.StoredKey("old-mac-secret", "keychain"),
            )

            delete_should_fail = False
            self.assertEqual(key_store.save_stored_key(self.home, "new-mac-secret"), "private_file")
            self.assertEqual(
                key_store.read_stored_key(self.home),
                key_store.StoredKey("new-mac-secret", "private_file"),
            )

    def test_keychain_locked_raises_without_writing_private_file(self):
        def locked_run(cmd, input=None, **kwargs):
            return subprocess.CompletedProcess(cmd, 36, "", "keychain locked")

        with (
            patch.object(key_store, "win32crypt", None),
            patch.object(key_store, "_security_exe", return_value="/usr/bin/security"),
            patch.object(key_store, "_secret_tool_exe", return_value=None),
            patch.object(key_store.subprocess, "run", side_effect=locked_run),
        ):
            with self.assertRaises(RuntimeError):
                key_store.save_stored_key(self.home, "new-mac-secret")
            self.assertFalse((self.home / "key.local").exists())

    def test_secret_service_save_failure_removes_stale_entry_or_raises(self):
        vault: dict[str, str] = {"val": "old-linux-secret"}
        clear_should_fail = False

        def fake_run(cmd, input=None, **kwargs):
            if "store" in cmd:
                return subprocess.CompletedProcess(cmd, 1, "", "store failed")
            if "lookup" in cmd:
                if "val" in vault:
                    return subprocess.CompletedProcess(cmd, 0, vault["val"] + "\n", "")
                return subprocess.CompletedProcess(cmd, 1, "", "")
            if "clear" in cmd:
                if clear_should_fail:
                    return subprocess.CompletedProcess(cmd, 1, "", "keyring locked")
                vault.pop("val", None)
                return subprocess.CompletedProcess(cmd, 0, "", "")
            return subprocess.CompletedProcess(cmd, 1, "", "")

        with (
            patch.object(key_store, "win32crypt", None),
            patch.object(key_store, "_security_exe", return_value=None),
            patch.object(key_store, "_secret_tool_exe", return_value="/usr/bin/secret-tool"),
            patch.object(key_store.subprocess, "run", side_effect=fake_run),
        ):
            clear_should_fail = True
            with self.assertRaises(RuntimeError):
                key_store.save_stored_key(self.home, "new-linux-secret")
            self.assertFalse((self.home / "key.local").exists())
            self.assertEqual(
                key_store.read_stored_key(self.home),
                key_store.StoredKey("old-linux-secret", "secret_service"),
            )

            clear_should_fail = False
            self.assertEqual(key_store.save_stored_key(self.home, "new-linux-secret"), "private_file")
            self.assertEqual(
                key_store.read_stored_key(self.home),
                key_store.StoredKey("new-linux-secret", "private_file"),
            )

    def test_secret_service_locked_raises_without_writing_private_file(self):
        def locked_run(cmd, input=None, **kwargs):
            return subprocess.CompletedProcess(cmd, 1, "", "Cannot unlock keyring")

        with (
            patch.object(key_store, "win32crypt", None),
            patch.object(key_store, "_security_exe", return_value=None),
            patch.object(key_store, "_secret_tool_exe", return_value="/usr/bin/secret-tool"),
            patch.object(key_store.subprocess, "run", side_effect=locked_run),
        ):
            with self.assertRaises(RuntimeError):
                key_store.save_stored_key(self.home, "new-linux-secret")
            self.assertFalse((self.home / "key.local").exists())

    def test_private_file_windows_acl_best_effort(self):
        with (
            patch.object(key_store, "win32crypt", None),
            patch.object(key_store, "_security_exe", return_value=None),
            patch.object(key_store, "_secret_tool_exe", return_value=None),
        ):
            # Fallback must still succeed when win32security is unavailable or raises.
            with patch.object(key_store, "win32security", None):
                self.assertEqual(key_store.save_stored_key(self.home, "no-acl-key-123"), "private_file")
                self.assertEqual(key_store.read_stored_key(self.home).value, "no-acl-key-123")

            class _FailingWin32Security:
                TOKEN_QUERY = 8

                def OpenProcessToken(self, *args):
                    raise OSError("ACL unsupported on filesystem")

            with (
                patch.object(key_store.os, "name", "nt"),
                patch.object(key_store, "win32security", _FailingWin32Security()),
            ):
                self.assertEqual(key_store.save_stored_key(self.home, "acl-err-key-123"), "private_file")
                self.assertEqual(key_store.read_stored_key(self.home).value, "acl-err-key-123")

            # On Windows with win32security present, verify a user-only protected DACL is applied.
            if os.name == "nt" and key_store.win32security is not None:
                self.assertEqual(key_store.save_stored_key(self.home, "acl-key-456789"), "private_file")
                path = self.home / "key.local"
                sd = key_store.win32security.GetFileSecurity(
                    str(path), key_store.win32security.DACL_SECURITY_INFORMATION
                )
                dacl = sd.GetSecurityDescriptorDacl()
                self.assertIsNotNone(dacl)
                self.assertEqual(dacl.GetAceCount(), 1)
                proc_handle = key_store.win32api.GetCurrentProcess()
                token = key_store.win32security.OpenProcessToken(
                    proc_handle, key_store.win32security.TOKEN_QUERY
                )
                try:
                    user_sid = key_store.win32security.GetTokenInformation(
                        token, key_store.win32security.TokenUser
                    )[0]
                finally:
                    token.Close()
                self.assertEqual(dacl.GetAce(0)[2], user_sid)


class ControlApiKeyTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.home = self.root / "config"
        self.db = self.root / "sample.db"
        self.enterContext(patch.object(control, "HOME", self.home))
        self.enterContext(patch.object(control, "KEY_FILE", self.home / "key.dpapi"))
        self.enterContext(patch.object(control, "SETTINGS_FILE", self.home / "preferences.json"))
        self.enterContext(patch.dict(os.environ, {
            "GEMINI_API_KEY": "",
            "GOOGLE_API_KEY": "",
            "GEMINI_FREE_API_KEY": "",
        }))
        self.enterContext(patch.object(key_store, "win32crypt", None))
        self.enterContext(patch.object(key_store, "_security_exe", return_value=None))
        self.enterContext(patch.object(key_store, "_secret_tool_exe", return_value=None))
        self.app = FastAPI()
        self.app.state.db_path = self.db
        self.app.include_router(control.router)

    def test_save_status_and_delete_never_expose_key(self):
        secret = "AIzaTestSecretKey98765"
        with TestClient(self.app) as client:
            res = client.post("/api/control/key", json={"value": secret})
            self.assertEqual(res.status_code, 200)
            self.assertEqual(res.json()["key_storage"], "private_file")

            status = client.get("/api/control/status")
            self.assertEqual(status.status_code, 200)
            data = status.json()
            self.assertTrue(data["can_save_key"])
            self.assertEqual(data["key_source"], "local")
            self.assertEqual(data["key_storage"], "private_file")
            self.assertNotIn(secret, status.text)

            bad_json = client.post("/api/control/key", content="{not-json", headers={"Content-Type": "application/json"})
            self.assertEqual(bad_json.status_code, 400)

            bad_key = client.post("/api/control/key", json={"value": "x"})
            self.assertEqual(bad_key.status_code, 400)

            deleted = client.post("/api/control/key", json={"delete": True})
            self.assertEqual(deleted.status_code, 200)
            status_after = client.get("/api/control/status").json()
            self.assertEqual(status_after["key_source"], "")
            self.assertEqual(status_after["key_storage"], "")

    def test_non_loopback_client_blocked(self):
        with TestClient(self.app, client=("192.168.1.50", 54321)) as client:
            for path, payload in (
                ("/api/control/key", {"value": "valid-key-12345"}),
                ("/api/control/settings", {}),
                ("/api/control/start", {"kind": "scan"}),
                ("/api/control/stop", {}),
            ):
                res = client.post(path, json=payload)
                self.assertEqual(res.status_code, 403, f"expected 403 for {path}")


class MaskingAndEnvTests(unittest.TestCase):
    def test_monitor_masks_api_key_and_proxy_password(self):
        class FakeProc:
            def __init__(self, lines):
                self.stdout = io.StringIO("\n".join(lines) + "\n")
                self.stdin = io.StringIO()

            def wait(self):
                return 0

        control._output.clear()
        proc = FakeProc(["err key=secret-api-key proxy=http://u:proxy-pass@127.0.0.1:7890"])
        control._monitor(proc, ("secret-api-key", "proxy-pass"), lambda: None, False)
        output = "\n".join(control._output)
        self.assertNotIn("secret-api-key", output)
        self.assertNotIn("proxy-pass", output)
        self.assertIn("***", output)

    def test_build_cli_env_strips_secondary_api_keys(self):
        cfg = PipelineConfig(proxy_url="")
        with patch.dict(os.environ, {
            "GEMINI_API_KEY": "old-key",
            "GOOGLE_API_KEY": "secondary-key",
            "GEMINI_FREE_API_KEY": "free-key",
            "GOOGLE_APPLICATION_CREDENTIALS": "/tmp/gcp.json",
        }):
            env = gemini_cli.build_cli_env(cfg, "pasted-key-123")
        self.assertEqual(env["GEMINI_API_KEY"], "pasted-key-123")
        self.assertNotIn("GOOGLE_API_KEY", env)
        self.assertNotIn("GEMINI_FREE_API_KEY", env)
        self.assertNotIn("GOOGLE_APPLICATION_CREDENTIALS", env)

    def test_main_masks_secret_before_db_and_stderr(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        db_path = root / "test.db"
        db.init_db(db_path)
        audio = root / "song.wav"
        audio.write_bytes(b"RIFF0000WAVE")
        with closing(db.get_connection(db_path)) as conn, conn:
            conn.execute(
                """INSERT INTO tracks (
                    file_path, file_name, rel_dir, ext, file_size, file_mtime,
                    file_sha256, dedup_key, duration_sec, status, created_at, updated_at
                ) VALUES (?, ?, '', '.wav', 12, 1.0, 'sha', 'key', 90.0, 'pending', '2027-01-01T00:00:00Z', '2027-01-01T00:00:00Z')""",
                (str(audio), audio.name),
            )
            row = conn.execute("SELECT * FROM tracks WHERE file_path = ?", (str(audio),)).fetchone()

        class DummyCM:
            def __enter__(self):
                return audio

            def __exit__(self, *args):
                return False

        cfg = PipelineConfig(music_dir=root, db_path=db_path, proxy_url="")
        limiter = SlidingWindowRateLimiter(rpm_limit=10, tpm_limit=100_000, rpd_limit=100)
        stderr = io.StringIO()
        with (
            patch.object(main, "prepare_temp_mp3", return_value=DummyCM()),
            patch.object(main, "analyze", return_value=None),
            patch.object(main, "call_gemini_decide", side_effect=RuntimeError("boom top-secret-token")),
            patch.object(sys, "stderr", stderr),
        ):
            ok, _ = asyncio.run(main._process_one_track(row, cfg, limiter, secret="top-secret-token"))

        self.assertFalse(ok)
        self.assertNotIn("top-secret-token", stderr.getvalue())
        self.assertIn("***", stderr.getvalue())
        with closing(db.get_connection(db_path)) as conn:
            msg_saved = conn.execute("SELECT error_message FROM tracks WHERE id = ?", (row["id"],)).fetchone()[0]
        self.assertNotIn("top-secret-token", msg_saved)
        self.assertIn("***", msg_saved)

    def test_embeddings_run_caches_secret_across_error_handler(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        db_path = root / "emb.db"
        db.init_db(db_path)
        audio = root / "song.wav"
        audio.write_bytes(b"RIFF0000WAVE")
        with closing(db.get_connection(db_path)) as conn, conn:
            conn.execute(
                """INSERT INTO tracks (
                    file_path, file_name, rel_dir, ext, file_size, file_mtime,
                    file_sha256, dedup_key, duration_sec, status, created_at, updated_at
                ) VALUES (?, ?, '', '.wav', 12, 1.0, 'sha', 'key', 90.0, 'done', '2027-01-01T00:00:00Z', '2027-01-01T00:00:00Z')""",
                (str(audio), audio.name),
            )

        events = []

        async def boom(*args, **kwargs):
            # Remove key mid-run to ensure except handler uses cached secret.
            os.environ["GEMINI_API_KEY"] = ""
            raise RuntimeError("failed with cached-key-999")

        with (
            patch.dict(os.environ, {"GEMINI_API_KEY": "cached-key-999", "GOOGLE_API_KEY": "", "GEMINI_FREE_API_KEY": ""}),
            patch.object(embeddings, "resolve_ffmpeg_exe", return_value="ffmpeg"),
            patch.object(embeddings, "embed_track_async", side_effect=boom),
        ):
            res = embeddings.run_batch_embeddings(
                embeddings.EmbeddingConfig(db_path=db_path, proxy_url=""),
                on_progress=events.append,
            )

        self.assertEqual(res["failed"], 1)
        err_event = [e for e in events if e.get("error")][0]
        self.assertNotIn("cached-key-999", err_event["error"])
        self.assertIn("***", err_event["error"])


if __name__ == "__main__":
    unittest.main()
