"""Decisions transport. Use the existing CLI when present and direct REST otherwise."""

from __future__ import annotations

import asyncio
import base64
import json
import os
import re
from pathlib import Path
from typing import Any

from gemini_api import http_client, post_json, request_json
from rate_limiter import BatchStopped, SlidingWindowRateLimiter
from config import PipelineConfig, resolve_api_key, resolve_gemini_api_exe

GCP_ENV_VARS_TO_STRIP = (
    "GOOGLE_APPLICATION_CREDENTIALS",
    "GOOGLE_CLOUD_PROJECT",
    "GOOGLE_CLOUD_LOCATION",
    "GOOGLE_GENAI_USE_VERTEXAI",
    "CLOUDSDK_CORE_PROJECT",
    "GCLOUD_PROJECT",
    "GEMINI_USER_PROJECT",
    "GOOGLE_API_USE_CLIENT_CERTIFICATE",
)


_PROXY_ENV_KEYS_LOWER = frozenset({"http_proxy", "https_proxy", "all_proxy", "no_proxy"})

_HTTP_STATUS_CODES = r"401|403|404|408|429|500|502|503|504"
_HTTP_STATUS_UNIT_GUARD = r"(?!\s*(?:bytes?|ms|sec(?:onds?)?|kb|mb|gb|hz|khz|kbps)\b)"
_HTTP_STATUS_RE = re.compile(
    rf"""
    (?:
        \bhttp(?:/\d+(?:\.\d+)?)?(?:[ \t]+(?:status(?:[ \t]+code)?|error(?:[ \t]+code)?|code))?[:= \t]+
      | \b(?:status|error)(?:[ \t_-]*code)?[:= \t]+
      | ["'](?:code|status|status_code|statusCode|http_status|httpStatus)["']\s*:\s*["']?
    )
    (?P<code>{_HTTP_STATUS_CODES})\b{_HTTP_STATUS_UNIT_GUARD}
    """,
    re.IGNORECASE | re.VERBOSE,
)
_HTTP_REASON_RE = re.compile(
    r"\b(401(?=\s+unauthorized\b)"
    r"|403(?=\s+forbidden\b)"
    r"|404(?=\s+not\s+found\b)"
    r"|408(?=\s+request\s+timeout\b)"
    r"|429(?=\s+too\s+many\s+requests\b)"
    r"|500(?=\s+internal\s+server\s+error\b)"
    r"|502(?=\s+bad\s+gateway\b)"
    r"|503(?=\s+service\s+unavailable\b)"
    r"|504(?=\s+gateway\s+timeout\b))",
    re.IGNORECASE,
)


def _extract_http_status(message: str) -> int | None:
    """Extract an HTTP status code only when anchored to an HTTP/status/error context."""
    match = _HTTP_STATUS_RE.search(message)
    if match:
        return int(match.group("code"))
    reason = _HTTP_REASON_RE.search(message)
    if reason:
        return int(reason.group(1))
    return None


def build_cli_env(config: PipelineConfig, api_key: str | None = None) -> dict[str, str]:
    """Build clean subprocess environment with optional proxy routing and no GCP/Vertex."""
    env = os.environ.copy()
    for var in GCP_ENV_VARS_TO_STRIP:
        env.pop(var, None)
    for var in ("GOOGLE_API_KEY", "GEMINI_FREE_API_KEY"):
        env.pop(var, None)

    resolved_key = api_key if api_key is not None else resolve_api_key()
    env["GEMINI_API_KEY"] = resolved_key

    # Always strip pre-existing proxy vars of any casing so stale lowercase vars cannot override.
    for key in [k for k in env if k.lower() in _PROXY_ENV_KEYS_LOWER]:
        env.pop(key, None)

    proxy = (config.proxy_url or "").strip()
    if proxy:
        for pvar in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
            env[pvar] = proxy
        env["NO_PROXY"] = "localhost,127.0.0.1"
        env["no_proxy"] = "localhost,127.0.0.1"
    return env


def _decision_payload(mp3_path: Path, questions_file: Path, model: str) -> dict:
    questions = json.loads(questions_file.read_text(encoding="utf-8"))["questions"]
    encoded = base64.b64encode(mp3_path.read_bytes()).decode("ascii")
    return {"model": model, "questions": questions,
            "input": [{"type": "audio", "mime_type": "audio/mp3", "data": encoded}]}


async def call_gemini_decide(
    mp3_path: Path,
    compiled_questions_path: Path,
    config: PipelineConfig,
    rate_limiter: SlidingWindowRateLimiter | None = None,
    max_retries: int = 5,
    estimated_tokens: int = 0,
) -> dict[str, Any]:
    """Choose once before sending. Do not repeat a submitted CLI request over REST."""
    secret = resolve_api_key()
    try:
        exe = resolve_gemini_api_exe()
    except FileNotFoundError:
        payload = await asyncio.to_thread(_decision_payload, mp3_path, compiled_questions_path, config.model)
        async with http_client(config.proxy_url, 180.0) as client:
            return await post_json(client, "decisions", payload, secret=secret, operation="打标",
                                   retries=max_retries, limiter=rate_limiter, estimate=estimated_tokens)

    env = build_cli_env(config, secret)

    async def send() -> tuple[int, str]:
        proc = await asyncio.create_subprocess_exec(
            exe, "decide", "-i", str(mp3_path), "--body", f"@{compiled_questions_path}",
            "-m", config.model, "-o", "json", "--no-interactive", "--timeout", "180s",
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE, env=env,
        )
        try:
            out, err = await asyncio.wait_for(proc.communicate(), timeout=210)
        except (TimeoutError, asyncio.CancelledError):
            if proc.returncode is None:
                proc.kill()
            await proc.wait()
            raise
        if proc.returncode == 0:
            return 200, out.decode("utf-8", errors="replace")
        message = (err or out).decode("utf-8", errors="replace").strip()
        if proc.returncode == 3:
            return 401, message
        if proc.returncode == 2:
            raise BatchStopped("当前 gemini-api 不支持打标命令，请升级 CLI 或从 PATH 中移除后重试")
        status_code = _extract_http_status(message)
        if status_code is not None:
            return status_code, message
        temporary = re.search(r"unavailable|temporarily|timeout|timed out|eof|connection reset|tls", message, re.I)
        return (503 if temporary else 400), message

    return await request_json(send, secret=secret, operation="打标", retries=max_retries,
                              limiter=rate_limiter, estimate=estimated_tokens)
