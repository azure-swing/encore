"""Reusable Gemini Embedding 2 audio/text embedding backend and CLI.

Stores L2-normalized float32 vectors in a dedicated ``track_embeddings`` table
inside ``music_tags.db`` without touching ``tracks.status`` or ``decision_*``.

Transport is shared with Gemini Decisions. Only Embedding requires a persistent HTTP client.
"""

from __future__ import annotations

import argparse
import asyncio
import base64
import math
import os
import sqlite3
import subprocess
import sys
import tempfile
import time
from contextlib import closing
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

import httpx
import numpy as np

from config import (
    DEFAULT_DB_PATH,
    DEFAULT_PROXY_URL,
    FFMPEG_AUDIO_BITRATE,
    FFMPEG_AUDIO_CHANNELS,
    FFMPEG_AUDIO_SAMPLE_RATE,
    MAX_INLINE_BYTES,
    MIN_DURATION_SEC,
    resolve_api_key,
    resolve_ffmpeg_exe,
)
from audio_decrypt import DecryptorNotFoundError, prepare_audio_input
from catalog import eligible_sql, load_vectors, snapshot, tables_in, tracks_in_directory
from db import EMBEDDING_SCHEMA_SQL, DatabaseLockedError, acquire_db_lock, get_connection, utc_now_iso
from gemini_api import http_client as make_http_client, mask_secret, post_json, proxy_secrets
from rate_limiter import BatchStopped, SlidingWindowRateLimiter, _TokenReservation, run_workers
from task_control import watch_controller

DEFAULT_EMBED_MODEL = "gemini-embedding-2"
DEFAULT_EMBED_DIMENSIONS = 3072
DEFAULT_SEGMENT_MODE = "center"  # "center" (1 req/song) | "mean_pool" (full song chunks)
DEFAULT_MAX_SEGMENT_SEC = 180.0  # Gemini Embedding 2 audio limit per request

# At 25 tokens/sec, a 180s clip uses ~4,500 tokens, so TPM (~6 req/min) is the
# real throughput bottleneck.
DEFAULT_EMBED_RPM = 90
DEFAULT_EMBED_TPM = 27_000
DEFAULT_EMBED_RPD = 950
DEFAULT_EMBED_CONCURRENCY = 1

TOKENS_PER_AUDIO_SEC = 25.0


@dataclass(frozen=True)
class EmbeddingConfig:
    db_path: Path = DEFAULT_DB_PATH
    model: str = DEFAULT_EMBED_MODEL
    dimensions: int = DEFAULT_EMBED_DIMENSIONS
    segment_mode: str = DEFAULT_SEGMENT_MODE
    max_segment_sec: float = DEFAULT_MAX_SEGMENT_SEC
    proxy_url: str | None = DEFAULT_PROXY_URL
    api_key: str | None = None
    rpm_limit: int = DEFAULT_EMBED_RPM
    tpm_limit: int = DEFAULT_EMBED_TPM
    rpd_limit: int = DEFAULT_EMBED_RPD
    max_concurrency: int = DEFAULT_EMBED_CONCURRENCY
    bitrate: str = FFMPEG_AUDIO_BITRATE
    sample_rate: int = FFMPEG_AUDIO_SAMPLE_RATE
    channels: int = FFMPEG_AUDIO_CHANNELS
    timeout_sec: float = 120.0
    max_retries: int = 5
    music_dir: Path | None = None


@dataclass(frozen=True)
class AudioSegmentSpec:
    mode: str  # "full" | "center" | "mean_pool"
    segments: list[tuple[float, float]]  # list of (start_sec, duration_sec)


@dataclass(frozen=True)
class EmbeddingResult:
    track_id: int
    model: str
    vector: np.ndarray  # float32, L2-normalized
    raw_norm: float
    l2_norm: float
    segment_mode: str
    segment_start_sec: float
    segment_duration_sec: float
    chunk_count: int
    prompt_tokens: int
    audio_bytes_sent: int


def _normalize_model_name(model: str) -> str:
    return model.removeprefix("models/").strip()


def _resolve_key(config: EmbeddingConfig) -> str:
    if config.api_key and config.api_key.strip():
        return config.api_key.strip()
    return resolve_api_key()


def _cli_secrets(config: EmbeddingConfig) -> tuple[str, ...]:
    env_keys = tuple(os.environ.get(k, "").strip() for k in ("GEMINI_API_KEY", "GOOGLE_API_KEY", "GEMINI_FREE_API_KEY"))
    explicit = (config.api_key.strip(),) if config.api_key and config.api_key.strip() else ()
    return tuple(item for item in (*explicit, *env_keys, *proxy_secrets(config.proxy_url)) if item)


def l2_normalize(vec: np.ndarray) -> tuple[np.ndarray, float, float]:
    """Return (normalized_float32_vec, raw_norm, final_norm)."""
    arr = np.asarray(vec, dtype=np.float32)
    raw_norm = float(np.linalg.norm(arr))
    if not math.isfinite(raw_norm) or raw_norm <= 0.0:
        raise ValueError(f"Invalid embedding vector norm: {raw_norm}")
    normed = (arr / raw_norm).astype(np.float32, copy=False)
    return normed, raw_norm, float(np.linalg.norm(normed))


