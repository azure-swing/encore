"""Offline security tests for loopback guards, preferences permissions, and proxy credential masking."""

from __future__ import annotations

import asyncio
import io
import os
import sys
import tempfile
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT / "backend") not in sys.path:
    sys.path.insert(0, str(ROOT / "backend"))

import db  # noqa: E402
import embeddings  # noqa: E402
import gemini_api  # noqa: E402
import main as tagging_main  # noqa: E402
from config import PipelineConfig  # noqa: E402
from rate_limiter import SlidingWindowRateLimiter  # noqa: E402
from viewer import control, key_store, playlists, server as viewer_server  # noqa: E402


def _seed_single_track(db_path: Path, audio_path: Path) -> int:
    db.init_db(db_path)
    audio_path.write_bytes(b"RIFF0000WAVE")
    with closing(db.get_connection(db_path)) as conn, conn:
        cur = conn.execute(
            """INSERT INTO tracks (
                file_path, file_name, rel_dir, ext, file_size, file_mtime,
                file_sha256, dedup_key, title, artist, album, duration_sec,
                status, created_at, updated_at
            ) VALUES (
                ?, ?, '', '.wav', 12, 1.0,
                'sha-track-1', 'dedup-track-1', 'Midnight Jazz', 'Miles', 'Kind', 180.0,
                'pending', '2027-01-01T00:00:00Z', '2027-01-01T00:00:00Z'
            )""",
            (str(audio_path), audio_path.name),
        )
        return int(cur.lastrowid)


class LoopbackGuardTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.home = self.root / "config"
        self.music_dir = self.root / "music"
        self.music_dir.mkdir(parents=True, exist_ok=True)
        self.audio_path = self.music_dir / "midnight_jazz.wav"
        self.db_path = self.root / "index" / "loopback_sample.db"
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self.track_id = _seed_single_track(self.db_path, self.audio_path)

        self.enterContext(patch.dict(os.environ, {
            "ENCORE_CONFIG_DIR": str(self.home),
            "GEMINI_API_KEY": "",
            "GOOGLE_API_KEY": "",
            "GEMINI_FREE_API_KEY": "",
        }))
        self.enterContext(patch.object(control, "HOME", self.home))
        self.enterContext(patch.object(control, "KEY_FILE", self.home / "key.dpapi"))
        self.enterContext(patch.object(control, "SETTINGS_FILE", self.home / "preferences.json"))
        self.enterContext(patch.object(key_store, "win32crypt", None))
        self.enterContext(patch.object(key_store, "_security_exe", return_value=None))
        self.enterContext(patch.object(key_store, "_secret_tool_exe", return_value=None))

        self._prev_db = getattr(viewer_server.app.state, "db_path", None)
        self._prev_allowed_host = getattr(viewer_server.app.state, "allowed_host", None)
        viewer_server.app.state.db_path = self.db_path
        viewer_server.app.state.allowed_host = "0.0.0.0"
        self.addCleanup(self._restore_app_state)

    def _restore_app_state(self):
        if self._prev_db is None:
            if hasattr(viewer_server.app.state, "db_path"):
                delattr(viewer_server.app.state, "db_path")
        else:
            viewer_server.app.state.db_path = self._prev_db

        if self._prev_allowed_host is None:
            if hasattr(viewer_server.app.state, "allowed_host"):
                delattr(viewer_server.app.state, "allowed_host")
        else:
            viewer_server.app.state.allowed_host = self._prev_allowed_host

    def test_non_loopback_rejected_on_control_status_admin_reload_and_online_embed(self):
        lan_headers = {
            "Origin": "http://192.168.1.50:8765",
            "Sec-Fetch-Site": "same-origin",
        }
        with TestClient(
            viewer_server.app,
            base_url="http://192.168.1.50:8765",
            client=("192.168.1.80", 54321),
        ) as client:
            status_resp = client.get("/api/control/status")
            self.assertEqual(status_resp.status_code, 403)

            reload_resp = client.post("/api/admin/reload", headers=lan_headers)
            self.assertEqual(reload_resp.status_code, 403)

            online_embed = client.post(
                "/api/query/embed",
                json={"text": "Midnight Jazz", "local_only": False},
                headers=lan_headers,
            )
            self.assertEqual(online_embed.status_code, 403)

            # Default local_only is False, so omitting it must also be rejected for non-loopback.
            default_embed = client.post(
                "/api/query/embed",
                json={"text": "Midnight Jazz"},
                headers=lan_headers,
            )
            self.assertEqual(default_embed.status_code, 403)

            # Explicit local_only=True remains allowed for LAN clients.
            local_embed = client.post(
                "/api/query/embed",
                json={"text": "Midnight Jazz", "local_only": True},
                headers=lan_headers,
            )
            self.assertEqual(local_embed.status_code, 200)
            self.assertEqual(local_embed.json()["mode"], "local")

            # Non-loopback reveal is also rejected even with valid dialog/library headers.
            meta = client.get("/api/meta").json()
            reveal_resp = client.post(
                f"/api/reveal/{self.track_id}",
                params={"revision": meta["revision"]},
                headers={
                    **lan_headers,
                    "X-Encore-Dialog": "reveal",
                    "X-Encore-Library": meta["library_id"],
                },
            )
            self.assertEqual(reveal_resp.status_code, 403)

    def test_loopback_ipv4_ipv6_and_ipv4_mapped_allowed(self):
        viewer_server.app.state.allowed_host = ""
        for client_ip, base_url, host_hdr, origin_hdr in (
            ("127.0.0.1", "http://127.0.0.1:8765", "127.0.0.1:8765", "http://127.0.0.1:8765"),
            ("::1", "http://localhost:8765", "[::1]:8765", "http://[::1]:8765"),
            ("::ffff:127.0.0.1", "http://127.0.0.1:8765", "127.0.0.1:8765", "http://127.0.0.1:8765"),
        ):
            headers = {
                "Host": host_hdr,
                "Origin": origin_hdr,
                "Sec-Fetch-Site": "same-origin",
            }
            with TestClient(
                viewer_server.app,
                base_url=base_url,
                client=(client_ip, 54321),
            ) as client:
                self.assertEqual(
                    client.get("/api/control/status", headers={"Host": host_hdr}).status_code,
                    200,
                    f"GET /api/control/status failed for {client_ip}",
                )
                self.assertEqual(
                    client.post("/api/admin/reload", headers=headers).status_code,
                    200,
                    f"POST /api/admin/reload failed for {client_ip}",
                )
                embed_resp = client.post(
                    "/api/query/embed",
                    json={"text": "Midnight Jazz", "local_only": False},
                    headers=headers,
                )
                self.assertEqual(
                    embed_resp.status_code,
                    200,
                    f"POST /api/query/embed failed for {client_ip}",
                )

                meta = client.get("/api/meta", headers={"Host": host_hdr}).json()
                with patch.object(viewer_server.subprocess, "Popen") as mock_popen:
                    reveal_resp = client.post(
                        f"/api/reveal/{self.track_id}",
                        params={"revision": meta["revision"]},
                        headers={
                            **headers,
                            "X-Encore-Dialog": "reveal",
                            "X-Encore-Library": meta["library_id"],
                        },
                    )
                self.assertEqual(
                    reveal_resp.status_code,
                    200,
                    f"POST /api/reveal failed for {client_ip}",
                )
                mock_popen.assert_called_once()


class PreferencesAndScanEnvTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.home = self.root / "new_config_home"
        self.music_dir = self.root / "music"
        self.music_dir.mkdir(parents=True, exist_ok=True)
        self.db_path = self.root / "sample.db"
        db.init_db(self.db_path)

        self.enterContext(patch.object(control, "HOME", self.home))
        self.enterContext(patch.object(control, "KEY_FILE", self.home / "key.dpapi"))
        self.enterContext(patch.object(control, "SETTINGS_FILE", self.home / "preferences.json"))

        self._prev_db = getattr(viewer_server.app.state, "db_path", None)
        viewer_server.app.state.db_path = self.db_path
        self.addCleanup(self._restore_state)

    def _restore_state(self):
        if self._prev_db is None:
            if hasattr(viewer_server.app.state, "db_path"):
                delattr(viewer_server.app.state, "db_path")
        else:
            viewer_server.app.state.db_path = self._prev_db
        with control._lock:
            control._job.update(state="idle", kind="", completed=0, failed=0, total=0)
            control._process = None

    def test_save_settings_writes_atomically_with_private_permissions(self):
        real_open = os.open
        open_modes: list[int] = []

        def spy_open(path, flags, mode=0o777, *args, **kwargs):
            open_modes.append(mode)
            return real_open(path, flags, mode, *args, **kwargs)

        with TestClient(viewer_server.app) as client, patch.object(control.os, "open", side_effect=spy_open):
            res = client.post(
                "/api/control/settings",
                json={
                    "directory": str(self.music_dir),
                    "proxy": "http://alice:p%40ss%3A1@127.0.0.1:7890",
                },
            )
        self.assertEqual(res.status_code, 200)
        prefs_file = self.home / "preferences.json"
        self.assertTrue(prefs_file.is_file())
        self.assertIn(0o600, open_modes)
        self.assertEqual(list(self.home.glob("*.tmp")), [])
        if os.name == "posix":
            self.assertEqual(self.home.stat().st_mode & 0o777, 0o700)
            self.assertEqual(prefs_file.stat().st_mode & 0o777, 0o600)

    def test_write_private_text_sets_posix_modes(self):
        target = self.root / "posix_home" / "preferences.json"
        chmod_calls: list[tuple[str, int]] = []

        def spy_chmod(path, mode):
            chmod_calls.append((str(path), mode))

        with (
            patch.object(control.os, "name", "posix"),
            patch.object(control.os, "chmod", side_effect=spy_chmod),
        ):
            control._write_private_text(target, '{"proxy": ""}')

        self.assertTrue(target.is_file())
        self.assertIn((str(target.parent), 0o700), chmod_calls)
        self.assertTrue(any(mode == 0o600 and p.endswith(".tmp") for p, mode in chmod_calls))

    def test_scan_task_env_strips_api_keys(self):
        captured_env: dict[str, str] = {}
        monitor_threads: list = []
        real_thread = control.threading.Thread

        def track_thread(*args, **kwargs):
            t = real_thread(*args, **kwargs)
            monitor_threads.append(t)
            return t

        class FakePopen:
            def __init__(self, cmd, *, env=None, **kwargs):
                captured_env.update(env or {})
                self.stdout = io.StringIO("")
                self.stdin = io.StringIO()

            def wait(self):
                return 0

        control._write_private_text(
            self.home / "preferences.json",
            control.Preferences(directory=str(self.music_dir), proxy="").model_dump_json(),
        )
        with (
            patch.dict(os.environ, {
                "GEMINI_API_KEY": "secret-gemini-key",
                "GOOGLE_API_KEY": "secret-google-key",
                "GEMINI_FREE_API_KEY": "secret-free-key",
            }),
            patch.object(control.subprocess, "Popen", side_effect=FakePopen),
            patch.object(control.threading, "Thread", side_effect=track_thread),
            TestClient(viewer_server.app) as client,
        ):
            res = client.post("/api/control/start", json={"kind": "scan", "metadata_only": True})
            self.assertEqual(res.status_code, 200)
            for t in monitor_threads:
                t.join(timeout=5)

        self.assertNotIn("GEMINI_API_KEY", captured_env)
        self.assertNotIn("GOOGLE_API_KEY", captured_env)
        self.assertNotIn("GEMINI_FREE_API_KEY", captured_env)


