"""Offline security regression tests for viewer Host/Origin/CSRF guards and key updates."""

from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT / "backend") not in sys.path:
    sys.path.insert(0, str(ROOT / "backend"))

import db  # noqa: E402
from viewer import control, key_store, server as viewer_server  # noqa: E402


class ServerSecurityTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.home = self.root / "config"
        self.db_path = self.root / "index" / "security_sample.db"
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        db.init_db(self.db_path)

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
        viewer_server.app.state.allowed_host = ""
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

    def test_cross_port_and_mismatched_origin_blocked(self):
        with TestClient(
            viewer_server.app,
            base_url="http://localhost:8765",
            client=("127.0.0.1", 54321),
        ) as client:
            # Cross-port localhost CSRF must be rejected on mutating verbs.
            for method, path, body in (
                ("POST", "/api/export/csv", {"track_ids": []}),
                ("PUT", "/api/user/history", {"enabled": True}),
                ("DELETE", "/api/user/history", None),
            ):
                resp = client.request(
                    method,
                    path,
                    json=body,
                    headers={"Origin": "http://localhost:3000"},
                )
                self.assertEqual(resp.status_code, 403, f"{method} {path} should block cross-port origin")

            # Scheme mismatch, loopback alias mismatch, null origin, and malformed origins are blocked.
            for bad_origin in (
                "https://localhost:8765",
                "http://127.0.0.1:8765",
                "null",
                "http://localhost:8765/path",
                "http://localhost:",
                "",
            ):
                resp = client.post(
                    "/api/export/csv",
                    json={"track_ids": []},
                    headers={"Origin": bad_origin},
                )
                self.assertEqual(resp.status_code, 403, f"expected 403 for Origin={bad_origin!r}")

            # Exact same-origin request succeeds.
            ok = client.post(
                "/api/export/csv",
                json={"track_ids": []},
                headers={"Origin": "http://localhost:8765", "Sec-Fetch-Site": "same-origin"},
            )
            self.assertEqual(ok.status_code, 200)

    def test_default_port_normalization_and_ipv6_origin(self):
        with TestClient(
            viewer_server.app,
            base_url="http://localhost",
            client=("127.0.0.1", 54321),
        ) as client:
            # Default HTTP port 80 matches explicit :80 and omitted port.
            self.assertEqual(
                client.post(
                    "/api/export/csv",
                    json={"track_ids": []},
                    headers={"Origin": "http://localhost"},
                ).status_code,
                200,
            )
            self.assertEqual(
                client.post(
                    "/api/export/csv",
                    json={"track_ids": []},
                    headers={"Origin": "http://localhost:80"},
                ).status_code,
                200,
            )
            # Non-default port against implicit :80 Host is blocked.
            self.assertEqual(
                client.post(
                    "/api/export/csv",
                    json={"track_ids": []},
                    headers={"Origin": "http://localhost:8765"},
                ).status_code,
                403,
            )

        with TestClient(
            viewer_server.app,
            base_url="http://localhost:8765",
            client=("::1", 54321),
        ) as client:
            self.assertEqual(
                client.post(
                    "/api/export/csv",
                    json={"track_ids": []},
                    headers={"Host": "[::1]:8765", "Origin": "http://[::1]:8765"},
                ).status_code,
                200,
            )
            self.assertEqual(
                client.post(
                    "/api/export/csv",
                    json={"track_ids": []},
                    headers={"Host": "[::1]:8765", "Origin": "http://[::1]:3000"},
                ).status_code,
                403,
            )

    def test_sec_fetch_site_enforces_same_origin_or_none(self):
        with TestClient(
            viewer_server.app,
            base_url="http://localhost:8765",
            client=("127.0.0.1", 54321),
        ) as client:
            for blocked in ("same-site", "cross-site", "invalid", ""):
                resp = client.post(
                    "/api/export/csv",
                    json={"track_ids": []},
                    headers={"Sec-Fetch-Site": blocked},
                )
                self.assertEqual(resp.status_code, 403, f"expected 403 for Sec-Fetch-Site={blocked!r}")

            for allowed in ("same-origin", "none"):
                resp = client.post(
                    "/api/export/csv",
                    json={"track_ids": []},
                    headers={"Sec-Fetch-Site": allowed},
                )
                self.assertEqual(resp.status_code, 200, f"expected 200 for Sec-Fetch-Site={allowed!r}")

    def test_wildcard_bind_still_enforces_origin_and_sec_fetch_site(self):
        for bind_host in ("0.0.0.0", "::"):
            viewer_server.app.state.allowed_host = bind_host
            with TestClient(
                viewer_server.app,
                base_url="http://192.168.1.50:8765",
                client=("192.168.1.80", 54321),
            ) as client:
                # Mismatched origin or port must STILL be rejected under wildcard bind.
                for bad_origin in (
                    "https://evil.example",
                    "http://192.168.1.50:3000",
                    "https://192.168.1.50:8765",
                    "null",
                ):
                    resp = client.post(
                        "/api/export/csv",
                        json={"track_ids": []},
                        headers={"Origin": bad_origin},
                    )
                    self.assertEqual(
                        resp.status_code,
                        403,
                        f"bind={bind_host} must block Origin={bad_origin!r}",
                    )

                # Sec-Fetch-Site: same-site / cross-site must STILL be rejected.
                for bad_site in ("same-site", "cross-site"):
                    resp = client.post(
                        "/api/export/csv",
                        json={"track_ids": []},
                        headers={"Sec-Fetch-Site": bad_site},
                    )
                    self.assertEqual(resp.status_code, 403)

                # Exact matching Origin == Host is allowed.
                ok = client.post(
                    "/api/export/csv",
                    json={"track_ids": []},
                    headers={
                        "Origin": "http://192.168.1.50:8765",
                        "Sec-Fetch-Site": "same-origin",
                    },
                )
                self.assertEqual(ok.status_code, 200)

                # Malformed Host header is rejected even under wildcard bind.
                bad_host = client.get("/api/meta", headers={"Host": "192.168.1.50:notaport"})
                self.assertEqual(bad_host.status_code, 403)

    def test_control_key_rejects_non_json_content_type_and_validates_schema(self):
        secret = "AIzaSecretApiKey987654321"
        with TestClient(
            viewer_server.app,
            base_url="http://localhost:8765",
            client=("127.0.0.1", 54321),
        ) as client:
            # Save a key with standard application/json first.
            saved = client.post(
                "/api/control/key",
                content=json.dumps({"value": secret}),
                headers={"Content-Type": "application/json; charset=utf-8"},
            )
            self.assertEqual(saved.status_code, 200)
            self.assertEqual(key_store.read_stored_key(self.home).value, secret)

            # text/plain (CORS-simple request) must be rejected without mutating or deleting the key.
            for ct in ("text/plain", "text/plain; charset=utf-8", "application/x-www-form-urlencoded", ""):
                hdrs = {"Content-Type": ct} if ct else {}
                res_del = client.post(
                    "/api/control/key",
                    content=json.dumps({"delete": True}),
                    headers=hdrs,
                )
                self.assertEqual(res_del.status_code, 415, f"expected 415 for Content-Type={ct!r}")
                res_set = client.post(
                    "/api/control/key",
                    content=json.dumps({"value": "AIzaAttackerKey123456789"}),
                    headers=hdrs,
                )
                self.assertEqual(res_set.status_code, 415, f"expected 415 for Content-Type={ct!r}")
                self.assertNotIn("AIzaAttackerKey123456789", res_set.text)
            self.assertEqual(key_store.read_stored_key(self.home).value, secret)

            # Wrong types / extra fields / non-object JSON return 400 and never echo the submitted secret.
            for bad_payload in (
                {"value": 1234567890},
                {"delete": "true"},
                {"value": "AIzaShouldNotLeak99999", "extra": True},
                ["AIzaShouldNotLeak99999"],
                {},
            ):
                res = client.post("/api/control/key", json=bad_payload)
                self.assertEqual(res.status_code, 400, f"expected 400 for payload={bad_payload!r}")
                self.assertNotIn("AIzaShouldNotLeak99999", res.text)
            self.assertEqual(key_store.read_stored_key(self.home).value, secret)

            # Explicit application/json delete works as expected.
            deleted = client.post("/api/control/key", json={"delete": True})
            self.assertEqual(deleted.status_code, 200)
            self.assertEqual(key_store.read_stored_key(self.home).value, "")

    def test_production_allowlists_exclude_synthetic_test_hosts(self):
        self.assertNotIn("testserver", viewer_server._LOCAL_HOSTS)
        self.assertNotIn("testclient", control._LOOPBACK_CLIENTS)

        # Real-socket-like request (loopback IP client, real server bind) rejects Host: testserver.
        with TestClient(
            viewer_server.app,
            base_url="http://127.0.0.1:8765",
            client=("127.0.0.1", 54321),
        ) as client:
            res = client.get("/api/meta", headers={"Host": "testserver"})
            self.assertEqual(res.status_code, 403)

        # Non-testserver ASGI server rejects client=("testclient", ...) on control routes.
        with TestClient(
            viewer_server.app,
            base_url="http://127.0.0.1:8765",
            client=("testclient", 50000),
        ) as client:
            res = client.post("/api/control/key", json={"delete": True})
            self.assertEqual(res.status_code, 403)

        # Without unittest/pytest loaded, even synthetic testclient+testserver scope is rejected.
        with TestClient(viewer_server.app) as client:
            saved_modules = {name: sys.modules[name] for name in ("unittest", "pytest") if name in sys.modules}
            try:
                for name in saved_modules:
                    sys.modules.pop(name, None)
                host_res = client.get("/api/meta")
                key_res = client.post("/api/control/key", json={"delete": True}, headers={"Host": "localhost"})
            finally:
                sys.modules.update(saved_modules)
            self.assertEqual(host_res.status_code, 403)
            self.assertEqual(key_res.status_code, 403)


if __name__ == "__main__":
    unittest.main()