def truncate_and_normalize(vec: np.ndarray, target_dim: int) -> np.ndarray:
    """Truncate a Matryoshka embedding to ``target_dim`` and L2-normalize it."""
    if target_dim <= 0 or target_dim > vec.shape[-1]:
        raise ValueError(f"target_dim must be in 1..{vec.shape[-1]}, got {target_dim}")
    sliced = vec[..., :target_dim].astype(np.float32, copy=False)
    if sliced.ndim == 1:
        norm = float(np.linalg.norm(sliced))
        return sliced if norm == 0.0 else (sliced / norm).astype(np.float32, copy=False)
    norms = np.linalg.norm(sliced, axis=1, keepdims=True)
    norms = np.where(norms == 0.0, 1.0, norms)
    return (sliced / norms).astype(np.float32, copy=False)


def plan_audio_segments(
    duration_sec: float | None,
    segment_mode: str = DEFAULT_SEGMENT_MODE,
    max_segment_sec: float = DEFAULT_MAX_SEGMENT_SEC,
) -> AudioSegmentSpec:
    """Compute which audio segment(s) to send under the per-request duration limit."""
    if max_segment_sec <= 0:
        raise ValueError("max_segment_sec must be positive")
    if segment_mode not in ("center", "mean_pool"):
        raise ValueError(f"Unsupported segment_mode: {segment_mode!r}")

    if duration_sec is None or duration_sec <= 0:
        return AudioSegmentSpec(mode="center", segments=[(0.0, max_segment_sec)])

    if duration_sec <= max_segment_sec:
        return AudioSegmentSpec(mode="full", segments=[(0.0, float(duration_sec))])

    if segment_mode == "center":
        start = max(0.0, (float(duration_sec) - max_segment_sec) / 2.0)
        return AudioSegmentSpec(mode="center", segments=[(start, float(max_segment_sec))])

    # mean_pool: cover the whole song with contiguous chunks <= max_segment_sec
    n_chunks = int(math.ceil(float(duration_sec) / max_segment_sec))
    chunk_dur = float(duration_sec) / n_chunks
    segments = [(i * chunk_dur, chunk_dur) for i in range(n_chunks)]
    return AudioSegmentSpec(mode="mean_pool", segments=segments)


def _estimate_audio_tokens(duration_sec: float) -> int:
    # Gemini Embedding 2 bills audio at 25 tokens/sec; keep a tiny safety buffer.
    return max(32, int(math.ceil(duration_sec * TOKENS_PER_AUDIO_SEC * 1.04)) + 16)


def init_embedding_table(db_path: Path) -> None:
    """Create the ``track_embeddings`` table and index if they do not exist."""
    with closing(get_connection(db_path)) as conn, conn:
        conn.executescript(EMBEDDING_SCHEMA_SQL)


def count_embedding_requests_last_24h(db_path: Path, model: str = DEFAULT_EMBED_MODEL) -> int:
    """Count completed API chunk requests in the last 24 hours for RPD safety."""
    model = _normalize_model_name(model)
    with snapshot(db_path) as conn:
        if "track_embeddings" not in tables_in(conn):
            return 0
        row = conn.execute(
            """
            SELECT COALESCE(SUM(chunk_count), 0) AS reqs
            FROM track_embeddings
            WHERE model = ?
              AND status = 'done'
              AND datetime(updated_at) >= datetime('now', '-24 hours')
            """,
            (model,),
        ).fetchone()
        return int(row["reqs"]) if row else 0


def get_pending_embedding_tracks(
    db_path: Path,
    model: str = DEFAULT_EMBED_MODEL,
    include_errors: bool = False,
    limit: int | None = None,
    music_dir: Path | None = None,
) -> list[sqlite3.Row]:
    """Fetch eligible non-duplicate tracks >= 60s that still lack an embedding."""
    model = _normalize_model_name(model)
    skip_statuses = "('done')" if include_errors else "('done', 'error')"
    with snapshot(db_path) as conn:
        tables = tables_in(conn)
        if "tracks" not in tables:
            return []
        t_cols = {r[1] for r in conn.execute("PRAGMA table_info(tracks)")}
        has_vectors = "track_embeddings" in tables
        join = "LEFT JOIN track_embeddings e ON e.track_id = t.id AND e.model = ?" if has_vectors else ""
        missing = f"AND (e.track_id IS NULL OR e.status NOT IN {skip_statuses} OR (e.status='done' AND (e.dimensions <= 0 OR length(e.vector_blob) <> e.dimensions * 4)))" if has_vectors else ""
        sql = f"""
            SELECT t.*
            FROM tracks t {join}
            WHERE {eligible_sql(t_cols, "t.")} {missing}
            ORDER BY
              CASE WHEN t.status = 'done' THEN 0 ELSE 1 END,
              t.id ASC
        """
        params: list[Any] = [model] if has_vectors else []
        if limit is not None and music_dir is None:
            sql += " LIMIT ?"
            params.append(limit)
        rows = conn.execute(sql, params).fetchall()
    return tracks_in_directory(rows, music_dir, limit)


def save_embedding(db_path: Path, result: EmbeddingResult) -> None:
    """Upsert a successful embedding result into ``track_embeddings``."""
    now = utc_now_iso()
    blob = np.asarray(result.vector, dtype="<f4").tobytes()
    dims = int(result.vector.shape[0])
    with closing(get_connection(db_path)) as conn, conn:
        conn.execute(
            """
            INSERT INTO track_embeddings (
                track_id, model, dimensions, segment_mode,
                segment_start_sec, segment_duration_sec, chunk_count,
                vector_blob, l2_norm, raw_norm,
                prompt_tokens, audio_bytes_sent,
                status, error_message, created_at, updated_at
            )
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'done', NULL, ?, ?)
            ON CONFLICT(track_id, model) DO UPDATE SET
                dimensions = excluded.dimensions,
                segment_mode = excluded.segment_mode,
                segment_start_sec = excluded.segment_start_sec,
                segment_duration_sec = excluded.segment_duration_sec,
                chunk_count = excluded.chunk_count,
                vector_blob = excluded.vector_blob,
                l2_norm = excluded.l2_norm,
                raw_norm = excluded.raw_norm,
                prompt_tokens = excluded.prompt_tokens,
                audio_bytes_sent = excluded.audio_bytes_sent,
                status = 'done',
                error_message = NULL,
                updated_at = excluded.updated_at
            """,
            (
                result.track_id,
                _normalize_model_name(result.model),
                dims,
                result.segment_mode,
                result.segment_start_sec,
                result.segment_duration_sec,
                result.chunk_count,
                blob,
                result.l2_norm,
                result.raw_norm,
                result.prompt_tokens,
                result.audio_bytes_sent,
                now,
                now,
            ),
        )


