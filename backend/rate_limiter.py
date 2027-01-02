"""Async sliding-window RPM + TPM + RPD rate limiter for Gemini Decisions API."""

from __future__ import annotations

import asyncio
import time
import weakref
from collections import deque
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from task_control import stop_requested


class BatchStopped(RuntimeError):
    """The job should pause without marking the remaining tracks as failed."""


async def run_workers(rows, concurrency: int, process, stopped) -> None:
    """Bound coroutine count as well as the number of active transcodes."""
    queue = iter(enumerate(rows, 1))

    async def worker():
        while not stopped():
            task = next(queue, None)
            if not task:
                return
            await process(*task)

    await asyncio.gather(*(worker() for _ in range(min(concurrency, len(rows)))))


@dataclass
class _TokenReservation:
    timestamp: float
    tokens: int
    _superseded_by: _TokenReservation | None = field(default=None, repr=False, compare=False)

    def latest(self) -> _TokenReservation:
        cur = self
        while cur._superseded_by is not None:
            cur = cur._superseded_by
        return cur


class SlidingWindowRateLimiter:
    """Enforces 60-second RPM and TPM limits plus daily RPD cap."""

    def __init__(
        self,
        rpm_limit: int,
        tpm_limit: int,
        rpd_limit: int,
        initial_daily_used: int = 0,
        default_prompt_tokens: int = 12_000,
        stop_file: Path | None = None,
    ) -> None:
        if rpm_limit <= 0 or tpm_limit <= 0 or rpd_limit < 0:
            raise ValueError("RPM 和 TPM 必须为正数，RPD 不得小于零")
        self.stop_file = stop_file
        self.stop_reason = ""
        self.rpm_limit = rpm_limit
        self.tpm_limit = tpm_limit
        self.rpd_limit = rpd_limit
        self.daily_used = initial_daily_used
        self.prompt_tokens_estimate = default_prompt_tokens

        self._lock = asyncio.Lock()
        self._req_times: deque[float] = deque()
        self._token_entries: deque[_TokenReservation] = deque()
        self._cooldown_until: float = 0.0
        self._active_by_task: weakref.WeakKeyDictionary[asyncio.Task[Any], _TokenReservation] = (
            weakref.WeakKeyDictionary()
        )

    def stopped(self) -> bool:
        if stop_requested(self.stop_file):
            self.stop_reason = "任务已停止，进度已保留"
        return bool(self.stop_reason)

    async def wait(self, seconds: float) -> None:
        deadline = time.monotonic() + seconds
        while not self.stopped():
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return
            await asyncio.sleep(min(remaining, 0.5))
        raise BatchStopped(self.stop_reason)

    def estimate_tokens(self, duration_sec: float | None) -> int:
        """Estimate total input tokens (fixed question prompt + ~32 tokens/sec audio)."""
        dur = duration_sec if duration_sec and duration_sec > 0 else 240.0
        return int(self.prompt_tokens_estimate + dur * 35.0)

    def _prune(self, now: float) -> None:
        cutoff = now - 60.5
        while self._req_times and self._req_times[0] < cutoff:
            self._req_times.popleft()
        while self._token_entries and self._token_entries[0].timestamp < cutoff:
            self._token_entries.popleft()

    def current_reservation(self) -> _TokenReservation | None:
        """Return the latest reservation acquired by the current asyncio task, if any."""
        task = asyncio.current_task()
        return self._active_by_task.get(task) if task is not None else None

    def clear_current_reservation(self, expected: _TokenReservation | None = None) -> None:
        """Clear the task-local active reservation reference when a request finishes."""
        task = asyncio.current_task()
        if task is None:
            return
        if expected is None or self._active_by_task.get(task) is expected:
            self._active_by_task.pop(task, None)

    async def acquire(
        self,
        estimated_tokens: int,
        *,
        supersedes: _TokenReservation | None = None,
    ) -> _TokenReservation:
        """Wait until both RPM and TPM sliding windows allow this request."""
        est = min(estimated_tokens, self.tpm_limit)
        while True:
            if self.stopped():
                raise BatchStopped(self.stop_reason)
            wait_sec = 0.0
            async with self._lock:
                if self.rpd_limit > 0 and self.daily_used >= self.rpd_limit:
                    self.stop_reason = f"已达到本地每日上限（{self.daily_used}/{self.rpd_limit}），进度已保留"
                    raise BatchStopped(self.stop_reason)

                now = time.monotonic()
                if now < self._cooldown_until:
                    wait_sec = self._cooldown_until - now
                else:
                    self._prune(now)
                    cur_rpm = len(self._req_times)
                    cur_tpm = sum(e.tokens for e in self._token_entries)

                    if cur_rpm + 1 <= self.rpm_limit and (cur_tpm + est <= self.tpm_limit or cur_rpm == 0):
                        self._req_times.append(now)
                        entry = _TokenReservation(timestamp=now, tokens=est)
                        self._token_entries.append(entry)
                        self.daily_used += 1
                        if supersedes is not None:
                            tail = supersedes.latest()
                            if tail is not entry:
                                tail._superseded_by = entry
                        task = asyncio.current_task()
                        if task is not None:
                            self._active_by_task[task] = entry
                        return entry

                    # Wait until both request and token windows free sufficient capacity
                    waits: list[float] = []
                    if cur_rpm + 1 > self.rpm_limit and self._req_times:
                        waits.append((self._req_times[0] + 60.6) - now)
                    if cur_tpm + est > self.tpm_limit and self._token_entries:
                        need = (cur_tpm + est) - self.tpm_limit
                        freed = 0
                        for e in self._token_entries:
                            freed += e.tokens
                            if freed >= need:
                                waits.append((e.timestamp + 60.6) - now)
                                break
                    wait_sec = max(0.5, max(waits) if waits else 1.0)

            await self.wait(wait_sec)

    async def reconcile(
        self,
        reservation: _TokenReservation,
        actual_input_tokens: int,
        duration_sec: float | None = None,
    ) -> None:
        """Replace estimated token reservation with actual API-reported token count."""
        async with self._lock:
            target = reservation.latest()
            task = asyncio.current_task()
            if task is not None and self._active_by_task.get(task) in (reservation, target):
                self._active_by_task.pop(task, None)
            if actual_input_tokens > 0:
                target.tokens = actual_input_tokens
                # Learn prompt overhead for tighter future estimates
                if duration_sec and duration_sec > 0:
                    inferred_prompt = max(1000, int(actual_input_tokens - duration_sec * 32.0))
                    self.prompt_tokens_estimate = int(
                        0.7 * self.prompt_tokens_estimate + 0.3 * inferred_prompt
                    )

    async def trigger_cooldown(self, seconds: float) -> None:
        """Pause all workers briefly after a 429 rate-limit response."""
        async with self._lock:
            target = time.monotonic() + seconds
            if target > self._cooldown_until:
                self._cooldown_until = target
