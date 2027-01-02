"""Shared Gemini request policy for Decisions and Embedding."""
from __future__ import annotations

import asyncio
import json
import random
import re
from collections.abc import Awaitable, Callable
from typing import Any
from urllib.parse import unquote, urlsplit

import httpx

from rate_limiter import BatchStopped, SlidingWindowRateLimiter, _TokenReservation

API_ROOT = "https://generativelanguage.googleapis.com/v1beta"


def http_client(proxy: str | None, timeout: float) -> httpx.AsyncClient:
    return httpx.AsyncClient(
        proxy=(proxy or "").strip() or None, trust_env=False,
        timeout=httpx.Timeout(timeout, connect=min(12.0, timeout)),
    )


_URL_USERPASS_RE = re.compile(r"(://)([^/\s?#\"'<>@]*):([^/\s?#\"'<>]*)@")
_URL_USER_RE = re.compile(r"(://)([^/\s?#\"'<>@:]+)@")


def proxy_secrets(proxy: str | None) -> tuple[str, ...]:
    """Return raw and percent-decoded password strings embedded in a proxy URL."""
    raw = (proxy or "").strip()
    if not raw:
        return ()
    try:
        pw = urlsplit(raw).password or ""
    except ValueError:
        return ()
    if not pw:
        return ()
    decoded = unquote(pw)
    return tuple(dict.fromkeys(item for item in (pw, decoded) if item))


def mask_secret(text: str, secret: str = "", *extra_secrets: str) -> str:
    if not text:
        return text
    masked = _URL_USERPASS_RE.sub(r"\1***:***@", text)
    masked = _URL_USER_RE.sub(r"\1***@", masked)
    tokens = [item for item in (secret, *extra_secrets) if item]
    for item in sorted(dict.fromkeys(tokens), key=len, reverse=True):
        masked = masked.replace(item, "***")
    return masked


async def request_json(
    send: Callable[[], Awaitable[tuple[int, str]]], *,
    secret: str, operation: str, retries: int,
    limiter: SlidingWindowRateLimiter | None, estimate: int,
    extra_secrets: tuple[str, ...] = (),
    reservation: _TokenReservation | None = None,
) -> dict[str, Any]:
    """Retry only transient failures. A global outage must not mark the whole queue failed."""
    active_reservation = reservation
    if active_reservation is None and isinstance(limiter, SlidingWindowRateLimiter):
        active_reservation = limiter.current_reservation()
    try:
        for attempt in range(retries + 1):
            if limiter and limiter.stopped():
                raise BatchStopped(limiter.stop_reason)
            try:
                status, body = await send()
            except (httpx.TransportError, TimeoutError) as exc:
                # Transport exception strings can include URLs or proxy authentication.
                status, body = 503, type(exc).__name__

            if status == 200:
                try:
                    data = json.loads(body)
                except ValueError as exc:
                    raise ValueError(f"{operation}返回了无法解析的结果") from exc
                if not isinstance(data, dict):
                    raise ValueError(f"{operation}返回结果格式不正确")
                return data

            body = mask_secret(body, secret, *extra_secrets)
            message = body.casefold()
            if status in (401, 403) or any(word in message for word in (
                "api_key_invalid", "api key not valid", "unauthenticated", "permission_denied",
            )):
                raise BatchStopped(f"密钥无效或无权使用{operation}，请检查设置后重试")
            limited = status == 429 or any(word in message for word in ("resource_exhausted", "quota", "rate limit"))
            if limited and re.search(r"daily|per[\s_-]?day|quotaid.*day|retry in\s+\d+\s*h", message):
                raise BatchStopped(f"{operation}每日配额已用完，进度已保留")
            if not limited and status not in (408, 500, 502, 503, 504):
                if status == 404:
                    raise BatchStopped(f"{operation}模型或接口不可用，请检查模型名称与访问权限")
                raise RuntimeError(f"{operation}请求未成功（{status}）{body[:350]}")
            if attempt >= retries:
                reason = "请求频率受限" if limited else "网络或服务暂时不可用"
                raise BatchStopped(f"{operation}{reason}，请稍后继续，进度已保留")

            if limited:
                delay = min(90.0, 12.0 * 2**attempt + random.uniform(1.0, 5.0))
                if limiter:
                    await limiter.trigger_cooldown(delay)
            else:
                delay = min(45.0, 2.5 * 2**attempt + random.uniform(0.5, 2.0))
            if limiter:
                await limiter.wait(delay)
                if active_reservation is not None and isinstance(limiter, SlidingWindowRateLimiter):
                    retry_res = await limiter.acquire(estimate, supersedes=active_reservation)
                elif active_reservation is not None:
                    try:
                        retry_res = await limiter.acquire(estimate, supersedes=active_reservation)
                    except TypeError:
                        retry_res = await limiter.acquire(estimate)
                        if retry_res is not None and hasattr(active_reservation, "_superseded_by"):
                            tail = active_reservation.latest()
                            if tail is not retry_res:
                                tail._superseded_by = retry_res
                else:
                    retry_res = await limiter.acquire(estimate)
                if retry_res is not None:
                    active_reservation = retry_res
            else:
                await asyncio.sleep(delay)
        raise ValueError("重试次数不得小于零")
    finally:
        if isinstance(limiter, SlidingWindowRateLimiter) and active_reservation is not None:
            limiter.clear_current_reservation(active_reservation)


async def post_json(
    client: httpx.AsyncClient, endpoint: str, payload: dict, *,
    secret: str, operation: str, retries: int,
    limiter: SlidingWindowRateLimiter | None, estimate: int,
    extra_secrets: tuple[str, ...] = (),
    reservation: _TokenReservation | None = None,
) -> dict[str, Any]:
    async def send() -> tuple[int, str]:
        response = await client.post(
            f"{API_ROOT}/{endpoint}", headers={"x-goog-api-key": secret}, json=payload,
        )
        return response.status_code, response.text

    return await request_json(send, secret=secret, operation=operation,
                              retries=retries, limiter=limiter, estimate=estimate,
                              extra_secrets=extra_secrets, reservation=reservation)