def mark_embedding_error(
    db_path: Path,
    track_id: int,
    model: str,
    error_message: str,
) -> None:
    """Record a failed embedding attempt without overwriting an existing valid vector."""
    now = utc_now_iso()
    model = _normalize_model_name(model)
    with closing(get_connection(db_path)) as conn, conn:
        conn.execute(
            """
            INSERT INTO track_embeddings (
                track_id, model, dimensions, segment_mode,
                segment_start_sec, segment_duration_sec, chunk_count,
                vector_blob, l2_norm, raw_norm,
                prompt_tokens, audio_bytes_sent,
                status, error_message, created_at, updated_at
            )
            VALUES (?, ?, 0, 'none', 0.0, 0.0, 0, X'', 0.0, 0.0, 0, 0, 'error', ?, ?, ?)
            ON CONFLICT(track_id, model) DO UPDATE SET
                status = CASE WHEN track_embeddings.status = 'done' THEN 'done' ELSE 'error' END,
                error_message = CASE
                    WHEN track_embeddings.status = 'done' THEN track_embeddings.error_message
                    ELSE excluded.error_message
                END,
                updated_at = CASE
                    WHEN track_embeddings.status = 'done' THEN track_embeddings.updated_at
                    ELSE excluded.updated_at
                END
            """,
            (track_id, model, mask_secret(error_message)[:1000], now, now),
        )


def get_embedding_status(db_path: Path, model: str = DEFAULT_EMBED_MODEL) -> dict[str, Any]:
    """Return coverage, token, dimension, and 24h request stats for ``model``."""
    model = _normalize_model_name(model)
    with snapshot(db_path) as conn:
        tables = tables_in(conn)
        cols = {r[1] for r in conn.execute("PRAGMA table_info(tracks)")} if "tracks" in tables else set()
        total_eligible = 0
        if cols:
            total_eligible = conn.execute(
                f"SELECT COUNT(*) FROM tracks WHERE {eligible_sql(cols)}"
            ).fetchone()[0]
        rows = []
        if total_eligible and "track_embeddings" in tables:
            rows = conn.execute(
                f"""SELECT e.status, COUNT(*) AS cnt, SUM(e.prompt_tokens) AS tokens,
                           SUM(e.chunk_count) AS chunks, SUM(e.audio_bytes_sent) AS bytes_sent,
                           MAX(e.dimensions) AS dims
                    FROM track_embeddings e JOIN tracks t ON e.track_id=t.id
                    WHERE e.model=? AND {eligible_sql(cols, "t.")}
                    GROUP BY e.status""", (model,),
            )
        by_status = {r["status"]: dict(r) for r in rows}
        done_info = by_status.get("done", {})
        err_info = by_status.get("error", {})
        done_count = int(done_info.get("cnt") or 0)
        error_count = int(err_info.get("cnt") or 0)
        reqs_24h = count_embedding_requests_last_24h(db_path, model=model)
        return {
            "model": model,
            "total_eligible": total_eligible,
            "done": done_count,
            "error": error_count,
            "remaining": max(0, total_eligible - done_count - error_count),
            "dimensions": int(done_info.get("dims") or 0),
            "total_prompt_tokens": int(done_info.get("tokens") or 0),
            "total_chunks": int(done_info.get("chunks") or 0),
            "total_audio_mb": round(float(done_info.get("bytes_sent") or 0) / (1024 * 1024), 2),
            "requests_last_24h": reqs_24h,
        }


class ShortTrackSkippedError(RuntimeError):
    """Raised when a track's verified duration is shorter than MIN_DURATION_SEC."""

    def __init__(self, message: str, duration_sec: float | None = None) -> None:
        super().__init__(message)
        self.duration_sec = duration_sec


def _probe_audio_duration_sec(
    source_path: Path,
    prepared_input: tuple[Path | None, bytes | None] | None = None,
) -> float:
    """Decode audio with FFmpeg to measure actual playable duration in seconds."""
    ffmpeg_exe = resolve_ffmpeg_exe()
    in_path, raw_bytes = prepared_input if prepared_input is not None else prepare_audio_input(source_path)
    cmd = [ffmpeg_exe, "-v", "error"]
    if in_path is not None:
        cmd.extend(["-i", str(in_path)])
    else:
        cmd.extend(["-i", "pipe:0"])
    cmd.extend(["-vn", "-ac", "1", "-ar", "8000", "-f", "s16le", "-"])
    proc = subprocess.run(
        cmd,
        input=raw_bytes,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        check=False,
        timeout=120,
    )
    if proc.returncode != 0:
        err = proc.stderr.decode("utf-8", errors="replace").strip()
        raise RuntimeError(f"ffmpeg duration probe failed (code {proc.returncode}): {err or 'unknown error'}")
    duration_sec = len(proc.stdout) / 16000.0
    if duration_sec <= 0.0:
        raise ValueError("No decoded audio")
    return duration_sec