class ProxyMaskingTests(unittest.TestCase):
    def test_mask_secret_scrubs_api_keys_and_proxy_credentials(self):
        # Backward-compatible 2-arg call scrubs both API key and embedded proxy credentials.
        raw = "Failed via http://alice:s3cr3t@127.0.0.1:7890 with key AIzaMySecretKey12345"
        masked = gemini_api.mask_secret(raw, "AIzaMySecretKey12345")
        self.assertNotIn("AIzaMySecretKey12345", masked)
        self.assertNotIn("alice", masked)
        self.assertNotIn("s3cr3t", masked)
        self.assertIn("http://***:***@127.0.0.1:7890", masked)

        # Percent-encoded and decoded passwords are both masked via proxy_secrets + extra_secrets.
        proxy = "http://alice:p%40ss%3Aw0rd!@127.0.0.1:7890"
        p_secrets = gemini_api.proxy_secrets(proxy)
        self.assertIn("p%40ss%3Aw0rd!", p_secrets)
        self.assertIn("p@ss:w0rd!", p_secrets)
        self.assertEqual(control._proxy_secret(proxy), p_secrets)

        msg_text = (
            f"Proxy {proxy} rejected credentials p@ss:w0rd! "
            "(raw=p%40ss%3Aw0rd!) socks5://bob:other%23pass@proxy.local:1080"
        )
        scrubbed = gemini_api.mask_secret(msg_text, "", *p_secrets)
        self.assertNotIn("p%40ss%3Aw0rd!", scrubbed)
        self.assertNotIn("p@ss:w0rd!", scrubbed)
        self.assertNotIn("other%23pass", scrubbed)
        self.assertIn("http://***:***@127.0.0.1:7890", scrubbed)
        self.assertIn("socks5://***:***@proxy.local:1080", scrubbed)

        # Non-credential URLs containing '@' in path/query are preserved.
        benign = "GET https://example.com:8443/users/alice@example.com?cc=bob@example.com"
        self.assertEqual(gemini_api.mask_secret(benign, ""), benign)

    def test_monitor_masks_raw_and_percent_decoded_proxy_password(self):
        class FakeProc:
            def __init__(self, lines):
                self.stdout = io.StringIO("\n".join(lines) + "\n")
                self.stdin = io.StringIO()

            def wait(self):
                return 0

        proxy = "http://alice:p%40ss%2399@127.0.0.1:7890"
        control._output.clear()
        proc = FakeProc([
            f"connect {proxy} failed: invalid password p@ss#99 token=AIzaApiKey777"
        ])
        control._monitor(proc, ("AIzaApiKey777", *control._proxy_secret(proxy)), lambda: None, False)
        output = "\n".join(control._output)
        self.assertNotIn("AIzaApiKey777", output)
        self.assertNotIn("p%40ss%2399", output)
        self.assertNotIn("p@ss#99", output)
        self.assertIn("http://***:***@127.0.0.1:7890", output)

    def test_request_json_masks_proxy_credentials_in_error_body(self):
        async def fake_send():
            return 400, "Upstream rejected http://alice:s3cr3t@127.0.0.1:7890 key=AIzaKey000"

        with self.assertRaises(RuntimeError) as ctx:
            asyncio.run(gemini_api.request_json(
                fake_send,
                secret="AIzaKey000",
                operation="打标",
                retries=0,
                limiter=None,
                estimate=10,
                extra_secrets=gemini_api.proxy_secrets("http://alice:s3cr3t@127.0.0.1:7890"),
            ))
        err = str(ctx.exception)
        self.assertNotIn("s3cr3t", err)
        self.assertNotIn("AIzaKey000", err)
        self.assertIn("http://***:***@127.0.0.1:7890", err)

    def test_import_playlist_502_never_echoes_proxy_credentials(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        home = root / "config"
        db_path = root / "pl.db"
        db.init_db(db_path)

        proxy = "http://alice:p%40ss%3A502@127.0.0.1:7890"
        control._write_private_text(
            home / "preferences.json",
            control.Preferences(directory="", proxy=proxy).model_dump_json(),
        )

        prev_db = getattr(viewer_server.app.state, "db_path", None)
        viewer_server.app.state.db_path = db_path
        self.addCleanup(lambda: setattr(viewer_server.app.state, "db_path", prev_db) if prev_db is not None else None)

        def fail_fetch(*args, **kwargs):
            raise RuntimeError(
                f"Tunnel connection failed via {proxy}: auth rejected for p@ss:502"
            )

        with (
            patch.object(control, "HOME", home),
            patch.object(control, "SETTINGS_FILE", home / "preferences.json"),
            patch.object(playlists, "fetch_playlist", side_effect=fail_fetch),
            TestClient(viewer_server.app) as client,
        ):
            res = client.post(
                "/api/playlists/import",
                json={"url_or_id": "https://music.163.com/playlist?id=12345", "source": "netease"},
            )

        self.assertEqual(res.status_code, 502)
        body = res.text
        self.assertNotIn("p%40ss%3A502", body)
        self.assertNotIn("p@ss:502", body)
        self.assertNotIn("alice", body)
        self.assertIn("http://***:***@127.0.0.1:7890", body)

    def test_main_and_embeddings_mask_proxy_credentials_in_db_and_stderr(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        db_path = root / "pipe.db"
        audio = root / "song.wav"
        tid = _seed_single_track(db_path, audio)
        proxy = "http://alice:p%40ss%23pipe@127.0.0.1:7890"

        with closing(db.get_connection(db_path)) as conn:
            row = conn.execute("SELECT * FROM tracks WHERE id = ?", (tid,)).fetchone()

        class DummyCM:
            def __enter__(self):
                return audio

            def __exit__(self, *args):
                return False

        cfg = PipelineConfig(music_dir=root, db_path=db_path, proxy_url=proxy)
        limiter = SlidingWindowRateLimiter(rpm_limit=10, tpm_limit=100_000, rpd_limit=100)
        stderr = io.StringIO()
        with (
            patch.object(tagging_main, "prepare_temp_mp3", return_value=DummyCM()),
            patch.object(tagging_main, "analyze", return_value=None),
            patch.object(
                tagging_main,
                "call_gemini_decide",
                side_effect=RuntimeError(f"proxy {proxy} rejected p@ss#pipe key=AIzaMainKey1"),
            ),
            patch.object(sys, "stderr", stderr),
        ):
            ok, _ = asyncio.run(tagging_main._process_one_track(row, cfg, limiter, secret="AIzaMainKey1"))

        self.assertFalse(ok)
        self.assertNotIn("p%40ss%23pipe", stderr.getvalue())
        self.assertNotIn("p@ss#pipe", stderr.getvalue())
        self.assertNotIn("AIzaMainKey1", stderr.getvalue())
        self.assertIn("http://***:***@127.0.0.1:7890", stderr.getvalue())
        with closing(db.get_connection(db_path)) as conn:
            err_msg = conn.execute("SELECT error_message FROM tracks WHERE id = ?", (tid,)).fetchone()[0]
        self.assertNotIn("p%40ss%23pipe", err_msg)
        self.assertNotIn("p@ss#pipe", err_msg)
        self.assertNotIn("AIzaMainKey1", err_msg)

        # Now verify embeddings batch masks proxy credentials in track_embeddings.error_message and progress event.
        events = []

        async def boom_embed(*args, **kwargs):
            raise RuntimeError(f"embed via {proxy} rejected p@ss#pipe key=AIzaEmbKey1")

        with (
            patch.dict(os.environ, {"GEMINI_API_KEY": "AIzaEmbKey1", "GOOGLE_API_KEY": "", "GEMINI_FREE_API_KEY": ""}),
            patch.object(embeddings, "resolve_ffmpeg_exe", return_value="ffmpeg"),
            patch.object(embeddings, "embed_track_async", side_effect=boom_embed),
        ):
            res = embeddings.run_batch_embeddings(
                embeddings.EmbeddingConfig(db_path=db_path, proxy_url=proxy),
                on_progress=events.append,
            )

        self.assertEqual(res["failed"], 1)
        err_event = [e for e in events if e.get("error")][0]["error"]
        self.assertNotIn("p%40ss%23pipe", err_event)
        self.assertNotIn("p@ss#pipe", err_event)
        self.assertNotIn("AIzaEmbKey1", err_event)
        with closing(db.get_connection(db_path)) as conn:
            emb_err = conn.execute(
                "SELECT error_message FROM track_embeddings WHERE track_id = ?",
                (tid,),
            ).fetchone()[0]
        self.assertNotIn("p%40ss%23pipe", emb_err)
        self.assertNotIn("p@ss#pipe", emb_err)
        self.assertNotIn("AIzaEmbKey1", emb_err)


if __name__ == "__main__":
    unittest.main()
