"""Offline unit tests for backend/viewer/media.py concurrency, cache bounds, cover keys, and SVG safety."""

from __future__ import annotations

import os
import subprocess
import sys
import tempfile
import threading
import time
import types
import unittest
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
from pathlib import Path
from unittest.mock import patch

from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
from viewer import media


def _make_png_bytes(rgb: tuple[int, int, int], size: tuple[int, int] = (32, 32)) -> bytes:
    buf = BytesIO()
    with Image.new("RGB", size, rgb) as img:
        img.save(buf, format="PNG")
    return buf.getvalue()


def _jpeg_dominant_rgb(jpeg_bytes: bytes) -> tuple[int, int, int]:
    with Image.open(BytesIO(jpeg_bytes)) as img:
        rgb = img.convert("RGB")
        return rgb.getpixel((rgb.width // 2, rgb.height // 2))


class MediaCacheAudioTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)
        self.cover_dir = self.root / "covers"
        self.cache = media.MediaCache(self.cover_dir)

    def test_concurrent_audio_bytes_coalesces_decryption_to_single_call(self) -> None:
        audio_file = self.root / "track.ncm"
        audio_file.write_bytes(b"encrypted-audio-payload")

        started = threading.Event()
        release = threading.Event()
        counter_lock = threading.Lock()
        calls = 0

        def fake_decrypt(path: Path):
            nonlocal calls
            with counter_lock:
                calls += 1
            started.set()
            release.wait(timeout=5)
            return types.SimpleNamespace(audio_bytes=b"decoded-flac-bytes", audio_format="flac")

        with patch.object(media, "decrypt_audio", side_effect=fake_decrypt):
            with ThreadPoolExecutor(max_workers=6) as pool:
                futures = [
                    pool.submit(self.cache.audio_bytes, 1, audio_file, False)
                    for _ in range(6)
                ]
                self.assertTrue(started.wait(timeout=5))
                time.sleep(0.05)
                release.set()
                results = [f.result(timeout=5) for f in futures]

        self.assertEqual(calls, 1)
        self.assertEqual(len(results), 6)
        for data, mime in results:
            self.assertEqual(data, b"decoded-flac-bytes")
            self.assertEqual(mime, "audio/flac")
        self.assertEqual(self.cache._inflight_audio, {})

    def test_concurrent_compatible_transcode_coalesces_and_passes_creationflags(self) -> None:
        audio_file = self.root / "track.flac"
        audio_file.write_bytes(b"raw-flac-payload")

        started = threading.Event()
        release = threading.Event()
        counter_lock = threading.Lock()
        calls = 0
        captured_kwargs: list[dict] = []

        def fake_run(cmd, **kwargs):
            nonlocal calls
            with counter_lock:
                calls += 1
                captured_kwargs.append(kwargs)
            started.set()
            release.wait(timeout=5)
            return types.SimpleNamespace(stdout=b"transcoded-mp3-bytes")

        with (
            patch.object(media, "prepare_audio_input", return_value=(audio_file, None)),
            patch.object(media, "resolve_ffmpeg_exe", return_value="ffmpeg"),
            patch.object(media.subprocess, "run", side_effect=fake_run),
        ):
            with ThreadPoolExecutor(max_workers=4) as pool:
                futures = [
                    pool.submit(self.cache.audio_bytes, 7, audio_file, True)
                    for _ in range(4)
                ]
                self.assertTrue(started.wait(timeout=5))
                time.sleep(0.05)
                release.set()
                results = [f.result(timeout=5) for f in futures]

        self.assertEqual(calls, 1)
        self.assertEqual(len(captured_kwargs), 1)
        self.assertEqual(
            captured_kwargs[0].get("creationflags"),
            getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        for data, mime in results:
            self.assertEqual(data, b"transcoded-mp3-bytes")
            self.assertEqual(mime, "audio/mpeg")
        self.assertEqual(self.cache._inflight_audio, {})

    def test_concurrent_audio_bytes_propagates_error_and_allows_retry(self) -> None:
        audio_file = self.root / "flaky.ncm"
        audio_file.write_bytes(b"payload")

        started = threading.Event()
        release = threading.Event()
        calls = 0
        counter_lock = threading.Lock()

        def flaky_decrypt(path: Path):
            nonlocal calls
            with counter_lock:
                calls += 1
                attempt = calls
            if attempt == 1:
                started.set()
                release.wait(timeout=5)
                raise RuntimeError("transient decode failure")
            return types.SimpleNamespace(audio_bytes=b"recovered-bytes", audio_format="mp3")

        with patch.object(media, "decrypt_audio", side_effect=flaky_decrypt):
            with ThreadPoolExecutor(max_workers=3) as pool:
                futures = [
                    pool.submit(self.cache.audio_bytes, 1, audio_file, False)
                    for _ in range(3)
                ]
                self.assertTrue(started.wait(timeout=5))
                time.sleep(0.05)
                release.set()
                for fut in futures:
                    with self.assertRaisesRegex(RuntimeError, "transient decode failure"):
                        fut.result(timeout=5)

            self.assertEqual(calls, 1)
            self.assertEqual(self.cache._inflight_audio, {})

            data, mime = self.cache.audio_bytes(1, audio_file, False)
            self.assertEqual(calls, 2)
            self.assertEqual((data, mime), (b"recovered-bytes", "audio/mpeg"))

    def test_oversized_track_remains_cached_without_self_eviction(self) -> None:
        small_file = self.root / "small.ncm"
        small_file.write_bytes(b"small")
        big_file = self.root / "big.ncm"
        big_file.write_bytes(b"big-lossless")

        big_payload = b"L" * 100
        small_payload = b"S" * 30
        call_counts = {small_file: 0, big_file: 0}

        def fake_decrypt(path: Path):
            call_counts[path] += 1
            if path == big_file:
                return types.SimpleNamespace(audio_bytes=big_payload, audio_format="flac")
            return types.SimpleNamespace(audio_bytes=small_payload, audio_format="mp3")

        with (
            patch.object(media, "_MAX_AUDIO_CACHE_BYTES", 64),
            patch.object(media, "decrypt_audio", side_effect=fake_decrypt),
        ):
            # Prime cache with a small entry first.
            self.assertEqual(self.cache.audio_bytes(1, small_file), (small_payload, "audio/mpeg"))
            self.assertEqual(len(self.cache._audio_lru), 1)

            # Fetch a track larger than _MAX_AUDIO_CACHE_BYTES: evicts small entry, keeps big as sole entry.
            self.assertEqual(self.cache.audio_bytes(2, big_file), (big_payload, "audio/flac"))
            self.assertEqual(len(self.cache._audio_lru), 1)
            self.assertEqual(call_counts[big_file], 1)

            # Second read for the oversized track must hit the cache (no self-eviction).
            self.assertEqual(self.cache.audio_bytes(2, big_file), (big_payload, "audio/flac"))
            self.assertEqual(call_counts[big_file], 1)

            # Next small track evicts the oversized track so memory returns within budget.
            self.assertEqual(self.cache.audio_bytes(1, small_file), (small_payload, "audio/mpeg"))
            self.assertEqual(len(self.cache._audio_lru), 1)
            self.assertEqual(call_counts[small_file], 2)


class MediaCacheCoverTests(unittest.TestCase):
    def setUp(self) -> None:
        self._tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)
        self.cover_dir = self.root / "covers"
        self.cache = media.MediaCache(self.cover_dir)

    def test_cover_cache_key_changes_when_file_path_size_or_mtime_changes(self) -> None:
        track_a = self.root / "dir_a" / "song.mp3"
        track_b = self.root / "dir_b" / "song.mp3"
        track_a.parent.mkdir(parents=True, exist_ok=True)
        track_b.parent.mkdir(parents=True, exist_ok=True)
        track_a.write_bytes(b"audio-a")
        track_b.write_bytes(b"audio-b-different")

        # Give track_b an OLDER mtime than track_a to reproduce the DB rebuild bug.
        old_ns = track_a.stat().st_mtime_ns - 60_000_000_000
        os.utime(track_b, ns=(old_ns, old_ns))

        red_png = _make_png_bytes((220, 20, 20))
        blue_png = _make_png_bytes((20, 40, 220))
        green_png = _make_png_bytes((20, 200, 40))

        # Seed a legacy {track_id}.jpg and an unrelated track 10 cover to verify selective cleanup.
        self.cover_dir.mkdir(parents=True, exist_ok=True)
        legacy_file = self.cover_dir / "1.jpg"
        legacy_file.write_bytes(b"\xff\xd8legacy\xff\xd9")
        other_track_cover = self.cover_dir / "10_deadbeef01234567.jpg"
        other_track_cover.write_bytes(b"\xff\xd8other\xff\xd9")

        # 1. Track 1 -> track_a (red cover)
        with patch.object(self.cache, "_extract_embedded_cover", return_value=red_png):
            data_a, mime_a = self.cache.get_cover(1, track_a, "Song A", "Artist", "#336699")
        self.assertEqual(mime_a, "image/jpeg")
        r, g, b = _jpeg_dominant_rgb(data_a)
        self.assertGreater(r, 180)
        self.assertLess(b, 80)

        files_after_a = list(self.cover_dir.glob("1_*.jpg"))
        self.assertEqual(len(files_after_a), 1)
        self.assertFalse(legacy_file.exists())
        self.assertTrue(other_track_cover.exists())

        # 2. Same track_id=1 -> different file_path (track_b, older mtime, blue cover)
        with patch.object(self.cache, "_extract_embedded_cover", return_value=blue_png):
            data_b, mime_b = self.cache.get_cover(1, track_b, "Song B", "Artist", "#336699")
        self.assertEqual(mime_b, "image/jpeg")
        r, g, b = _jpeg_dominant_rgb(data_b)
        self.assertGreater(b, 180)
        self.assertLess(r, 80)

        files_after_b = list(self.cover_dir.glob("1_*.jpg"))
        self.assertEqual(len(files_after_b), 1)
        self.assertNotEqual(files_after_a[0], files_after_b[0])
        self.assertTrue(other_track_cover.exists())

        # 3. Same track_id=1 & track_b, but file_size changes -> new cache key (green cover)
        track_b.write_bytes(b"audio-b-different-larger-size")
        os.utime(track_b, ns=(old_ns, old_ns))
        with patch.object(self.cache, "_extract_embedded_cover", return_value=green_png):
            data_b2, mime_b2 = self.cache.get_cover(1, track_b, "Song B", "Artist", "#336699")
        self.assertEqual(mime_b2, "image/jpeg")
        r, g, b = _jpeg_dominant_rgb(data_b2)
        self.assertGreater(g, 160)
        files_after_b2 = list(self.cover_dir.glob("1_*.jpg"))
        self.assertEqual(len(files_after_b2), 1)
        self.assertNotEqual(files_after_b[0], files_after_b2[0])

        # 4. Same track_id=1 & track_b & size, but mtime_ns changes -> new cache key (red cover)
        newer_ns = old_ns + 5_000_000_000
        os.utime(track_b, ns=(newer_ns, newer_ns))
        with patch.object(self.cache, "_extract_embedded_cover", return_value=red_png):
            data_b3, mime_b3 = self.cache.get_cover(1, track_b, "Song B", "Artist", "#336699")
        self.assertEqual(mime_b3, "image/jpeg")
        r, g, b = _jpeg_dominant_rgb(data_b3)
        self.assertGreater(r, 180)
        files_after_b3 = list(self.cover_dir.glob("1_*.jpg"))
        self.assertEqual(len(files_after_b3), 1)
        self.assertNotEqual(files_after_b2[0], files_after_b3[0])

    def test_folder_cover_addition_update_and_removal_invalidates_cache(self) -> None:
        album_dir = self.root / "album"
        album_dir.mkdir()
        track = album_dir / "track.mp3"
        track.write_bytes(b"plain-audio")
        folder_cover = album_dir / "cover.jpg"

        with patch.object(self.cache, "_extract_embedded_cover", return_value=None):
            # Initially no cover -> SVG fallback cached as miss.
            svg_data, mime = self.cache.get_cover(42, track, "Track", "Artist", "#445566")
            self.assertEqual(mime, "image/svg+xml")
            self.assertIn(b"<svg", svg_data)

            # Adding cover.jpg invalidates miss cache and returns red JPEG.
            folder_cover.write_bytes(_make_png_bytes((220, 30, 30)))
            jpg1, mime1 = self.cache.get_cover(42, track, "Track", "Artist", "#445566")
            self.assertEqual(mime1, "image/jpeg")
            self.assertGreater(_jpeg_dominant_rgb(jpg1)[0], 180)

            # Updating cover.jpg invalidates thumbnail cache and returns blue JPEG.
            prev_mtime = folder_cover.stat().st_mtime_ns
            folder_cover.write_bytes(_make_png_bytes((30, 40, 220), size=(40, 40)))
            os.utime(folder_cover, ns=(prev_mtime + 2_000_000_000, prev_mtime + 2_000_000_000))
            jpg2, mime2 = self.cache.get_cover(42, track, "Track", "Artist", "#445566")
            self.assertEqual(mime2, "image/jpeg")
            self.assertGreater(_jpeg_dominant_rgb(jpg2)[2], 180)

            # Removing cover.jpg invalidates cached thumbnail and falls back to SVG.
            folder_cover.unlink()
            svg2, mime3 = self.cache.get_cover(42, track, "Track", "Artist", "#445566")
            self.assertEqual(mime3, "image/svg+xml")
            self.assertIn(b"<svg", svg2)
            self.assertEqual(list(self.cover_dir.glob("42_*.jpg")), [])

    def test_embedded_cover_exceeding_16mib_rejected_before_pillow_open(self) -> None:
        track = self.root / "huge_cover.flac"
        track.write_bytes(b"fake-flac")
        oversized = b"\x89PNG\r\n\x1a\n" + (b"\x00" * (16 * 1024 * 1024))
        self.assertGreater(len(oversized), media._MAX_COVER_IMAGE_BYTES)

        # Case 1: _extract_embedded_cover itself enforces the 16 MiB cap on mutagen data.
        fake_mf = types.SimpleNamespace(pictures=[types.SimpleNamespace(data=oversized)], tags=None)
        with (
            patch.object(media.mutagen, "File", return_value=fake_mf),
            patch.object(media.Image, "open", side_effect=AssertionError("Image.open must not be called")),
        ):
            self.assertIsNone(self.cache._extract_embedded_cover(track))
            data, mime = self.cache.get_cover(9, track, "Huge", "Artist", "#112233")
        self.assertEqual(mime, "image/svg+xml")
        self.assertIn(b"<svg", data)

        # Case 2: Even if _extract_embedded_cover is bypassed/mocked to return > 16 MiB, get_cover still guards Image.open.
        with (
            patch.object(self.cache, "_extract_embedded_cover", return_value=oversized),
            patch.object(media.Image, "open", side_effect=AssertionError("Image.open must not be called")),
        ):
            data2, mime2 = self.cache.get_cover(10, track, "Huge2", "Artist", "#112233")
        self.assertEqual(mime2, "image/svg+xml")
        self.assertIn(b"<svg", data2)


class FallbackCoverSvgTests(unittest.TestCase):
    def test_rejects_malicious_and_invalid_color_hex_values(self) -> None:
        invalid_colors = [
            '#fff" onload="alert(1)',
            '"><script>alert(1)</script>',
            "#123456;fill:url(javascript:alert(1))",
            "",
            None,
            "red",
            "#12",
            "#123456789",
            "#gggggg",
            "#123456\n",
            " #123456 ",
        ]
        for bad in invalid_colors:
            with self.subTest(color_hex=bad):
                svg = media._fallback_cover_svg("Test", "Artist", bad)  # type: ignore[arg-type]
                self.assertIn('<circle cx="216" cy="30" r="10" fill="#929bb0"/>', svg)
                self.assertNotIn("onload=", svg)
                self.assertNotIn("<script", svg)

    def test_accepts_valid_color_hex_values(self) -> None:
        valid_colors = ["#fff", "#AbC", "#1234", "#929bb0", "#AABBCC", "#11223344"]
        for good in valid_colors:
            with self.subTest(color_hex=good):
                svg = media._fallback_cover_svg("Test", "Artist", good)
                self.assertIn(f'<circle cx="216" cy="30" r="10" fill="{good}"/>', svg)


if __name__ == "__main__":
    unittest.main()