def _extract_mp3_segment_bytes(
    source_path: Path,
    start_sec: float,
    duration_sec: float,
    config: EmbeddingConfig,
    prepared_input: tuple[Path | None, bytes | None] | None = None,
    allow_empty: bool = False,
) -> bytes:
    """Decrypt (if proprietary format with plugin) in memory and transcode one audio segment to MP3 bytes."""
    ffmpeg_exe = resolve_ffmpeg_exe()
    in_path, raw_bytes = prepared_input if prepared_input is not None else prepare_audio_input(source_path)

    def _run(bitrate: str, sample_rate: int, channels: int) -> bytes:
        with tempfile.TemporaryDirectory(prefix="mir_emb_") as tmp_dir:
            out_mp3 = Path(tmp_dir) / "seg.mp3"
            cmd = [ffmpeg_exe, "-y", "-hide_banner", "-loglevel", "error"]
            if start_sec > 0.0:
                cmd.extend(["-ss", f"{start_sec:.3f}"])
            cmd.extend(["-t", f"{duration_sec:.3f}"])
            if in_path is not None:
                cmd.extend(["-i", str(in_path)])
            else:
                cmd.extend(["-i", "pipe:0"])
            cmd.extend(
                [
                    "-vn",
                    "-sn",
                    "-dn",
                    "-map_metadata",
                    "-1",
                    "-id3v2_version",
                    "0",
                    "-write_xing",
                    "0",
                    "-acodec",
                    "libmp3lame",
                    "-b:a",
                    bitrate,
                    "-ar",
                    str(sample_rate),
                    "-ac",
                    str(channels),
                    "-f",
                    "mp3",
                    str(out_mp3),
                ]
            )
            proc = subprocess.run(
                cmd,
                input=raw_bytes,
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                check=False,
                timeout=240,
            )
            if proc.returncode != 0:
                err = proc.stderr.decode("utf-8", errors="replace").strip()
                raise RuntimeError(f"ffmpeg failed (code {proc.returncode}): {err or 'empty output'}")
            if not out_mp3.is_file() or out_mp3.stat().st_size == 0:
                if allow_empty:
                    return b""
                err = proc.stderr.decode("utf-8", errors="replace").strip()
                raise RuntimeError(f"ffmpeg failed (code {proc.returncode}): {err or 'empty output'}")
            return out_mp3.read_bytes()

    data = _run(config.bitrate, config.sample_rate, config.channels)
    if not data:
        return b""
    if len(data) > MAX_INLINE_BYTES:
        data = _run("32k", 16000, 1)
    if len(data) > MAX_INLINE_BYTES:
        raise ValueError("转码后音频仍超出单次发送上限")
    return data


def _build_http_client(config: EmbeddingConfig) -> httpx.AsyncClient:
    return make_http_client(config.proxy_url, config.timeout_sec)


async def _call_embed_content(
    client: httpx.AsyncClient,
    payload: dict[str, Any],
    config: EmbeddingConfig,
    rate_limiter: SlidingWindowRateLimiter | None = None,
    estimated_tokens: int | None = None,
    reservation: _TokenReservation | None = None,
) -> tuple[np.ndarray, int]:
    model = _normalize_model_name(config.model)
    retry_estimate = (
        int(estimated_tokens)
        if estimated_tokens is not None and estimated_tokens > 0
        else _estimate_audio_tokens(config.max_segment_sec)
    )
    data = await post_json(
        client, f"models/{model}:embedContent", payload,
        secret=_resolve_key(config), operation="向量分析", retries=config.max_retries,
        limiter=rate_limiter, estimate=retry_estimate,
        extra_secrets=proxy_secrets(config.proxy_url),
        reservation=reservation,
    )
    values = (data.get("embedding") or {}).get("values")
    if not values:
        raise RuntimeError("未收到向量数据")
    vector = np.asarray(values, dtype=np.float32)
    if vector.shape != (config.dimensions,) or not np.isfinite(vector).all() or not vector.any():
        raise ValueError("向量响应的维度或数值无效")
    return vector, int((data.get("usageMetadata") or {}).get("promptTokenCount") or 0)


def _inline_part(data: bytes, mime_type: str) -> dict[str, Any]:
    return {"inlineData": {"mimeType": mime_type, "data": base64.b64encode(data).decode("ascii")}}


def _estimate_multimodal_tokens(text: str | None, image_bytes: bytes | None) -> int:
    tokens = 0
    cleaned = (text or "").strip()
    if cleaned:
        tokens += max(16, len(cleaned))
    if image_bytes:
        tokens += 258
    return max(16, tokens)


async def _embed_parts(
    parts: list[dict[str, Any]],
    config: EmbeddingConfig,
    client: httpx.AsyncClient | None,
    rate_limiter: SlidingWindowRateLimiter | None,
    estimated_tokens: int | None = None,
) -> tuple[np.ndarray, int]:
    payload = {"content": {"parts": parts}, "outputDimensionality": int(config.dimensions)}
    reservation = None
    if rate_limiter is not None and estimated_tokens is not None:
        reservation = await rate_limiter.acquire(estimated_tokens)

    http_client = client if client is not None else _build_http_client(config)
    try:
        vec, prompt_tokens = await _call_embed_content(
            http_client,
            payload,
            config,
            rate_limiter,
            estimated_tokens=estimated_tokens,
            reservation=reservation,
        )
    finally:
        if client is None:
            await http_client.aclose()

    if rate_limiter is not None and reservation is not None and prompt_tokens > 0:
        await rate_limiter.reconcile(reservation, prompt_tokens, duration_sec=None)
    return vec, prompt_tokens


