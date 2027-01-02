"""Offline unit tests for rate_limiter wait/reconcile and embeddings slicing edge cases."""

from __future__ import annotations

import asyncio
import json
import os
import sys
import tempfile
import unittest
import wave
from contextlib import closing
from pathlib import Path
from unittest.mock import AsyncMock, patch

import httpx
import numpy as np

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))

import db
import embeddings
import gemini_api
from rate_limiter import SlidingWindowRateLimiter, _TokenReservation


def write_wav(path: Path, seconds: int) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), "wb") as audio:
        audio.setparams((1, 1, 8000, 0, "NONE", ""))
        audio.writeframes(b"\x80" * (8000 * seconds))


class RateLimiterWaitAndReconcileTests(unittest.TestCase):
    def test_both_rpm_and_tpm_full_waits_for_max_wait(self):
        """When both RPM and TPM windows are saturated, wait must use max(waits)."""
        limiter = SlidingWindowRateLimiter(rpm_limit=2, tpm_limit=1000, rpd_limit=100)
        # Entry 1 at t=50 (200 tokens) frees RPM at t=110.6 (wait=10.6s)
        # Entry 2 at t=70 (700 tokens) is required to free enough TPM for est=400 (need 300 -> 200+700 at t=130.6, wait=30.6s)
        limiter._req_times.extend([50.0, 70.0])
        limiter._token_entries.extend([
            _TokenReservation(timestamp=50.0, tokens=200),
            _TokenReservation(timestamp=70.0, tokens=700),
        ])

        now_holder = [100.0]
        recorded_waits: list[float] = []

        async def fake_wait(seconds: float) -> None:
            recorded_waits.append(seconds)
            now_holder[0] += seconds

        with patch("rate_limiter.time.monotonic", side_effect=lambda: now_holder[0]), \
             patch.object(limiter, "wait", side_effect=fake_wait):
            res = asyncio.run(limiter.acquire(400))

        self.assertEqual(len(recorded_waits), 1)
        self.assertAlmostEqual(recorded_waits[0], 30.6, places=2)
        self.assertEqual(res.tokens, 400)
        self.assertAlmostEqual(res.timestamp, 130.6, places=2)

    def test_retry_reservation_reconciliation_implicit_task_tracking(self):
        """Caller pattern like main.py (acquire -> request_json -> reconcile(initial)) reconciles retry reservation."""
        limiter = SlidingWindowRateLimiter(rpm_limit=10, tpm_limit=50_000, rpd_limit=100)
        attempts = 0

        async def flaky_send() -> tuple[int, str]:
            nonlocal attempts
            attempts += 1
            if attempts < 3:
                return 503, "temporary outage"
            return 200, json.dumps({"ok": True})

        async def run_flow():
            initial_res = await limiter.acquire(4000)
            with patch.object(limiter, "wait", new_callable=AsyncMock):
                data = await gemini_api.request_json(
                    flaky_send,
                    secret="test-secret",
                    operation="test",
                    retries=3,
                    limiter=limiter,
                    estimate=4000,
                )
            self.assertEqual(data, {"ok": True})
            self.assertEqual(len(limiter._token_entries), 3)
            # All three reservations currently hold estimate=4000
            self.assertEqual([e.tokens for e in limiter._token_entries], [4000, 4000, 4000])

            await limiter.reconcile(initial_res, 1250, duration_sec=60.0)
            return initial_res

        initial_res = asyncio.run(run_flow())
        entries = list(limiter._token_entries)
        self.assertIs(entries[0], initial_res)
        # Failed initial and intermediate retries remain at estimate; successful final retry is reconciled
        self.assertEqual(entries[0].tokens, 4000)
        self.assertEqual(entries[1].tokens, 4000)
        self.assertEqual(entries[2].tokens, 1250)
        self.assertIs(initial_res.latest(), entries[2])

    def test_retry_reservation_reconciliation_explicit_reservation_arg(self):
        """Explicit reservation argument to request_json also reconciles the successful retry."""
        limiter = SlidingWindowRateLimiter(rpm_limit=10, tpm_limit=50_000, rpd_limit=100)
        calls = 0

        async def flaky_send() -> tuple[int, str]:
            nonlocal calls
            calls += 1
            if calls == 1:
                return 429, "rate limit exceeded"
            return 200, json.dumps({"embedding": {"values": [1.0, 0.0]}})

        async def run_flow():
            initial_res = await limiter.acquire(2500)
            with patch.object(limiter, "wait", new_callable=AsyncMock), \
                 patch.object(limiter, "trigger_cooldown", new_callable=AsyncMock):
                await gemini_api.request_json(
                    flaky_send,
                    secret="test-secret",
                    operation="embed",
                    retries=2,
                    limiter=limiter,
                    estimate=2500,
                    reservation=initial_res,
                )
            await limiter.reconcile(initial_res, 900)
            return initial_res

        initial_res = asyncio.run(run_flow())
        entries = list(limiter._token_entries)
        self.assertEqual(len(entries), 2)
        self.assertEqual(entries[0].tokens, 2500)
        self.assertEqual(entries[1].tokens, 900)
        self.assertIs(initial_res.latest(), entries[1])


class EmbeddingsAccountingAndSlicingTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.enterContext(patch.dict(os.environ, {
            "ENCORE_CONFIG_DIR": str(self.tmp / "config"),
            "ENCORE_STOP_FILE": "",
            "GEMINI_API_KEY": "offline-test-key",
        }))

    def test_embed_multimodal_async_uses_rate_limiter_and_retry_estimate(self):
        """embed_multimodal_async must acquire/reconcile with non-None estimate and pass it to retries."""
        limiter = SlidingWindowRateLimiter(rpm_limit=10, tpm_limit=10_000, rpd_limit=100)
        cfg = embeddings.EmbeddingConfig(
            db_path=self.tmp / "test.db",
            dimensions=2,
            proxy_url="",
            max_retries=2,
        )

        responses = [
            httpx.Response(503, text="backend unavailable"),
            httpx.Response(200, json={
                "embedding": {"values": [3.0, 4.0]},
                "usageMetadata": {"promptTokenCount": 310},
            }),
        ]

        acquire_calls: list[int] = []
        reconcile_calls: list[tuple[_TokenReservation, int]] = []
        orig_acquire = limiter.acquire
        orig_reconcile = limiter.reconcile

        async def spy_acquire(est: int, **kwargs):
            acquire_calls.append(est)
            return await orig_acquire(est, **kwargs)

        async def spy_reconcile(res, actual, duration_sec=None):
            reconcile_calls.append((res, actual))
            return await orig_reconcile(res, actual, duration_sec=duration_sec)

        with patch.object(httpx.AsyncClient, "send", side_effect=responses), \
             patch.object(limiter, "wait", new_callable=AsyncMock), \
             patch.object(limiter, "acquire", side_effect=spy_acquire), \
             patch.object(limiter, "reconcile", side_effect=spy_reconcile):
            vec, tokens = asyncio.run(embeddings.embed_multimodal_async(
                text="midnight city pop",
                image_bytes=b"\xff\xd8\xff\xe0fakejpeg",
                image_mime="image/jpeg",
                config=cfg,
                rate_limiter=limiter,
            ))

        self.assertEqual(tokens, 310)
        np.testing.assert_allclose(vec, np.array([0.6, 0.8], dtype=np.float32), atol=1e-5)
        expected_est = embeddings._estimate_multimodal_tokens("midnight city pop", b"\xff\xd8\xff\xe0fakejpeg")
        self.assertGreater(expected_est, 0)
        # Both initial acquire and retry acquire must use the actual multimodal estimate,
        # NOT the hardcoded full-segment audio estimate (~4696 tokens).
        self.assertEqual(acquire_calls, [expected_est, expected_est])
        self.assertLess(expected_est, embeddings._estimate_audio_tokens(cfg.max_segment_sec))
        self.assertEqual(len(reconcile_calls), 1)
        self.assertEqual(reconcile_calls[0][1], 310)
        # Retry reservation (entries[1]) must be reconciled to actual promptTokenCount=310.
        entries = list(limiter._token_entries)
        self.assertEqual(len(entries), 2)
        self.assertEqual(entries[1].tokens, 310)

    def test_embed_track_async_null_duration_skips_short_wav_without_api_call(self):
        """When tracks.duration_sec is None, a <60s WAV is probed and skipped before calling the API."""
        short_wav = self.tmp / "short.wav"
        write_wav(short_wav, 12)
        cfg = embeddings.EmbeddingConfig(
            db_path=self.tmp / "test.db",
            dimensions=2,
            proxy_url="",
            segment_mode="mean_pool",
        )
        track_row = {
            "id": 1,
            "file_path": str(short_wav),
            "duration_sec": None,
        }

        with patch.object(httpx.AsyncClient, "send") as mock_send:
            with self.assertRaises(embeddings.ShortTrackSkippedError) as ctx:
                asyncio.run(embeddings.embed_track_async(track_row, cfg))
            mock_send.assert_not_awaited()
        self.assertIsNotNone(ctx.exception.duration_sec)
        self.assertAlmostEqual(ctx.exception.duration_sec, 12.0, delta=0.5)

    def test_batch_null_duration_short_wav_persists_duration_and_skips(self):
        """run_batch_embeddings skips a duration_sec=NULL <60s track without error and stores probed duration."""
        short_wav = self.tmp / "music" / "short.wav"
        write_wav(short_wav, 10)
        db_path = self.tmp / "music_tags.db"
        db.init_db(db_path)
        with closing(db.get_connection(db_path)) as conn, conn:
            conn.execute(
                """
                INSERT INTO tracks (
                    file_path, file_name, rel_dir, ext, file_size, file_mtime,
                    file_sha256, title, artist, album, duration_sec, dedup_key,
                    is_duplicate, status, created_at, updated_at
                ) VALUES (?, ?, '.', '.wav', ?, 1.0, 'sha', 'Short', 'Art', '', NULL, 'k1', 0, 'pending', '2026-01-01', '2026-01-01')
                """,
                (str(short_wav), short_wav.name, short_wav.stat().st_size),
            )

        events: list[dict] = []
        cfg = embeddings.EmbeddingConfig(db_path=db_path, dimensions=2, proxy_url="")
        with patch.object(httpx.AsyncClient, "send") as mock_send:
            summary = embeddings.run_batch_embeddings(cfg, on_progress=events.append)
            mock_send.assert_not_awaited()

        self.assertEqual(summary["succeeded"], 0)
        self.assertEqual(summary["failed"], 0)
        self.assertTrue(any(e.get("skipped") for e in events))
        # Probed duration stored without mutating tracks.status, so future runs ignore it automatically.
        with closing(db.get_connection(db_path)) as conn:
            row = conn.execute("SELECT duration_sec, status FROM tracks").fetchone()
            self.assertIsNotNone(row["duration_sec"])
            self.assertLess(row["duration_sec"], 60.0)
            self.assertEqual(row["status"], "pending")
        self.assertEqual(embeddings.get_pending_embedding_tracks(db_path), [])

    def test_embed_track_async_null_duration_long_wav_plans_mean_pool_chunks(self):
        """When duration_sec is None on a >=60s WAV, probed duration drives mean_pool multi-chunk slicing."""
        long_wav = self.tmp / "long.wav"
        write_wav(long_wav, 65)
        cfg = embeddings.EmbeddingConfig(
            db_path=self.tmp / "test.db",
            dimensions=2,
            proxy_url="",
            segment_mode="mean_pool",
            max_segment_sec=30.0,  # 65s / 30s -> 3 chunks (~21.67s each)
        )
        track_row = {
            "id": 2,
            "file_path": str(long_wav),
            "duration_sec": None,
        }
        api_reply = httpx.Response(200, json={
            "embedding": {"values": [0.6, 0.8]},
            "usageMetadata": {"promptTokenCount": 500},
        })

        with patch.object(httpx.AsyncClient, "send", return_value=api_reply) as mock_send:
            result = asyncio.run(embeddings.embed_track_async(track_row, cfg))

        self.assertEqual(result.segment_mode, "mean_pool")
        self.assertEqual(result.chunk_count, 3)
        self.assertEqual(mock_send.await_count, 3)
        self.assertEqual(result.prompt_tokens, 1500)
        self.assertAlmostEqual(result.segment_duration_sec, 65.0, delta=0.5)

    def test_mean_pool_decrypts_proprietary_once_and_skips_empty_trailing_chunk(self):
        """Proprietary files decrypt once across mean_pool chunks and survive past-EOF empty trailing chunks."""
        # Actual audio is 65s, but metadata over-reports 140s (e.g. VBR MP3).
        # With max_segment_sec=40s, plan_audio_segments schedules 4 chunks of 35s:
        #   chunk 0: [0, 35)   -> valid audio
        #   chunk 1: [35, 70)  -> valid audio (30s)
        #   chunk 2: [70, 105) -> past EOF -> 0 bytes -> skipped gracefully
        #   chunk 3: [105, 140)-> past EOF -> skipped
        src_wav = self.tmp / "raw.wav"
        write_wav(src_wav, 65)
        wav_bytes = src_wav.read_bytes()

        prop_file = self.tmp / "song.fakeprop"
        prop_file.write_bytes(b"ENCRYPTED_PAYLOAD")

        decrypt_calls = 0

        def fake_prepare_audio_input(path: Path):
            nonlocal decrypt_calls
            self.assertEqual(path, prop_file)
            decrypt_calls += 1
            return None, wav_bytes

        cfg = embeddings.EmbeddingConfig(
            db_path=self.tmp / "test.db",
            dimensions=2,
            proxy_url="",
            segment_mode="mean_pool",
            max_segment_sec=40.0,
        )
        track_row = {
            "id": 42,
            "file_path": str(prop_file),
            "duration_sec": 140.0,
        }

        chunk_replies = [
            httpx.Response(200, json={
                "embedding": {"values": [1.0, 0.0]},
                "usageMetadata": {"promptTokenCount": 800},
            }),
            httpx.Response(200, json={
                "embedding": {"values": [0.0, 1.0]},
                "usageMetadata": {"promptTokenCount": 700},
            }),
        ]

        with patch.object(embeddings, "prepare_audio_input", side_effect=fake_prepare_audio_input), \
             patch.object(httpx.AsyncClient, "send", side_effect=chunk_replies) as mock_send:
            result = asyncio.run(embeddings.embed_track_async(track_row, cfg))

        # Proprietary file must be decrypted strictly ONCE, not once per chunk.
        self.assertEqual(decrypt_calls, 1)
        # Only the 2 non-empty chunks should be sent to the API; trailing empty chunks skipped.
        self.assertEqual(mock_send.await_count, 2)
        self.assertEqual(result.segment_mode, "mean_pool")
        self.assertEqual(result.chunk_count, 2)
        self.assertEqual(result.prompt_tokens, 1500)
        self.assertAlmostEqual(result.segment_duration_sec, 70.0, places=3)
        expected = np.array([1.0, 1.0], dtype=np.float32)
        expected /= np.linalg.norm(expected)
        np.testing.assert_allclose(result.vector, expected, atol=1e-5)

    def test_mean_pool_first_chunk_empty_still_raises(self):
        """An empty first chunk is a real decode failure and must still raise RuntimeError."""
        dummy_wav = self.tmp / "broken.wav"
        write_wav(dummy_wav, 65)
        cfg = embeddings.EmbeddingConfig(
            db_path=self.tmp / "test.db",
            dimensions=2,
            proxy_url="",
            segment_mode="mean_pool",
            max_segment_sec=40.0,
        )
        track_row = {
            "id": 99,
            "file_path": str(dummy_wav),
            "duration_sec": 120.0,
        }

        with patch.object(embeddings, "_extract_mp3_segment_bytes", return_value=b""), \
             patch.object(httpx.AsyncClient, "send") as mock_send:
            with self.assertRaises(RuntimeError):
                asyncio.run(embeddings.embed_track_async(track_row, cfg))
            mock_send.assert_not_awaited()


if __name__ == "__main__":
    unittest.main()
