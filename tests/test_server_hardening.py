"""Offline unit tests for viewer security headers, thread offloading, playlist fallback,
and subprocess/polling lifecycle hardening."""

from __future__ import annotations

import io
import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from contextlib import closing
from pathlib import Path
from unittest.mock import patch

import anyio
import numpy as np
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT / "backend") not in sys.path:
    sys.path.insert(0, str(ROOT / "backend"))

import db  # noqa: E402
import embeddings  # noqa: E402
from viewer import control, key_store, playlists, server as viewer_server  # noqa: E402


def _seed_track(db_path: Path, audio_path: Path, *, with_embedding: bool = False) -> int:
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
                'sha-hardening-1', 'dedup-hardening-1', 'Night Drive', 'Kavinsky', 'OutRun', 210.0,
                'done', '2027-01-01T00:00:00Z', '2027-01-01T00:00:00Z'
            )""",
            (str(audio_path), audio_path.name),
        )
        tid = int(cur.lastrowid)
        if with_embedding:
            vec = np.array([1.0, 0.0, 0.0, 0.0], dtype=np.float32)
            conn.execute(
                """INSERT INTO track_embeddings (
                    track_id, model, dimensions, segment_mode, segment_start_sec,
                    segment_duration_sec, chunk_count, vector_blob, l2_norm, raw_norm,
                    prompt_tokens, audio_bytes_sent, status, created_at, updated_at
                ) VALUES (
                    ?, ?, ?, 'center', 0.0, 60.0, 1, ?, 1.0, 1.0,
                    10, 12, 'done', '2027-01-01T00:00:00Z', '2027-01-01T00:00:00Z'
                )""",
                (tid, embeddings.DEFAULT_EMBED_MODEL, 4, vec.tobytes()),
            )
        return tid


class ServerHardeningTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.home = self.root / "config"
        self.music_dir = self.root / "music"
        self.music_dir.mkdir(parents=True, exist_ok=True)
        self.audio_path = self.music_dir / "night_drive.wav"
        self.db_path = self.root / "index" / "hardening.db"
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self.track_id = _seed_track(self.db_path, self.audio_path, with_embedding=True)

        self.enterContext(patch.dict(os.environ, {
            "ENCORE_CONFIG_DIR": str(self.home),
            "GEMINI_API_KEY": "",
            "GOOGLE_API_KEY": "",
            "GEMINI_FREE_API_KEY": "",
            "ENCORE_PROXY": "",
            "HTTP_PROXY": "",
            "http_proxy": "",
            "HTTPS_PROXY": "",
            "https_proxy": "",
            "ALL_PROXY": "",
            "all_proxy": "",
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
        viewer_server.app.state.allowed_host = ""
        control._invalidate_api_key_cache()
        control._proxy_detect_cache = None
        self.addCleanup(self._restore_state)

    def _restore_state(self):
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

        with control._lock:
            control._process = None
            control._output.clear()
            control._job.update(state="idle", kind="", completed=0, failed=0, total=0)
            control._api_key_cache = None
            control._proxy_detect_cache = None

    def test_security_response_headers_html_guide_api_and_svg_cover(self):
        with TestClient(
            viewer_server.app,
            base_url="http://localhost:8765",
            client=("127.0.0.1", 54321),
        ) as client:
            # 1. JSON API response gets nosniff + DENY and no HTML frame-ancestors override.
            meta_resp = client.get("/api/meta")
            self.assertEqual(meta_resp.status_code, 200)
            self.assertEqual(meta_resp.headers.get("x-content-type-options"), "nosniff")
            self.assertEqual(meta_resp.headers.get("x-frame-options"), "DENY")
            self.assertIsNone(meta_resp.headers.get("content-security-policy"))

            # 2. Early middleware 403 rejection also gets nosniff + DENY.
            blocked = client.get("/api/meta", headers={"Host": "evil.example:8765"})
            self.assertEqual(blocked.status_code, 403)
            self.assertEqual(blocked.headers.get("x-content-type-options"), "nosniff")
            self.assertEqual(blocked.headers.get("x-frame-options"), "DENY")

            # 3. Root HTML page gets frame-ancestors 'none' + nosniff + DENY.
            index_resp = client.get("/")
            self.assertEqual(index_resp.status_code, 200)
            self.assertTrue(index_resp.headers.get("content-type", "").startswith("text/html"))
            self.assertEqual(index_resp.headers.get("x-content-type-options"), "nosniff")
            self.assertEqual(index_resp.headers.get("x-frame-options"), "DENY")
            self.assertEqual(index_resp.headers.get("content-security-policy"), "frame-ancestors 'none'")

            # 4. /guide preserves its strict CSP while receiving nosniff + DENY.
            guide_resp = client.get("/guide")
            self.assertEqual(guide_resp.status_code, 200)
            self.assertEqual(guide_resp.headers.get("x-content-type-options"), "nosniff")
            self.assertEqual(guide_resp.headers.get("x-frame-options"), "DENY")
            guide_csp = guide_resp.headers.get("content-security-policy", "")
            self.assertIn("default-src 'none'", guide_csp)
            self.assertIn("frame-ancestors 'none'", guide_csp)
            self.assertNotEqual(guide_csp, "frame-ancestors 'none'")

            # 5. Fallback SVG cover receives sandbox CSP + nosniff + DENY.
            svg_resp = client.get(f"/api/cover/{self.track_id}")
            self.assertEqual(svg_resp.status_code, 200)
            self.assertEqual(svg_resp.headers.get("content-type"), "image/svg+xml")
            self.assertEqual(
                svg_resp.headers.get("content-security-policy"),
                "sandbox; default-src 'none'; style-src 'unsafe-inline'",
            )
            self.assertEqual(svg_resp.headers.get("x-content-type-options"), "nosniff")
            self.assertEqual(svg_resp.headers.get("x-frame-options"), "DENY")

            # 6. Non-SVG cover does not get the SVG sandbox CSP.
            with patch.object(
                viewer_server.media_cache,
                "get_cover",
                return_value=(b"\xff\xd8\xff\xd9", "image/jpeg"),
            ):
                jpg_resp = client.get(f"/api/cover/{self.track_id}")
            self.assertEqual(jpg_resp.status_code, 200)
            self.assertEqual(jpg_resp.headers.get("content-type"), "image/jpeg")
            self.assertIsNone(jpg_resp.headers.get("content-security-policy"))
            self.assertEqual(jpg_resp.headers.get("x-content-type-options"), "nosniff")
            self.assertEqual(jpg_resp.headers.get("x-frame-options"), "DENY")

    def test_playlist_import_falls_back_on_json_decode_error_but_aborts_on_value_error(self):
        with TestClient(
            viewer_server.app,
            base_url="http://localhost:8765",
            client=("127.0.0.1", 54321),
        ) as client:
            cfg = control.Preferences(proxy="http://127.0.0.1:7890")
            calls: list[str | None] = []

            def fake_fetch(raw: str, source: str = "auto", proxy_url: str | None = None):
                calls.append(proxy_url)
                if len(calls) == 1:
                    raise json.JSONDecodeError("Expecting value", "<html>captcha</html>", 0)
                return {
                    "source": "netease",
                    "source_id": "123456",
                    "name": "Fallback Playlist",
                    "cover_url": "",
                    "total_count": 1,
                    "tracks": [{"title": "Night Drive", "artist": "Kavinsky", "duration_sec": 210.0}],
                }

            with (
                patch.object(viewer_server, "load_settings", return_value=cfg),
                patch.object(playlists, "fetch_playlist", side_effect=fake_fetch),
            ):
                resp = client.post(
                    "/api/playlists/import",
                    json={"url_or_id": "123456", "source": "netease"},
                )

            self.assertEqual(resp.status_code, 200)
            # Domestic source tries direct (None) first, then configured proxy on JSONDecodeError.
            self.assertEqual(calls, [None, "http://127.0.0.1:7890"])
            self.assertEqual(resp.json()["playlist"]["name"], "Fallback Playlist")

            # Plain ValueError (e.g., invalid URL / SSRF guard) still aborts immediately with 400.
            bad_calls: list[str | None] = []

            def bad_value_fetch(raw: str, source: str = "auto", proxy_url: str | None = None):
                bad_calls.append(proxy_url)
                raise ValueError("Invalid playlist URL")

            with (
                patch.object(viewer_server, "load_settings", return_value=cfg),
                patch.object(playlists, "fetch_playlist", side_effect=bad_value_fetch),
            ):
                bad_resp = client.post(
                    "/api/playlists/import",
                    json={"url_or_id": "123456", "source": "netease"},
                )
            self.assertEqual(bad_resp.status_code, 400)
            self.assertEqual(bad_calls, [None])

    def test_api_query_embed_offloads_local_and_vector_search_to_worker_thread(self):
        with TestClient(
            viewer_server.app,
            base_url="http://localhost:8765",
            client=("127.0.0.1", 54321),
        ) as client:
            offload_calls = 0
            orig_run_sync = anyio.to_thread.run_sync

            async def spy_run_sync(func, *args, **kwargs):
                nonlocal offload_calls
                offload_calls += 1
                return await orig_run_sync(func, *args, **kwargs)

            with patch.object(viewer_server.anyio.to_thread, "run_sync", side_effect=spy_run_sync):
                res = client.post(
                    "/api/query/embed",
                    json={"text": "Night Drive", "local_only": True},
                )
            self.assertEqual(res.status_code, 200)
            body = res.json()
            self.assertEqual(body["mode"], "local")
            self.assertEqual(body["total"], 1)
            self.assertEqual(body["items"][0]["id"], self.track_id)
            self.assertGreaterEqual(offload_calls, 2)

            # Also exercise the online embedding ranking path with mocked embed_multimodal_async.
            offload_calls = 0

            async def fake_embed(**kwargs):
                return np.array([1.0, 0.0, 0.0, 0.0], dtype=np.float32), 12

            with (
                patch.object(viewer_server.anyio.to_thread, "run_sync", side_effect=spy_run_sync),
                patch.object(viewer_server, "get_api_key_value", return_value="AIzaFakeKey12345"),
                patch.object(embeddings, "embed_multimodal_async", side_effect=fake_embed),
            ):
                vec_res = client.post(
                    "/api/query/embed",
                    json={"text": "synthwave", "local_only": False},
                )
            self.assertEqual(vec_res.status_code, 200)
            vec_body = vec_res.json()
            self.assertEqual(vec_body["mode"], "text")
            self.assertEqual(vec_body["total"], 1)
            self.assertEqual(vec_body["items"][0]["id"], self.track_id)
            self.assertGreaterEqual(offload_calls, 4)

    def test_reveal_track_reaps_child_process_in_daemon_thread(self):
        with TestClient(
            viewer_server.app,
            base_url="http://localhost:8765",
            client=("127.0.0.1", 54321),
        ) as client:
            meta = client.get("/api/meta").json()
            waited = threading.Event()

            class FakeRevealProc:
                def wait(self):
                    waited.set()
                    return 0

            with patch.object(viewer_server.subprocess, "Popen", return_value=FakeRevealProc()):
                resp = client.post(
                    f"/api/reveal/{self.track_id}",
                    params={"revision": meta["revision"]},
                    headers={
                        "X-Encore-Dialog": "reveal",
                        "X-Encore-Library": meta["library_id"],
                    },
                )
            self.assertEqual(resp.status_code, 200)
            self.assertTrue(waited.wait(timeout=2.0), "reveal_track should reap child process via proc.wait()")

    def test_api_audio_stat_oserror_returns_404(self):
        with TestClient(
            viewer_server.app,
            base_url="http://localhost:8765",
            client=("127.0.0.1", 54321),
        ) as client:
            orig_stat = Path.stat

            def failing_stat(path_self: Path, *args, **kwargs):
                if path_self == self.audio_path:
                    raise OSError("Simulated TOCTOU disappearance")
                return orig_stat(path_self, *args, **kwargs)

            with (
                patch.object(Path, "is_file", return_value=True),
                patch.object(Path, "stat", autospec=True, side_effect=failing_stat),
            ):
                resp = client.get(f"/api/audio/{self.track_id}")
            self.assertEqual(resp.status_code, 404)

    def test_ipv6_url_formatting_for_wildcard_and_loopback(self):
        self.assertEqual(viewer_server._url_host("::"), "[::1]")
        self.assertEqual(viewer_server._url_host("::1"), "[::1]")
        self.assertEqual(viewer_server._url_host("[::1]"), "[::1]")
        self.assertEqual(viewer_server._url_host("0.0.0.0"), "127.0.0.1")
        self.assertEqual(viewer_server._url_host("127.0.0.1"), "127.0.0.1")

        # Verify main() prints and passes bracketed IPv6 URL when already running or starting.
        opened_urls: list[str] = []
        with (
            patch.object(sys, "argv", ["server.py", "--host", "::", "--port", "8765", "--open"]),
            patch.object(viewer_server, "_resolve_port", return_value=(8765, True)),
            patch.object(viewer_server.webbrowser, "open", side_effect=opened_urls.append),
        ):
            viewer_server.main()
        self.assertEqual(opened_urls, ["http://[::1]:8765/"])


class ProcessLifecycleAndCacheTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.home = self.root / "config"
        self.db_path = self.root / "lifecycle.db"
        db.init_db(self.db_path)

        self.enterContext(patch.dict(os.environ, {
            "ENCORE_CONFIG_DIR": str(self.home),
            "GEMINI_API_KEY": "",
            "GOOGLE_API_KEY": "",
            "GEMINI_FREE_API_KEY": "",
            "ENCORE_PROXY": "",
            "HTTP_PROXY": "",
            "http_proxy": "",
            "HTTPS_PROXY": "",
            "https_proxy": "",
            "ALL_PROXY": "",
            "all_proxy": "",
        }))
        self.enterContext(patch.object(control, "HOME", self.home))
        self.enterContext(patch.object(control, "KEY_FILE", self.home / "key.dpapi"))
        self.enterContext(patch.object(control, "SETTINGS_FILE", self.home / "preferences.json"))
        self.enterContext(patch.object(key_store, "win32crypt", None))
        self.enterContext(patch.object(key_store, "_security_exe", return_value=None))
        self.enterContext(patch.object(key_store, "_secret_tool_exe", return_value=None))
        self.addCleanup(self._reset_control_state)
        self._reset_control_state()

    def _reset_control_state(self):
        with control._lock:
            control._process = None
            control._output.clear()
            control._job.update(state="idle", kind="", completed=0, failed=0, total=0)
            control._api_key_cache = None
            control._proxy_detect_cache = None

    def test_stop_task_escalates_to_terminate_and_kill_for_unresponsive_process(self):
        class StubbornProc:
            def __init__(self, *, exit_on_terminate: bool = False):
                self.stdin = io.StringIO()
                self.exit_on_terminate = exit_on_terminate
                self.terminated = False
                self.killed = False
                self.wait_calls: list[float | None] = []

            def wait(self, timeout=None):
                self.wait_calls.append(timeout)
                if self.killed:
                    return -9
                if self.terminated and self.exit_on_terminate:
                    return -15
                raise subprocess.TimeoutExpired(cmd="fake", timeout=timeout or 0.0)

            def terminate(self):
                self.terminated = True

            def kill(self):
                self.killed = True

        # Case 1: ignores stdin close AND terminate -> must escalate all the way to kill().
        proc1 = StubbornProc(exit_on_terminate=False)
        with control._lock:
            control._process = proc1
            control._job["state"] = "running"

        control.stop_task(wait_timeout=0.05)
        self.assertTrue(proc1.stdin.closed)
        self.assertTrue(proc1.terminated)
        self.assertTrue(proc1.killed)
        self.assertEqual(len(proc1.wait_calls), 3)
        self.assertEqual(control._job["state"], "stopping")

        # Case 2: exits on terminate() -> must NOT call kill().
        proc2 = StubbornProc(exit_on_terminate=True)
        with control._lock:
            control._process = proc2
            control._job["state"] = "running"

        control.stop_task(wait_timeout=0.05)
        self.assertTrue(proc2.stdin.closed)
        self.assertTrue(proc2.terminated)
        self.assertFalse(proc2.killed)
        self.assertEqual(len(proc2.wait_calls), 2)

        # Case 3: already in "stopping" state on shutdown -> still escalates when wait_timeout > 0.
        proc3 = StubbornProc(exit_on_terminate=False)
        with control._lock:
            control._process = proc3
            control._job["state"] = "stopping"

        control.stop_task(wait_timeout=0.05)
        self.assertTrue(proc3.terminated)
        self.assertTrue(proc3.killed)

    def test_monitor_does_not_misreport_completed_job_when_stop_arrives_during_refresh(self):
        class CleanProc:
            def __init__(self):
                self.stdout = io.StringIO("[1/1] OK song.wav\n")
                self.stdin = io.StringIO()

            def wait(self):
                return 0

        proc = CleanProc()
        with control._lock:
            control._process = proc
            control._job.update(state="running", kind="scan", completed=0, failed=0, total=0)

        refresh_saw_stop_attempt = False

        def slow_refresh():
            nonlocal refresh_saw_stop_attempt
            # Simulate a late /api/control/stop request arriving while refresh() is running.
            control.stop_task()
            # Even if state were externally flipped to "stopping" during refresh,
            # the exit status captured before refresh() must still win.
            with control._lock:
                control._job["state"] = "stopping"
            refresh_saw_stop_attempt = True

        control._monitor(proc, (), slow_refresh, early_load=False)
        self.assertTrue(refresh_saw_stop_attempt)
        self.assertEqual(control._job["state"], "done")
        self.assertIsNone(control._process)
        self.assertFalse(control.task_active())

    def test_monitor_reports_stopped_when_stop_requested_before_exit(self):
        class StoppedProc:
            def __init__(self):
                self.stdout = io.StringIO("line\n")
                self.stdin = io.StringIO()

            def wait(self):
                control.stop_task()
                return 0

        proc = StoppedProc()
        with control._lock:
            control._process = proc
            control._job.update(state="running", kind="run", completed=0, failed=0, total=0)

        control._monitor(proc, (), lambda: None, early_load=False)
        self.assertEqual(control._job["state"], "stopped")
        self.assertIsNone(control._process)

    def test_monitor_early_load_dispatches_refresh_off_stdout_drain_thread(self):
        release_early_refresh = threading.Event()
        early_refresh_started = threading.Event()
        stdout_drained = threading.Event()
        refresh_threads: list[int] = []

        class BlockingStream:
            def __init__(self):
                self._lines = iter(["[INDEXED] 10 tracks\n", "[1/1] OK song.wav\n"])

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def __iter__(self):
                return self

            def __next__(self):
                try:
                    return next(self._lines)
                except StopIteration:
                    stdout_drained.set()
                    raise

        class EarlyProc:
            def __init__(self):
                self.stdout = BlockingStream()
                self.stdin = io.StringIO()

            def wait(self):
                # Must reach wait() even while the early refresh is still blocked!
                self.drained_before_release = stdout_drained.is_set()
                release_early_refresh.set()
                return 0

        call_count = 0

        def fake_refresh():
            nonlocal call_count
            call_count += 1
            refresh_threads.append(threading.get_ident())
            if call_count == 1:
                early_refresh_started.set()
                release_early_refresh.wait(timeout=2.0)

        proc = EarlyProc()
        with control._lock:
            control._process = proc
            control._job.update(state="running", kind="scan", completed=0, failed=0, total=0)

        monitor_thread_id = threading.get_ident()
        control._monitor(proc, (), fake_refresh, early_load=True)
        self.assertTrue(proc.drained_before_release)
        self.assertTrue(early_refresh_started.wait(timeout=2.0))
        self.assertGreaterEqual(len(refresh_threads), 2)
        self.assertNotEqual(refresh_threads[0], monitor_thread_id)
        self.assertEqual(control._job["state"], "done")

    def test_api_key_info_and_proxy_detection_caches_reduce_polling_overhead(self):
        # 1. _api_key_info caches across repeated reads, invalidates on update_key / env / HOME change.
        with patch.object(control, "read_stored_key", wraps=key_store.read_stored_key) as spy_read:
            self.assertEqual(control._api_key_info(), ("", "", ""))
            self.assertEqual(control._api_key_info(), ("", "", ""))
            self.assertEqual(spy_read.call_count, 1)

            # Changing GEMINI_API_KEY invalidates via cache key immediately.
            with patch.dict(os.environ, {"GEMINI_API_KEY": "env-key-12345"}):
                self.assertEqual(control._api_key_info(), ("env-key-12345", "environment", ""))
                self.assertEqual(control._api_key_info(), ("env-key-12345", "environment", ""))
            self.assertEqual(spy_read.call_count, 2)

            # Patching HOME invalidates via cache key immediately.
            other_home = self.root / "other_config"
            with patch.object(control, "HOME", other_home):
                self.assertEqual(control._api_key_info(), ("", "", ""))
            self.assertEqual(spy_read.call_count, 3)

        # Verify update_key invalidates cache via /api/control/key and /api/control/status.
        from fastapi import FastAPI

        mini_app = FastAPI()
        mini_app.state.db_path = self.db_path
        mini_app.include_router(control.router)
        with (
            patch.object(control, "read_stored_key", wraps=key_store.read_stored_key) as spy_read,
            patch.object(control, "detect_default_proxy", return_value="") as spy_proxy,
            TestClient(mini_app) as client,
        ):
            self.assertEqual(client.get("/api/control/status").json()["key_source"], "")
            self.assertEqual(client.get("/api/control/status").json()["key_source"], "")
            self.assertEqual(spy_read.call_count, 1)
            self.assertEqual(spy_proxy.call_count, 1)

            # Saving a key invalidates the key cache immediately.
            saved = client.post("/api/control/key", json={"value": "AIzaCachedKey98765"})
            self.assertEqual(saved.status_code, 200)
            st_after_save = client.get("/api/control/status").json()
            self.assertEqual(st_after_save["key_source"], "local")
            self.assertEqual(st_after_save["key_storage"], "private_file")
            self.assertEqual(spy_read.call_count, 2)

            # Deleting the key invalidates the key cache immediately.
            deleted = client.post("/api/control/key", json={"delete": True})
            self.assertEqual(deleted.status_code, 200)
            st_after_del = client.get("/api/control/status").json()
            self.assertEqual(st_after_del["key_source"], "")
            self.assertEqual(spy_read.call_count, 3)

        # 2. _cached_detect_default_proxy respects TTL and refreshes after expiration.
        now = [100.0]
        with (
            patch.object(control.time, "monotonic", side_effect=lambda: now[0]),
            patch.object(control, "detect_default_proxy", side_effect=["http://127.0.0.1:7890", ""]) as spy_proxy,
        ):
            control._proxy_detect_cache = None
            self.assertEqual(control._cached_detect_default_proxy(), "http://127.0.0.1:7890")
            now[0] = 110.0
            self.assertEqual(control._cached_detect_default_proxy(), "http://127.0.0.1:7890")
            self.assertEqual(spy_proxy.call_count, 1)
            now[0] = 131.0
            self.assertEqual(control._cached_detect_default_proxy(), "")
            self.assertEqual(spy_proxy.call_count, 2)


if __name__ == "__main__":
    unittest.main()