async def embed_audio_bytes_async(
    audio_bytes: bytes,
    config: EmbeddingConfig,
    mime_type: str = "audio/mp3",
    client: httpx.AsyncClient | None = None,
    rate_limiter: SlidingWindowRateLimiter | None = None,
    estimated_duration_sec: float | None = None,
) -> tuple[np.ndarray, int]:
    """Embed raw audio bytes with Gemini Embedding 2 (returns raw vector, prompt_tokens)."""
    return await _embed_parts(
        [_inline_part(audio_bytes, mime_type)], config, client, rate_limiter,
        _estimate_audio_tokens(estimated_duration_sec or config.max_segment_sec),
    )


async def embed_text_async(
    text: str,
    config: EmbeddingConfig,
    client: httpx.AsyncClient | None = None,
    rate_limiter: SlidingWindowRateLimiter | None = None,
) -> tuple[np.ndarray, int]:
    """Embed text into the same multimodal vector space as audio embeddings."""
    cleaned = text.strip()
    if not cleaned:
        raise ValueError("Text to embed must not be empty")
    vec, tokens = await _embed_parts(
        [{"text": cleaned}], config, client, rate_limiter, max(16, len(cleaned)),
    )
    return l2_normalize(vec)[0], tokens


def embed_text(text: str, config: EmbeddingConfig = EmbeddingConfig()) -> tuple[np.ndarray, int]:
    """Synchronous helper to embed a text query into Gemini Embedding 2 space."""
    return asyncio.run(embed_text_async(text, config))


async def embed_multimodal_async(
    text: str | None = None,
    image_bytes: bytes | None = None,
    image_mime: str = "image/jpeg",
    config: EmbeddingConfig = EmbeddingConfig(),
    client: httpx.AsyncClient | None = None,
    rate_limiter: SlidingWindowRateLimiter | None = None,
) -> tuple[np.ndarray, int]:
    """Embed text, an image, or both into the shared Gemini Embedding 2 vector space."""
    parts: list[dict[str, Any]] = []
    cleaned = (text or "").strip()
    if cleaned:
        parts.append({"text": cleaned})
    if image_bytes:
        parts.append(_inline_part(image_bytes, image_mime or "image/jpeg"))
    if not parts:
        raise ValueError("Provide text or image to embed")

    estimated_tokens = _estimate_multimodal_tokens(cleaned, image_bytes)
    vec, tokens = await _embed_parts(parts, config, client, rate_limiter, estimated_tokens)
    return l2_normalize(vec)[0], tokens


async def embed_track_async(
    track_row: sqlite3.Row | dict[str, Any],
    config: EmbeddingConfig,
    client: httpx.AsyncClient | None = None,
    rate_limiter: SlidingWindowRateLimiter | None = None,
) -> EmbeddingResult:
    """Prepare audio segment(s), embed them, and return an L2-normalized EmbeddingResult."""
    track_id = int(track_row["id"])
    file_path = Path(track_row["file_path"])
    if not file_path.is_file():
        raise FileNotFoundError(f"Audio file not found: {file_path}")

    raw_duration = track_row["duration_sec"]
    duration_sec: float | None = None
    if raw_duration is not None:
        parsed = float(raw_duration)
        if math.isfinite(parsed) and parsed > 0:
            if parsed < MIN_DURATION_SEC:
                raise ShortTrackSkippedError(
                    f"Track shorter than {MIN_DURATION_SEC}s ({parsed:.1f}s)",
                    duration_sec=parsed,
                )
            duration_sec = parsed

    # Decrypt proprietary audio formats once per track before probing or slicing.
    prepared_input = await asyncio.to_thread(prepare_audio_input, file_path)

    if duration_sec is None:
        duration_sec = await asyncio.to_thread(_probe_audio_duration_sec, file_path, prepared_input)
        if duration_sec < MIN_DURATION_SEC:
            raise ShortTrackSkippedError(
                f"Track shorter than {MIN_DURATION_SEC}s ({duration_sec:.1f}s)",
                duration_sec=duration_sec,
            )

    spec = plan_audio_segments(
        duration_sec=duration_sec,
        segment_mode=config.segment_mode,
        max_segment_sec=config.max_segment_sec,
    )

    owns_client = client is None
    http_client = client or _build_http_client(config)
    try:
        chunk_vecs: list[np.ndarray] = []
        chunk_weights: list[float] = []
        embedded_starts: list[float] = []
        total_tokens = 0
        total_bytes = 0

        for start_sec, seg_dur in spec.segments:
            allow_empty = spec.mode == "mean_pool" and bool(chunk_vecs)
            mp3_bytes = await asyncio.to_thread(
                _extract_mp3_segment_bytes,
                file_path,
                start_sec,
                seg_dur,
                config,
                prepared_input,
                allow_empty,
            )
            if not mp3_bytes:
                if allow_empty:
                    break
                raise RuntimeError("ffmpeg produced empty audio output")
            vec, tokens = await embed_audio_bytes_async(
                mp3_bytes,
                config=config,
                mime_type="audio/mp3",
                client=http_client,
                rate_limiter=rate_limiter,
                estimated_duration_sec=seg_dur,
            )
            chunk_vecs.append(vec)
            chunk_weights.append(seg_dur)
            embedded_starts.append(start_sec)
            total_tokens += tokens
            total_bytes += len(mp3_bytes)

        if len(chunk_vecs) == 1:
            combined = chunk_vecs[0]
        else:
            w = np.asarray(chunk_weights, dtype=np.float32)
            w = w / np.sum(w)
            combined = np.sum([v * wt for v, wt in zip(chunk_vecs, w)], axis=0)

        normed, raw_norm, final_norm = l2_normalize(combined)
        seg_start = embedded_starts[0] if len(chunk_vecs) == 1 else 0.0
        seg_total_dur = float(sum(chunk_weights))

        return EmbeddingResult(
            track_id=track_id,
            model=_normalize_model_name(config.model),
            vector=normed,
            raw_norm=raw_norm,
            l2_norm=final_norm,
            segment_mode=spec.mode,
            segment_start_sec=seg_start,
            segment_duration_sec=seg_total_dur,
            chunk_count=len(chunk_vecs),
            prompt_tokens=total_tokens,
            audio_bytes_sent=total_bytes,
        )
    finally:
        if owns_client:
            await http_client.aclose()


