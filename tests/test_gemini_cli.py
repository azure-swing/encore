"""Offline unit tests for gemini_cli status-code parsing and proxy env handling."""

from __future__ import annotations

import asyncio
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT / "backend") not in sys.path:
    sys.path.insert(0, str(ROOT / "backend"))

import config  # noqa: E402
import gemini_cli  # noqa: E402
from config import PipelineConfig  # noqa: E402
from rate_limiter import BatchStopped  # noqa: E402


class _FakeProcess:
    def __init__(self, returncode: int, stdout: bytes = b"", stderr: bytes = b""):
        self.returncode = returncode
        self._stdout = stdout
        self._stderr = stderr

    async def communicate(self) -> tuple[bytes, bytes]:
        return self._stdout, self._stderr

    def kill(self) -> None:
        self.returncode = -9

    async def wait(self) -> int:
        return self.returncode


class HttpStatusExtractionTests(unittest.TestCase):
    def test_matches_real_http_error_messages(self):
        cases = [
            ("HTTP 429", 429),
            ("HTTP 429 Too Many Requests", 429),
            ("HTTP/2 401", 401),
            ("HTTP/1.1 502 Bad Gateway", 502),
            ("HTTP status code: 503", 503),
            ("HTTP error 403", 403),
            ("status 401", 401),
            ("status: 408", 408),
            ("status=500", 500),
            ("status code: 503", 503),
            ("status_code=504", 504),
            ("statusCode: 429", 429),
            ("error 403", 403),
            ("API error 403", 403),
            ("error code: 404", 404),
            ("googleapi: Error 429: Resource has been exhausted", 429),
            ('{"error": {"code": 404, "message": "Not Found"}}', 404),
            ('{"code": "401", "status": "UNAUTHENTICATED"}', 401),
            ('{"status": 503}', 503),
            ('{"statusCode": 502}', 502),
            ('{"http_status": 504}', 504),
            ("429 Too Many Requests", 429),
            ("503 Service Unavailable", 503),
            ("404 Not Found", 404),
        ]
        for msg, expected in cases:
            with self.subTest(msg=msg):
                self.assertEqual(gemini_cli._extract_http_status(msg), expected)

    def test_ignores_benign_stderr_numbers(self):
        benign_messages = [
            "read 404 bytes from audio buffer",
            "request took 500 ms before failing",
            "parse error at line 401 in payload",
            "proxy failed on port 503",
            "buffer size 408 exceeded",
            "track 429 failed validation",
            "exit code 404",
            "error: read 404 bytes",
            "error: 500 ms elapsed",
            "Error:\n500 tracks scanned before failure",
            "HTTP 4040 unexpected token",
            "duration 403 seconds",
        ]
        for msg in benign_messages:
            with self.subTest(msg=msg):
                self.assertIsNone(gemini_cli._extract_http_status(msg))


class CallGeminiDecideStatusTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.mp3_path = self.root / "sample.mp3"
        self.mp3_path.write_bytes(b"ID3dummy")
        self.questions_path = self.root / "questions.json"
        self.questions_path.write_text('{"questions": []}', encoding="utf-8")
        self.cfg = PipelineConfig(proxy_url="")

    def _run_decide(self, processes: list[_FakeProcess], max_retries: int = 2):
        queue = list(processes)

        async def fake_exec(*args, **kwargs):
            return queue.pop(0)

        async def fast_sleep(_delay: float):
            return None

        with (
            patch.object(gemini_cli, "resolve_api_key", return_value="test-secret-key"),
            patch.object(gemini_cli, "resolve_gemini_api_exe", return_value="/usr/bin/gemini-api"),
            patch.object(gemini_cli.asyncio, "create_subprocess_exec", side_effect=fake_exec),
            patch("gemini_api.asyncio.sleep", side_effect=fast_sleep),
        ):
            return asyncio.run(
                gemini_cli.call_gemini_decide(
                    self.mp3_path,
                    self.questions_path,
                    self.cfg,
                    max_retries=max_retries,
                )
            )

    def test_benign_404_and_401_stderr_do_not_trigger_batch_stopped(self):
        for msg in (b"read 404 bytes from stdin", b"failed at line 401", b"took 500 ms"):
            with self.subTest(msg=msg):
                with self.assertRaises(RuntimeError) as ctx:
                    self._run_decide([_FakeProcess(1, stderr=msg)], max_retries=0)
                self.assertNotIsInstance(ctx.exception, BatchStopped)

    def test_benign_404_with_timeout_retries_instead_of_aborting_batch(self):
        result = self._run_decide(
            [
                _FakeProcess(1, stderr=b"read 404 bytes before connection timeout"),
                _FakeProcess(0, stdout=b'{"answers": [{"id": "q1"}]}'),
            ],
            max_retries=1,
        )
        self.assertEqual(result, {"answers": [{"id": "q1"}]})

    def test_real_http_401_403_404_raise_batch_stopped(self):
        for stderr in (
            b"HTTP/2 401 Unauthorized",
            b"API error 403",
            b'{"error": {"code": 404, "message": "Model not found"}}',
        ):
            with self.subTest(stderr=stderr):
                with self.assertRaises(BatchStopped):
                    self._run_decide([_FakeProcess(1, stderr=stderr)], max_retries=1)

    def test_real_http_429_and_503_retry_and_succeed(self):
        for stderr in (b"HTTP 429 Too Many Requests", b"status code: 503"):
            with self.subTest(stderr=stderr):
                result = self._run_decide(
                    [
                        _FakeProcess(1, stderr=stderr),
                        _FakeProcess(0, stdout=b'{"ok": true}'),
                    ],
                    max_retries=1,
                )
                self.assertEqual(result, {"ok": True})

    def test_exit_codes_2_and_3_still_raise_batch_stopped(self):
        for rc in (2, 3):
            with self.subTest(rc=rc):
                with self.assertRaises(BatchStopped):
                    self._run_decide([_FakeProcess(rc, stderr=b"cli error")], max_retries=1)


class BuildCliEnvProxyTests(unittest.TestCase):
    def test_proxy_set_updates_both_uppercase_and_lowercase_and_clears_stale_variants(self):
        base_env = {
            "PATH": "/usr/bin",
            "HTTP_PROXY": "http://stale-upper:1111",
            "HTTPS_PROXY": "http://stale-upper:1111",
            "ALL_PROXY": "socks5://stale-upper:1111",
            "NO_PROXY": "stale.local",
            "http_proxy": "http://stale-lower:2222",
            "https_proxy": "http://stale-lower:2222",
            "all_proxy": "socks5://stale-lower:2222",
            "no_proxy": "stale-lower.local",
            "Http_Proxy": "http://stale-mixed:3333",
            "GOOGLE_API_KEY": "leaked-google-key",
            "GEMINI_FREE_API_KEY": "leaked-free-key",
        }
        cfg = PipelineConfig(proxy_url="  http://127.0.0.1:7890  ")
        with patch.object(gemini_cli.os, "environ", base_env):
            env = gemini_cli.build_cli_env(cfg, "my-key-123")

        self.assertEqual(env["GEMINI_API_KEY"], "my-key-123")
        self.assertEqual(env["PATH"], "/usr/bin")
        self.assertNotIn("GOOGLE_API_KEY", env)
        self.assertNotIn("GEMINI_FREE_API_KEY", env)
        self.assertNotIn("Http_Proxy", env)

        for key in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
            self.assertEqual(env.get(key), "http://127.0.0.1:7890", f"expected {key} to match configured proxy")
        self.assertEqual(env.get("NO_PROXY"), "localhost,127.0.0.1")
        self.assertEqual(env.get("no_proxy"), "localhost,127.0.0.1")

    def test_empty_proxy_clears_both_uppercase_and_lowercase_proxy_vars(self):
        base_env = {
            "PATH": "/usr/bin",
            "HTTP_PROXY": "http://upper:1111",
            "HTTPS_PROXY": "http://upper:1111",
            "ALL_PROXY": "socks5://upper:1111",
            "NO_PROXY": "example.com",
            "http_proxy": "http://lower:2222",
            "https_proxy": "http://lower:2222",
            "all_proxy": "socks5://lower:2222",
            "no_proxy": "example.com",
            "Https_Proxy": "http://mixed:3333",
        }
        for proxy_val in ("", "   "):
            with self.subTest(proxy_val=repr(proxy_val)):
                cfg = PipelineConfig(proxy_url=proxy_val)
                with patch.object(gemini_cli.os, "environ", dict(base_env)):
                    env = gemini_cli.build_cli_env(cfg, "my-key-123")

                self.assertEqual(env["GEMINI_API_KEY"], "my-key-123")
                self.assertEqual(env["PATH"], "/usr/bin")
                for key in (
                    "HTTP_PROXY",
                    "HTTPS_PROXY",
                    "ALL_PROXY",
                    "NO_PROXY",
                    "http_proxy",
                    "https_proxy",
                    "all_proxy",
                    "no_proxy",
                    "Https_Proxy",
                ):
                    self.assertNotIn(key, env, f"expected {key} to be cleared for direct connection")


