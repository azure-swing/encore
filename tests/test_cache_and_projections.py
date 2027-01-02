"""Isolated offline unit tests for projection guards/caching and spectrum available_ids cache."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import os
import sys
import tempfile
import threading
import time
import unittest
from pathlib import Path
from unittest.mock import patch

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
if str(ROOT / "backend") not in sys.path:
    sys.path.insert(0, str(ROOT / "backend"))

from viewer import projections  # noqa: E402
from viewer import spectrum  # noqa: E402


def _make_tracks(n: int) -> list[dict]:
    return [
        {
            "id": i + 1,
            "artist": f"Artist {i % 5}",
            "album": f"Album {i % 3}",
            "title": f"Track {i + 1}",
        }
        for i in range(n)
    ]


def _make_matrix(n: int, d: int = 8, *, seed: int = 7, dtype=np.float32) -> np.ndarray:
    rng = np.random.default_rng(seed)
    return rng.standard_normal((n, d)).astype(dtype)


class ProjectionGuardAndCacheTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.cache_dir = self.tmp / "cache"

    def test_spectral_falls_back_to_pca_above_quadratic_limit_patched(self):
        self.assertEqual(projections.QUADRATIC_METHOD_LIMIT, 4_000)
        self.assertIn("spectral", projections.QUADRATIC_METHODS)

        n = 12
        tracks = _make_tracks(n)
        mat = _make_matrix(n, 6, seed=11)

        with patch.object(projections, "QUADRATIC_METHOD_LIMIT", 10), patch(
            "sklearn.manifold.SpectralEmbedding",
            side_effect=AssertionError("SpectralEmbedding should be bypassed above limit"),
        ):
            result = projections.layout("spectral", mat, tracks, self.cache_dir, compute_clusters=False)

        self.assertEqual(result["method"], "pca")
        self.assertEqual(len(result["coords_2d"]), n)
        self.assertEqual(len(result["coords_3d"]), n)
        self.assertNotIn("labels", result)

    def test_spectral_falls_back_to_pca_above_real_4000_limit(self):
        n = 4_001
        tracks = _make_tracks(n)
        # Compact 2D synthetic matrix keeps PCA fast (~20ms) while testing the real >4000 guard.
        t = np.linspace(0.0, 2.0 * np.pi, n, dtype=np.float32)
        mat = np.column_stack([np.cos(t), np.sin(t)])

        with patch(
            "sklearn.manifold.SpectralEmbedding",
            side_effect=AssertionError("SpectralEmbedding must not run for n > 4000"),
        ):
            result = projections.layout("spectral", mat, tracks, self.cache_dir, compute_clusters=False)

        self.assertEqual(result["method"], "pca")
        self.assertEqual(len(result["coords_2d"]), n)
        self.assertEqual(len(result["coords_3d"]), n)

    def test_spectral_runs_when_within_quadratic_limit(self):
        n = 12
        tracks = _make_tracks(n)
        mat = _make_matrix(n, 6, seed=19)

        result = projections.layout("spectral", mat, tracks, self.cache_dir, compute_clusters=False)
        self.assertEqual(result["method"], "spectral")
        self.assertEqual(len(result["coords_2d"]), n)
        self.assertEqual(len(result["coords_3d"]), n)

    def test_compute_clusters_false_skips_kmeans_and_caches_cleanly(self):
        n = 16
        tracks = _make_tracks(n)
        mat = _make_matrix(n, 8, seed=23)

        with patch(
            "sklearn.cluster.KMeans",
            side_effect=AssertionError("KMeans must not be called when compute_clusters=False"),
        ):
            first = projections.layout("pca", mat, tracks, self.cache_dir, compute_clusters=False)

        self.assertEqual(first["method"], "pca")
        self.assertNotIn("labels", first)
        self.assertEqual(len(first["coords_2d"]), n)
        self.assertEqual(len(first["coords_3d"]), n)

        # Second identical call hits the disk cache without re-projecting or running KMeans.
        with patch.object(
            projections, "_project", side_effect=AssertionError("_project should not run on cache hit")
        ), patch(
            "sklearn.cluster.KMeans",
            side_effect=AssertionError("KMeans should not run on cache hit"),
        ):
            second = projections.layout("pca", mat, tracks, self.cache_dir, compute_clusters=False)

        self.assertEqual(second, first)

    def test_compute_clusters_true_default_does_not_collide_with_false_cache(self):
        n = 16
        tracks = _make_tracks(n)
        mat = _make_matrix(n, 8, seed=29)

        without_labels = projections.layout("pca", mat, tracks, self.cache_dir, compute_clusters=False)
        self.assertNotIn("labels", without_labels)

        with_labels = projections.layout("pca", mat, tracks, self.cache_dir)
        self.assertIn("labels", with_labels)
        self.assertEqual(len(with_labels["labels"]), n)
        unique_labels = set(with_labels["labels"])
        self.assertEqual(unique_labels, set(range(len(unique_labels))))

        pca_files = list(self.cache_dir.glob("projection_v2_pca_*.json"))
        self.assertEqual(len(pca_files), 2)

    def test_compute_clusters_false_on_local_layout_fallback(self):
        tracks = _make_tracks(5)
        constant = np.ones((5, 4), dtype=np.float32)

        no_clusters = projections.layout("pca", constant, tracks, self.cache_dir, compute_clusters=False)
        self.assertEqual(no_clusters["method"], "local")
        self.assertNotIn("labels", no_clusters)

        with_clusters = projections.layout("pca", constant, tracks, self.cache_dir, compute_clusters=True)
        self.assertEqual(with_clusters["method"], "local")
        self.assertEqual(with_clusters["labels"], [0] * 5)

    def test_cache_key_distinguishes_shape_and_dtype_with_identical_bytes(self):
        n = 12
        tracks = _make_tracks(n)
        # Construct float64 values in a safe finite range, then view the exact same bytes as float32
        # with twice as many columns. Both arrays have identical raw bytes and track IDs,
        # differing only in shape and dtype.
        mat_f64 = np.linspace(1.0, 2.0, n * 2, dtype=np.float64).reshape(n, 2)
        mat_f32_view = mat_f64.view(np.float32).reshape(n, 4)
        self.assertEqual(mat_f64.tobytes(), mat_f32_view.tobytes())
        self.assertTrue(np.isfinite(mat_f32_view).all())

        projections.layout("pca", mat_f64, tracks, self.cache_dir, compute_clusters=False)
        projections.layout("pca", mat_f32_view, tracks, self.cache_dir, compute_clusters=False)

        pca_files = list(self.cache_dir.glob("projection_v2_pca_*.json"))
        self.assertEqual(len(pca_files), 2)

        # Also check same shape with different dtype (float32 vs float64).
        mat_f32_same_shape = mat_f64.astype(np.float32)
        projections.layout("pca", mat_f32_same_shape, tracks, self.cache_dir, compute_clusters=False)
        pca_files = list(self.cache_dir.glob("projection_v2_pca_*.json"))
        self.assertEqual(len(pca_files), 3)

    def test_cache_pruning_keeps_only_latest_n_per_method_prefix(self):
        n = 12
        tracks = _make_tracks(n)
        keep = projections.MAX_CACHE_FILES_PER_PREFIX
        self.assertGreaterEqual(keep, 2)
        self.assertLessEqual(keep, 3)

        # Create a cache file under a different method prefix to verify pruning is prefix-scoped.
        ica_mat = _make_matrix(n, 6, seed=101)
        projections.layout("ica", ica_mat, tracks, self.cache_dir, compute_clusters=False)
        ica_files_before = sorted(p.name for p in self.cache_dir.glob("projection_v2_ica_*.json"))
        self.assertEqual(len(ica_files_before), 1)

        written_order: list[str] = []
        base_ts = time.time() - 100.0
        for step in range(keep + 3):
            mat = _make_matrix(n, 6, seed=200 + step)
            projections.layout("pca", mat, tracks, self.cache_dir, compute_clusters=False)
            current = sorted(self.cache_dir.glob("projection_v2_pca_*.json"))
            self.assertLessEqual(len(current), keep)

            # Identify the newly created file and stamp an increasing mtime so ordering is deterministic.
            new_files = [p for p in current if p.name not in written_order]
            self.assertEqual(len(new_files), 1)
            newest = new_files[0]
            written_order.append(newest.name)
            ts = base_ts + step * 5.0
            os.utime(newest, (ts, ts))

        remaining_pca = {p.name for p in self.cache_dir.glob("projection_v2_pca_*.json")}
        self.assertEqual(remaining_pca, set(written_order[-keep:]))

        # Unrelated method prefix files must not be pruned.
        ica_files_after = sorted(p.name for p in self.cache_dir.glob("projection_v2_ica_*.json"))
        self.assertEqual(ica_files_after, ica_files_before)


class SpectrumAvailableIdsCacheTests(unittest.TestCase):
    def setUp(self):
        spectrum.invalidate_available_ids_cache()
        self.addCleanup(spectrum.invalidate_available_ids_cache)
        self.tmp = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.music_dir = self.tmp / "music"
        self.music_dir.mkdir()
        self.spectra_dir = self.tmp / "spectra"
        self.spectra_dir.mkdir()

        self.audio_files: dict[int, Path] = {}
        self.tracks: list[dict] = []
        self.id_to_idx: dict[int, int] = {}
        for idx, tid in enumerate((1, 2, 3)):
            audio = self.music_dir / f"track_{tid}.flac"
            audio.write_bytes(f"audio-content-{tid}".encode("utf-8"))
            self.audio_files[tid] = audio
            self.tracks.append({
                "id": tid,
                "idx": idx,
                "file_path": str(audio),
                "duration_sec": 180.0 + tid,
            })
            self.id_to_idx[tid] = idx

    def _write_matching_png(self, tid: int) -> Path:
        target = spectrum.thumbnail_path(tid, self.audio_files[tid], self.spectra_dir)
        target.write_bytes(b"\x89PNG\r\n\x1a\n")
        return target

    def test_available_ids_caches_and_skips_audio_stat_on_hit(self):
        for tid in (1, 2, 3):
            self._write_matching_png(tid)

        first = spectrum.available_ids(self.spectra_dir, self.tracks, self.id_to_idx)
        self.assertEqual(first, [1, 2, 3])

        # Mutating the returned list must not affect cached entries.
        first.append(999)

        audio_paths = {os.path.realpath(p) for p in self.audio_files.values()}
        statted_audio: list[Path] = []
        real_stat = Path.stat

        def counting_stat(path_self: Path, *args, **kwargs):
            if os.path.realpath(str(path_self)) in audio_paths:
                statted_audio.append(path_self)
            return real_stat(path_self, *args, **kwargs)

        with patch.object(Path, "stat", autospec=True, side_effect=counting_stat):
            second = spectrum.available_ids(self.spectra_dir, self.tracks, self.id_to_idx)
            third = spectrum.available_ids(self.spectra_dir, self.tracks, self.id_to_idx)

        self.assertEqual(second, [1, 2, 3])
        self.assertEqual(third, [1, 2, 3])
        self.assertEqual(statted_audio, [])

    def test_settled_cache_avoids_scandir_and_audio_stat(self):
        self._write_matching_png(1)
        self._write_matching_png(3)
        old_ts = time.time() - 10.0
        os.utime(self.spectra_dir, (old_ts, old_ts))

        first = spectrum.available_ids(self.spectra_dir, self.tracks, self.id_to_idx)
        self.assertEqual(first, [1, 3])

        audio_paths = {os.path.realpath(p) for p in self.audio_files.values()}
        real_stat = Path.stat

        def fail_on_audio_stat(path_self: Path, *args, **kwargs):
            if os.path.realpath(str(path_self)) in audio_paths:
                raise AssertionError(f"Audio file must not be statted on settled cache hit: {path_self}")
            return real_stat(path_self, *args, **kwargs)

        with patch.object(Path, "stat", autospec=True, side_effect=fail_on_audio_stat), patch.object(
            os, "scandir", side_effect=AssertionError("os.scandir must not be called on settled cache hit")
        ):
            second = spectrum.available_ids(self.spectra_dir, self.tracks, self.id_to_idx)

        self.assertEqual(second, [1, 3])

    def test_invalidates_when_png_written_or_deleted_immediately(self):
        png1 = self._write_matching_png(1)
        self.assertEqual(spectrum.available_ids(self.spectra_dir, self.tracks, self.id_to_idx), [1])

        # Write a new PNG immediately (potentially within the same OS mtime tick).
        png2 = self._write_matching_png(2)
        self.assertEqual(spectrum.available_ids(self.spectra_dir, self.tracks, self.id_to_idx), [1, 2])

        # Delete an existing PNG immediately.
        png1.unlink()
        self.assertEqual(spectrum.available_ids(self.spectra_dir, self.tracks, self.id_to_idx), [2])

        # Delete the last PNG.
        png2.unlink()
        self.assertEqual(spectrum.available_ids(self.spectra_dir, self.tracks, self.id_to_idx), [])

    def test_invalidates_settled_cache_when_png_added_or_deleted(self):
        png1 = self._write_matching_png(1)
        old_ts = time.time() - 10.0
        os.utime(self.spectra_dir, (old_ts, old_ts))
        self.assertEqual(spectrum.available_ids(self.spectra_dir, self.tracks, self.id_to_idx), [1])

        # Adding a PNG updates dir mtime_ns away from the backdated settled mtime.
        self._write_matching_png(2)
        self.assertEqual(spectrum.available_ids(self.spectra_dir, self.tracks, self.id_to_idx), [1, 2])

        # Settle again, then delete png1.
        os.utime(self.spectra_dir, (old_ts, old_ts))
        self.assertEqual(spectrum.available_ids(self.spectra_dir, self.tracks, self.id_to_idx), [1, 2])
        png1.unlink()
        self.assertEqual(spectrum.available_ids(self.spectra_dir, self.tracks, self.id_to_idx), [2])

    def test_invalidates_when_prepare_thumbnail_writes_new_png(self):
        self._write_matching_png(1)
        self.assertEqual(spectrum.available_ids(self.spectra_dir, self.tracks, self.id_to_idx), [1])

        fake_alpha = np.full((spectrum.BANDS, spectrum.COLUMNS), 128, dtype=np.uint8)
        with patch.object(spectrum, "_decode", return_value=fake_alpha):
            out = spectrum.prepare_thumbnail(2, self.audio_files[2], self.spectra_dir)
        self.assertTrue(out.is_file())

        self.assertEqual(spectrum.available_ids(self.spectra_dir, self.tracks, self.id_to_idx), [1, 2])

    def test_invalidates_when_tracks_or_metadata_change(self):
        self._write_matching_png(1)
        self._write_matching_png(2)
        self.assertEqual(spectrum.available_ids(self.spectra_dir, self.tracks, self.id_to_idx), [1, 2])

        # Removing track 2 from the snapshot invalidates cache.
        subset_tracks = [dict(self.tracks[0])]
        subset_idx = {1: 0}
        self.assertEqual(spectrum.available_ids(self.spectra_dir, subset_tracks, subset_idx), [1])

        # Pointing track 1 at a different file path invalidates cache and fails hash validation.
        moved_tracks = [dict(self.tracks[0], file_path=str(self.audio_files[2]))]
        self.assertEqual(spectrum.available_ids(self.spectra_dir, moved_tracks, {1: 0}), [])

    def test_missing_or_removed_cache_dir_returns_empty_and_recovers(self):
        missing = self.tmp / "nonexistent_spectra"
        self.assertEqual(spectrum.available_ids(missing, self.tracks, self.id_to_idx), [])

        missing.mkdir()
        target = spectrum.thumbnail_path(1, self.audio_files[1], missing)
        target.write_bytes(b"\x89PNG\r\n\x1a\n")
        self.assertEqual(spectrum.available_ids(missing, self.tracks, self.id_to_idx), [1])

        target.unlink()
        missing.rmdir()
        self.assertEqual(spectrum.available_ids(missing, self.tracks, self.id_to_idx), [])

    def test_concurrent_reads_and_prepare_thumbnail_are_thread_safe(self):
        self._write_matching_png(1)
        fake_alpha = np.full((spectrum.BANDS, spectrum.COLUMNS), 64, dtype=np.uint8)
        errors: list[BaseException] = []
        stop = threading.Event()

        def reader():
            try:
                while not stop.is_set():
                    ids = spectrum.available_ids(self.spectra_dir, self.tracks, self.id_to_idx)
                    self.assertTrue(set(ids).issubset({1, 2, 3}))
                    self.assertIn(1, ids)
            except BaseException as exc:  # pragma: no cover - captured for assertion
                errors.append(exc)

        with patch.object(spectrum, "_decode", return_value=fake_alpha):
            with ThreadPoolExecutor(max_workers=4) as pool:
                futures = [pool.submit(reader) for _ in range(3)]
                spectrum.prepare_thumbnail(2, self.audio_files[2], self.spectra_dir)
                spectrum.prepare_thumbnail(3, self.audio_files[3], self.spectra_dir)
                stop.set()
                for fut in futures:
                    fut.result()

        self.assertEqual(errors, [])
        self.assertEqual(spectrum.available_ids(self.spectra_dir, self.tracks, self.id_to_idx), [1, 2, 3])


if __name__ == "__main__":
    unittest.main()