async def run_batch_embeddings_async(
    config: EmbeddingConfig = EmbeddingConfig(),
    limit: int | None = None,
    retry_errors: bool = False,
    stop_file: Path | None = None,
    on_progress: Callable[[dict[str, Any]], None] | None = None,
) -> dict[str, Any]:
    """Own the write lock for both CLI and in-process batch callers."""
    if not config.db_path.is_file():
        raise FileNotFoundError("请先扫描音乐目录")
    with acquire_db_lock(config.db_path):
        return await _run_locked(config, limit, retry_errors, stop_file, on_progress)


async def _run_locked(config, limit, retry_errors, stop_file, on_progress):
    init_embedding_table(config.db_path)
    pending = get_pending_embedding_tracks(
        config.db_path,
        model=config.model,
        include_errors=retry_errors,
        limit=limit,
        music_dir=config.music_dir,
    )
    if not pending:
        status = get_embedding_status(config.db_path, model=config.model)
        return {"processed": 0, "succeeded": 0, "failed": 0, "stopped": False, "status": status}

    secret = _resolve_key(config)
    p_secrets = proxy_secrets(config.proxy_url)
    resolve_ffmpeg_exe()
    if on_progress:
        on_progress({"starting": True, "total": len(pending), "model": _normalize_model_name(config.model),
                     "dims": config.dimensions, "mode": config.segment_mode})
    used_24h = count_embedding_requests_last_24h(config.db_path, model=config.model)
    rate_limiter = SlidingWindowRateLimiter(
        rpm_limit=config.rpm_limit,
        tpm_limit=config.tpm_limit,
        rpd_limit=config.rpd_limit,
        initial_daily_used=used_24h,
        default_prompt_tokens=0,
        stop_file=stop_file,
    )
    total = len(pending)
    succeeded = 0
    failed = 0
    total_tokens = 0
    async with _build_http_client(config) as client:
        async def process(idx: int, row: sqlite3.Row) -> None:
            nonlocal succeeded, failed, total_tokens
            track_id = int(row["id"])
            t0 = time.perf_counter()
            event = {"index": idx, "total": total, "track_id": track_id, "name": row["title"] or row["file_name"], "ok": False}
            try:
                result = await embed_track_async(row, config, client=client, rate_limiter=rate_limiter)
                save_embedding(config.db_path, result)
                succeeded += 1
                total_tokens += result.prompt_tokens
                event.update(
                    ok=True, mode=result.segment_mode, dims=int(result.vector.shape[0]),
                    chunks=result.chunk_count, tokens=result.prompt_tokens,
                    audio_kb=round(result.audio_bytes_sent / 1024, 1),
                    elapsed_sec=round(time.perf_counter() - t0, 2),
                )
            except ShortTrackSkippedError as exc:
                if row["duration_sec"] is None and exc.duration_sec is not None and exc.duration_sec > 0:
                    with closing(get_connection(config.db_path)) as conn, conn:
                        conn.execute(
                            "UPDATE tracks SET duration_sec = ? WHERE id = ? AND duration_sec IS NULL",
                            (exc.duration_sec, track_id),
                        )
                event.update(skipped=True, error=str(exc))
            except DecryptorNotFoundError as exc:
                event.update(skipped=True, error=str(exc))
            except BatchStopped as exc:
                reason = mask_secret(str(exc), secret, *p_secrets)
                rate_limiter.stop_reason = reason
                event.update(rpd_stop=True, error=reason)
            except Exception as exc:
                error = mask_secret(str(exc), secret, *p_secrets)
                mark_embedding_error(config.db_path, track_id, config.model, error)
                failed += 1
                event.update(error=error)
            if on_progress:
                on_progress(event)

        await run_workers(pending, config.max_concurrency, process, rate_limiter.stopped)

    stopped = rate_limiter.stopped()
    status = get_embedding_status(config.db_path, model=config.model)
    return {
        "processed": succeeded + failed,
        "succeeded": succeeded,
        "failed": failed,
        "total_tokens": total_tokens,
        "stopped": stopped,
        "status": status,
    }


def run_batch_embeddings(
    config: EmbeddingConfig = EmbeddingConfig(),
    limit: int | None = None,
    retry_errors: bool = False,
    stop_file: Path | None = None,
    on_progress: Callable[[dict[str, Any]], None] | None = None,
) -> dict[str, Any]:
    """Synchronous entrypoint for batch embedding generation."""
    return asyncio.run(
        run_batch_embeddings_async(
            config=config,
            limit=limit,
            retry_errors=retry_errors,
            stop_file=stop_file,
            on_progress=on_progress,
        )
    )