class DetectDefaultProxyTests(unittest.TestCase):
    def test_recognizes_lowercase_proxy_vars_in_case_sensitive_env(self):
        for var, url in (
            ("https_proxy", "http://127.0.0.1:8443"),
            ("http_proxy", "http://127.0.0.1:8080"),
            ("all_proxy", "socks5://127.0.0.1:1080"),
        ):
            with self.subTest(var=var):
                with (
                    patch.object(config.os, "environ", {var: f"  {url}  "}),
                    patch.object(config.socket, "create_connection", side_effect=OSError("no local proxy")),
                ):
                    self.assertEqual(config.detect_default_proxy(), url)

    def test_prefers_encore_proxy_over_uppercase_and_lowercase_vars(self):
        fake_env = {
            "ENCORE_PROXY": "http://encore.local:9000",
            "HTTPS_PROXY": "http://upper-https:8443",
            "https_proxy": "http://lower-https:8443",
            "HTTP_PROXY": "http://upper-http:8080",
            "http_proxy": "http://lower-http:8080",
            "ALL_PROXY": "socks5://upper-all:1080",
            "all_proxy": "socks5://lower-all:1080",
        }
        with (
            patch.object(config.os, "environ", fake_env),
            patch.object(config.socket, "create_connection", side_effect=OSError("no local proxy")),
        ):
            self.assertEqual(config.detect_default_proxy(), "http://encore.local:9000")

    def test_protocol_precedence_and_whitespace_fallback(self):
        # Lowercase https_proxy should beat uppercase HTTP_PROXY, and blank ENCORE_PROXY is ignored.
        fake_env = {
            "ENCORE_PROXY": "   ",
            "https_proxy": "http://lower-https:8443",
            "HTTP_PROXY": "http://upper-http:8080",
            "all_proxy": "socks5://lower-all:1080",
        }
        with (
            patch.object(config.os, "environ", fake_env),
            patch.object(config.socket, "create_connection", side_effect=OSError("no local proxy")),
        ):
            self.assertEqual(config.detect_default_proxy(), "http://lower-https:8443")

        # Lowercase http_proxy should beat uppercase ALL_PROXY.
        fake_env_http = {
            "http_proxy": "http://lower-http:8080",
            "ALL_PROXY": "socks5://upper-all:1080",
        }
        with (
            patch.object(config.os, "environ", fake_env_http),
            patch.object(config.socket, "create_connection", side_effect=OSError("no local proxy")),
        ):
            self.assertEqual(config.detect_default_proxy(), "http://lower-http:8080")

    def test_windows_style_os_environ_and_local_fallback(self):
        with (
            patch.dict(config.os.environ, {"https_proxy": "http://win-proxy:8080"}, clear=True),
            patch.object(config.socket, "create_connection", side_effect=OSError("no local proxy")),
        ):
            self.assertEqual(config.detect_default_proxy(), "http://win-proxy:8080")

        with (
            patch.object(config.os, "environ", {}),
            patch.object(config.socket, "create_connection", side_effect=OSError("no local proxy")),
        ):
            self.assertEqual(config.detect_default_proxy(), "")

        class _DummyConn:
            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

        with (
            patch.object(config.os, "environ", {}),
            patch.object(config.socket, "create_connection", return_value=_DummyConn()),
        ):
            self.assertEqual(config.detect_default_proxy(), "http://127.0.0.1:7890")


if __name__ == "__main__":
    unittest.main()
