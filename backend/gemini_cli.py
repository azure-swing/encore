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


def build_cli_env(config: PipelineConfig, api_key: str | None = None) -> dict[str, str]:
    """Build clean subprocess environment with optional proxy routing and no GCP/Vertex."""
    env = os.environ.copy()
    for var in GCP_ENV_VARS_TO_STRIP:
        env.pop(var, None)
    for var in ("GOOGLE_API_KEY", "GEMINI_FREE_API_KEY"):
        env.pop(var, None)

    resolved_key = api_key if api_key is not None else resolve_api_key()
    env["GEMINI_API_KEY"] = resolved_key
    proxy = (config.proxy_url or "").strip()
    if proxy:
        env["HTTP_PROXY"] = proxy
        env["HTTPS_PROXY"] = proxy
        env["ALL_PROXY"] = proxy
        env["NO_PROXY"] = "localhost,127.0.0.1"
    else:
        for pvar in ("HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "http_proxy", "https_proxy", "all_proxy"):
            env.pop(pvar, None)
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
        code = re.search(r"\b(401|403|404|408|429|500|502|503|504)\b", message)
        if code:
            return int(code[1]), message
        temporary = re.search(r"unavailable|temporarily|timeout|timed out|eof|connection reset|tls", message, re.I)
        return (503 if temporary else 400), message

    return await request_json(send, secret=secret, operation="打标", retries=max_retries,
                              limiter=rate_limiter, estimate=estimated_tokens)