def load_embedding_matrix(
    db_path: Path,
    model: str = DEFAULT_EMBED_MODEL,
    target_dim: int | None = None,
) -> tuple[list[int], np.ndarray]:
    """Load all stored embeddings for ``model`` as ``(track_ids, matrix[N, D])``."""
    model = _normalize_model_name(model)
    with snapshot(db_path) as conn:
        if not {"tracks", "track_embeddings"} <= tables_in(conn):
            return [], np.empty((0, 0), dtype=np.float32)
        cols = {r[1] for r in conn.execute("PRAGMA table_info(tracks)")}
        eligible = {r[0] for r in conn.execute(f"SELECT id FROM tracks WHERE {eligible_sql(cols)}")}
        _, _, vectors = load_vectors(conn, eligible, only_model=model)
    if not vectors:
        return [], np.empty((0, 0), dtype=np.float32)
    ids = list(vectors)
    matrix = np.vstack([v for v, _ in vectors.values()])
    if target_dim is not None and target_dim < matrix.shape[1]:
        matrix = truncate_and_normalize(matrix, target_dim)
    return ids, matrix


def _fetch_track_briefs(db_path: Path, track_ids: list[int]) -> dict[int, dict[str, Any]]:
    if not track_ids:
        return {}
    placeholders = ",".join("?" for _ in track_ids)
    with snapshot(db_path) as conn:
        rows = conn.execute(
            f"SELECT id, title, artist, album, file_name, duration_sec, bpm FROM tracks WHERE id IN ({placeholders})",
            track_ids,
        ).fetchall()
    return {int(r["id"]): dict(r) for r in rows}


def _top_matches(db_path: Path, ids: list[int], scores: np.ndarray, k: int) -> list[dict[str, Any]]:
    top = np.argsort(-scores)[:k]
    track_ids = [ids[i] for i in top]
    briefs = _fetch_track_briefs(db_path, track_ids)
    return [
        {"track_id": tid, "similarity": round(float(scores[i]), 6), **briefs.get(tid, {})}
        for tid, i in zip(track_ids, top)
    ]


def find_similar_tracks(
    db_path: Path,
    track_id: int,
    top_k: int = 10,
    model: str = DEFAULT_EMBED_MODEL,
    target_dim: int | None = None,
) -> list[dict[str, Any]]:
    """Return top-k nearest tracks by cosine similarity to ``track_id``."""
    ids, matrix = load_embedding_matrix(db_path, model=model, target_dim=target_dim)
    if not ids:
        return []
    try:
        q_idx = ids.index(track_id)
    except ValueError as exc:
        raise KeyError(f"Track {track_id} has no stored embedding for model {model!r}") from exc

    query = matrix[q_idx]
    scores = matrix @ query
    scores[q_idx] = -2.0  # exclude self
    k = min(top_k, max(0, len(ids) - 1))
    if k == 0:
        return []
    return _top_matches(db_path, ids, scores, k)


def search_by_text(
    db_path: Path,
    query_text: str,
    config: EmbeddingConfig = EmbeddingConfig(),
    top_k: int = 10,
    target_dim: int | None = None,
) -> list[dict[str, Any]]:
    """Cross-modal text-to-audio similarity search inside Gemini Embedding 2 space."""
    ids, matrix = load_embedding_matrix(db_path, model=config.model, target_dim=target_dim)
    if not ids:
        return []
    eff_dim = matrix.shape[1]
    q_vec, _ = embed_text(query_text, config=config)
    if q_vec.shape[0] > eff_dim:
        q_vec = truncate_and_normalize(q_vec, eff_dim)
    scores = matrix @ q_vec
    k = min(top_k, len(ids))
    return _top_matches(db_path, ids, scores, k)


def _default_progress_printer(event: dict[str, Any]) -> None:
    if event.get("starting"):
        print(f"Starting batch run: {event['total']} tracks | model={event['model']} | "
              f"dim={event['dims']} | mode={event['mode']}", flush=True)
        return
    prefix = f"[{event['index']}/{event['total']}]"
    if event["ok"]:
        print(
            f"{prefix} [OK] id={event['track_id']} {event['name']} "
            f"({event['mode']}, {event['chunks']}c, {event['dims']}d, "
            f"{event['tokens']} tok, {event['audio_kb']} KB, {event['elapsed_sec']}s)",
            flush=True,
        )
    elif event.get("skipped"):
        print(
            f"{prefix} [SKIP] id={event['track_id']} {event['name']}: {event['error']}",
            flush=True,
        )
    elif event.get("rpd_stop"):
        print(
            f"{prefix} [STOP] 任务暂停 id={event['track_id']} {event['name']} "
            f"(kept pending for resume): {event['error']}",
            file=sys.stderr,
            flush=True,
        )
    else:
        print(
            f"{prefix} [ERR] id={event['track_id']} {event['name']}: {event['error']}",
            file=sys.stderr,
            flush=True,
        )


def _build_arg_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Gemini Embedding 2 audio embedding pipeline")
    parser.add_argument("--db", type=Path, default=DEFAULT_DB_PATH, help="SQLite DB path")
    parser.add_argument("--model", default=DEFAULT_EMBED_MODEL, help="Embedding model name")
    parser.add_argument("--proxy", default=DEFAULT_PROXY_URL, help="HTTP proxy URL (empty to disable)")

    sub = parser.add_subparsers(dest="command", required=True)

    run_p = sub.add_parser("run", help="Generate and store embeddings for pending tracks")
    run_p.add_argument("--music-dir", type=Path, help="Only process files inside this directory")
    run_p.add_argument("--limit", type=int, default=None, help="Max tracks to process")
    run_p.add_argument("--retry-errors", action="store_true", help="Retry tracks marked error")
    run_p.add_argument("--mode", choices=("center", "mean_pool"), default=DEFAULT_SEGMENT_MODE)
    run_p.add_argument("--dim", type=int, default=DEFAULT_EMBED_DIMENSIONS, help="Output dimensionality (128..3072)")
    run_p.add_argument("--max-sec", type=float, default=DEFAULT_MAX_SEGMENT_SEC, help="Max seconds per API call")
    run_p.add_argument("--rpm", type=int, default=DEFAULT_EMBED_RPM)
    run_p.add_argument("--tpm", type=int, default=DEFAULT_EMBED_TPM)
    run_p.add_argument("--rpd", type=int, default=DEFAULT_EMBED_RPD, help="Local 24h RPD cap (0 = stop only on API daily quota error)")
    run_p.add_argument("--concurrency", type=int, default=DEFAULT_EMBED_CONCURRENCY)

    sub.add_parser("status", help="Show embedding coverage and usage stats")

    sim_p = sub.add_parser("similar", help="Find most similar tracks by embedding cosine similarity")
    sim_p.add_argument("--track-id", type=int, required=True)
    sim_p.add_argument("--top-k", type=int, default=10)
    sim_p.add_argument("--dim", type=int, default=None)

    search_p = sub.add_parser("search", help="Search tracks using a text description")
    search_p.add_argument("query", help="Natural language music description")
    search_p.add_argument("--top-k", type=int, default=10)
    search_p.add_argument("--dim", type=int, default=DEFAULT_EMBED_DIMENSIONS)

    return parser


def main(argv: list[str] | None = None) -> int:
    watch_controller()
    parser = _build_arg_parser()
    args = parser.parse_args(argv)
    proxy_url = args.proxy.strip() if isinstance(args.proxy, str) else None
    if proxy_url == "":
        proxy_url = None

    if args.command == "status":
        st = get_embedding_status(args.db, model=args.model)
        print(
            f"Model:        {st['model']}\n"
            f"Eligible:     {st['total_eligible']}\n"
            f"Done:         {st['done']}\n"
            f"Error:        {st['error']}\n"
            f"Remaining:    {st['remaining']}\n"
            f"Dimensions:   {st['dimensions']}\n"
            f"Chunks sent:  {st['total_chunks']}\n"
            f"Tokens used:  {st['total_prompt_tokens']}\n"
            f"Audio sent:   {st['total_audio_mb']} MB\n"
            f"Reqs (24h):   {st['requests_last_24h']}"
        )
        return 0

    if args.command == "run":
        if not args.db.is_file():
            print("请先扫描音乐目录", file=sys.stderr)
            return 1
        if min(args.rpm, args.tpm, args.concurrency, args.max_sec) <= 0 or args.rpd < 0 or (args.limit or 0) < 0:
            parser.error("请求速率、并发和片段时长必须为正数，每日上限和首数不得小于零")
        if not 128 <= args.dim <= DEFAULT_EMBED_DIMENSIONS:
            parser.error("向量维度须在 128 至 3072 之间")
        cfg = EmbeddingConfig(
            db_path=args.db,
            model=args.model,
            dimensions=args.dim,
            segment_mode=args.mode,
            music_dir=args.music_dir,
            max_segment_sec=args.max_sec,
            proxy_url=proxy_url,
            rpm_limit=args.rpm,
            tpm_limit=args.tpm,
            rpd_limit=args.rpd,
            max_concurrency=args.concurrency,
        )
        try:
            summary = run_batch_embeddings(
                cfg,
                limit=args.limit,
                retry_errors=args.retry_errors,
                on_progress=_default_progress_printer,
            )
        except (DatabaseLockedError, OSError, RuntimeError, ValueError, sqlite3.Error) as exc:
            print(mask_secret(str(exc), *_cli_secrets(cfg)), file=sys.stderr)
            return 1
        except KeyboardInterrupt:
            print("\n[STOP] Interrupted by user. Progress saved in DB.")
            return 130
        st = summary["status"]
        print(
            f"\nBatch finished: ok={summary['succeeded']} err={summary['failed']} "
            f"stopped={summary['stopped']} | DB done={st['done']}/{st['total_eligible']} "
            f"reqs_24h={st['requests_last_24h']}"
        )
        if summary["stopped"]:
            return 75
        return 0 if summary["failed"] == 0 else 1

    if args.command == "similar":
        results = find_similar_tracks(
            args.db,
            track_id=args.track_id,
            top_k=args.top_k,
            model=args.model,
            target_dim=args.dim,
        )
        for i, item in enumerate(results, start=1):
            label = f"{item.get('title') or item.get('file_name')} - {item.get('artist') or ''}".strip(" -")
            print(f"{i:2d}. [{item['similarity']:.4f}] id={item['track_id']} {label}")
        return 0

    if args.command == "search":
        cfg = EmbeddingConfig(
            db_path=args.db,
            model=args.model,
            dimensions=args.dim,
            proxy_url=proxy_url,
        )
        results = search_by_text(args.db, args.query, config=cfg, top_k=args.top_k, target_dim=args.dim)
        for i, item in enumerate(results, start=1):
            label = f"{item.get('title') or item.get('file_name')} - {item.get('artist') or ''}".strip(" -")
            print(f"{i:2d}. [{item['similarity']:.4f}] id={item['track_id']} {label}")
        return 0

    return 2


if __name__ == "__main__":
    raise SystemExit(main())
