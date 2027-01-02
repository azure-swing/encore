"""Isolated offline unit tests for MusicEngine matrix caches and lazy crate feature fetches."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
import hashlib
import json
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

from db import get_connection, init_db, save_decision_result, utc_now_iso  # noqa: E402
from taxonomy_adapter import QuestionMeta  # noqa: E402
from viewer import crate as crate_mod  # noqa: E402
from viewer import engine as engine_mod  # noqa: E402
from viewer.engine import IMAGE_MEAN_MODEL, MusicEngine, _row_normalize  # noqa: E402
from viewer.i18n import language  # noqa: E402


def _make_meta(qid: str, qtype: str, name: str, category: str) -> QuestionMeta:
    return QuestionMeta(
        question_id=qid,
        question_type=qtype,
        name=name,
        category=category,
        desc=name,
        meta_json=json.dumps({"id": qid, "name": name, "category": category}),
    )


def _base_metas() -> dict[str, QuestionMeta]:
    items = [
        _make_meta("energy_intensity", "score", "Energy / 能量强度", "base"),
        _make_meta("emotional_valence", "score", "Valence / 情绪明暗", "base"),
        _make_meta("danceability_groove", "score", "Groove / 律动感", "base"),
        _make_meta("electronic_ratio", "score", "Electronic / 电子感", "base"),
        _make_meta("melodic_prominence", "score", "Melody / 旋律性", "base"),
        _make_meta("scene_night_drive", "score", "Night Drive / 夜车兜风", "scene"),
        _make_meta("axis_valence", "score", "Valence Axis / 幽暗—明亮", "mood_axis"),
        _make_meta("axis_tension", "score", "Tension Axis / 松弛—紧绷", "mood_axis"),
        _make_meta("axis_warmth", "score", "Warmth Axis / 清冷—温暖", "mood_axis"),
        _make_meta("axis_scale", "score", "Scale Axis / 私密—宏大", "mood_axis"),
        _make_meta("axis_tone", "score", "Tone Axis / 庄严—俏皮", "mood_axis"),
        _make_meta("mood_euphoric", "noul", "Euphoric / 狂喜释放", "mood_tag"),
        _make_meta("inst_piano", "noul", "Piano / 钢琴", "instruments_timbres"),
        _make_meta("genre_synthpop", "noul", "Synthpop / 合成器流行", "electronic_dance_internet"),
        _make_meta("vocal_language", "choice", "Vocal Language / 演唱语言", "choice"),
    ]
    return {m.question_id: m for m in items}


def _insert_track(
    db_path: Path,
    *,
    file_name: str,
    title: str,
    artist: str,
    album: str = "Test Album",
    duration_sec: float = 200.0,
    bpm: float | None = 120.0,
) -> int:
    now = utc_now_iso()
    digest = hashlib.sha256(file_name.encode("utf-8")).hexdigest()
    conn = get_connection(db_path)
    try:
        cur = conn.execute(
            """
            INSERT INTO tracks (
                file_path, file_name, rel_dir, ext, file_size, file_mtime, file_sha256,
                title, artist, album, duration_sec, dedup_key, is_duplicate,
                status, bpm, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'pending', ?, ?, ?)
            """,
            (
                f"/music/{file_name}",
                file_name,
                "",
                ".flac",
                1024,
                1700000000.0,
                digest,
                title,
                artist,
                album,
                duration_sec,
                f"{artist.lower()}|{title.lower()}",
                bpm,
                now,
                now,
            ),
        )
        conn.commit()
        return int(cur.lastrowid)
    finally:
        conn.close()


def _tag_track(db_path: Path, track_id: int, idx: int) -> None:
    answers: dict[str, dict] = {
        "energy_intensity": {"type": "score", "score": 1.5 + (idx % 4) * 0.9, "confidence": 0.9},
        "emotional_valence": {"type": "score", "score": 1.2 + (idx % 5) * 0.8, "confidence": 0.9},
        "danceability_groove": {"type": "score", "score": 2.0 + (idx % 3) * 1.0, "confidence": 0.9},
        "electronic_ratio": {"type": "score", "score": 1.0 + (idx % 4) * 1.1, "confidence": 0.9},
        "melodic_prominence": {"type": "score", "score": 3.0 + (idx % 3) * 0.5, "confidence": 0.9},
        "scene_night_drive": {"type": "score", "score": 2.5 + (idx % 3) * 0.8, "confidence": 0.9},
        "axis_valence": {"type": "score", "score": 0.8 + (idx % 5) * 0.95, "confidence": 0.9},
        "axis_tension": {"type": "score", "score": 1.0 + (idx % 4) * 1.0, "confidence": 0.9},
        "axis_warmth": {"type": "score", "score": 1.5 + (idx % 3) * 1.2, "confidence": 0.9},
        "axis_scale": {"type": "score", "score": 1.0 + (idx % 5) * 0.85, "confidence": 0.9},
        "axis_tone": {"type": "score", "score": 2.0 + (idx % 3) * 0.8, "confidence": 0.9},
        "mood_euphoric": {"type": "noul", "noul": 0.2 + (idx % 4) * 0.2, "confidence": 0.9},
        "inst_piano": {"type": "noul", "noul": 0.85 if idx % 2 == 0 else 0.15, "confidence": 0.9},
        "genre_synthpop": {"type": "noul", "noul": 0.80 if idx % 2 == 1 else 0.20, "confidence": 0.9},
        "vocal_language": {"type": "choice", "choice": "english" if idx % 2 == 0 else "japanese", "confidence": 0.9},
    }
    save_decision_result(
        db_path=db_path,
        track_id=track_id,
        model="gemini-decision-2",
        audio_bytes_sent=1000,
        response={"answers": answers, "usage": {"input_tokens": 10, "total_tokens": 20}},
        bpm=100.0 + idx * 8.0,
        tag_version="1.6.0",
    )


def _insert_embedding(
    db_path: Path,
    track_id: int,
    vec: np.ndarray,
    *,
    model: str = IMAGE_MEAN_MODEL,
) -> None:
    arr = np.asarray(vec, dtype=np.float32)
    raw_norm = float(np.linalg.norm(arr))
    unit = arr / raw_norm
    now = utc_now_iso()
    conn = get_connection(db_path)
    try:
        conn.execute(
            """
            INSERT INTO track_embeddings (
                track_id, model, dimensions, segment_mode, segment_start_sec,
                segment_duration_sec, chunk_count, vector_blob, l2_norm, raw_norm,
                prompt_tokens, audio_bytes_sent, status, created_at, updated_at
            ) VALUES (?, ?, ?, 'center', 30.0, 60.0, 1, ?, 1.0, ?, 10, 1000, 'done', ?, ?)
            """,
            (track_id, model, int(unit.shape[0]), unit.tobytes(), raw_norm, now, now),
        )
        conn.commit()
    finally:
        conn.close()


def _localized_view(eng: MusicEngine, locale: str) -> MusicEngine:
    token = language.set(locale)
    try:
        return eng.localized()
    finally:
        language.reset(token)


def _build_engine(
    root: Path,
    *,
    total_tracks: int = 6,
    embedded_tracks: int = 4,
    dim: int = 3072,
    identical_embeddings: bool = False,
) -> tuple[MusicEngine, list[int]]:
    db_path = root / "music_tags.db"
    cache_dir = root / "cache"
    init_db(db_path, _base_metas())
    rng = np.random.default_rng(2026)
    shared_vec = rng.standard_normal(dim).astype(np.float32)

    tids: list[int] = []
    for idx in range(total_tracks):
        tid = _insert_track(
            db_path,
            file_name=f"track_{idx:02d}.flac",
            title=f"Track {idx}",
            artist=f"Artist {idx}",
            album=f"Album {idx % 2}",
            bpm=96.0 + idx * 9.0,
        )
        tids.append(tid)
        _tag_track(db_path, tid, idx)
        if idx < embedded_tracks:
            vec = shared_vec if identical_embeddings else rng.standard_normal(dim).astype(np.float32)
            _insert_embedding(db_path, tid, vec)

    eng = MusicEngine(db_path=db_path, cache_dir=cache_dir)
    return eng, tids


class EngineMatrixCacheTests(unittest.TestCase):
    def test_projection_feature_matrix_cached_and_shared_across_locales(self):
        with tempfile.TemporaryDirectory() as tmp:
            eng, _ = _build_engine(Path(tmp), total_tracks=6, embedded_tracks=3, dim=64)
            self.assertGreater(eng.emb_count, 0)
            self.assertLess(eng.emb_count, eng.n)

            m1 = eng._projection_feature_matrix()
            m2 = eng._projection_feature_matrix()
            self.assertIs(m1, m2)

            expected = _row_normalize(np.hstack([eng.emb_mat * 0.75, eng._tag_projection * 0.65]))
            np.testing.assert_allclose(m1, expected, rtol=1e-6, atol=1e-6)

            view_en = _localized_view(eng, "en")
            view_ja = _localized_view(eng, "ja")
            self.assertIsNot(view_en, eng)
            self.assertIsNot(view_ja, eng)
            self.assertIs(view_en._projection_feature_matrix(), m1)
            self.assertIs(view_ja._projection_feature_matrix(), m1)

    def test_projection_feature_matrix_thread_safe_lazy_init(self):
        with tempfile.TemporaryDirectory() as tmp:
            eng, _ = _build_engine(Path(tmp), total_tracks=6, embedded_tracks=3, dim=64)
            view_en = _localized_view(eng, "en")
            view_ja = _localized_view(eng, "ja")

            # Reset shared cache to exercise concurrent lazy initialization across views.
            eng._proj_feat_state[0] = None

            call_count = 0
            count_lock = threading.Lock()
            orig_row_normalize = engine_mod._row_normalize

            def counting_row_normalize(mat: np.ndarray) -> np.ndarray:
                nonlocal call_count
                with count_lock:
                    call_count += 1
                time.sleep(0.02)
                return orig_row_normalize(mat)

            targets = [eng, view_en, view_ja, eng, view_en, view_ja, eng, view_en]
            barrier = threading.Barrier(len(targets))

            def worker(target: MusicEngine) -> np.ndarray:
                barrier.wait()
                return target._projection_feature_matrix()

            with patch.object(engine_mod, "_row_normalize", side_effect=counting_row_normalize):
                with ThreadPoolExecutor(max_workers=len(targets)) as pool:
                    results = list(pool.map(worker, targets))

            self.assertEqual(call_count, 1)
            first = results[0]
            for mat in results[1:]:
                self.assertIs(mat, first)
            self.assertIs(eng._projection_feature_matrix(), first)
            self.assertIs(view_en._projection_feature_matrix(), first)
            self.assertIs(view_ja._projection_feature_matrix(), first)

    def test_emb_centered_thread_safe_lazy_init_and_shared_across_locales(self):
        with tempfile.TemporaryDirectory() as tmp:
            eng, _ = _build_engine(Path(tmp), total_tracks=6, embedded_tracks=4, dim=3072)
            self.assertIsNotNone(eng.image_mean)
            self.assertIsNone(eng.emb_centered)

            # Create localized views before emb_centered is initialized.
            view_en = _localized_view(eng, "en")
            view_ja = _localized_view(eng, "ja")
            self.assertIsNone(view_en.emb_centered)
            self.assertIsNone(view_ja.emb_centered)

            rng = np.random.default_rng(7)
            query = rng.standard_normal(3072).astype(np.float32)

            # Text mode must not allocate emb_centered.
            eng.embedding_scores(query, mode="text")
            self.assertIsNone(eng.emb_centered)

            zeros_calls = 0
            count_lock = threading.Lock()
            orig_zeros_like = np.zeros_like

            def counting_zeros_like(arr, *args, **kwargs):
                nonlocal zeros_calls
                with count_lock:
                    zeros_calls += 1
                time.sleep(0.02)
                return orig_zeros_like(arr, *args, **kwargs)

            targets = [eng, view_en, view_ja, eng, view_en, view_ja, eng, view_en]
            barrier = threading.Barrier(len(targets))

            def worker(target: MusicEngine):
                barrier.wait()
                sims, pool_n = target.embedding_scores(query, mode="image")
                return target.emb_centered, sims, pool_n

            with patch.object(engine_mod.np, "zeros_like", side_effect=counting_zeros_like):
                with ThreadPoolExecutor(max_workers=len(targets)) as pool:
                    results = list(pool.map(worker, targets))

            self.assertEqual(zeros_calls, 1)
            centered = eng.emb_centered
            self.assertIsNotNone(centered)
            self.assertIs(view_en.emb_centered, centered)
            self.assertIs(view_ja.emb_centered, centered)

            ref_sims = results[0][1]
            for mat, sims, pool_n in results:
                self.assertIs(mat, centered)
                self.assertEqual(pool_n, eng.emb_count)
                np.testing.assert_allclose(sims, ref_sims, rtol=1e-6, atol=1e-6)

            # Verify centered matrix structure: unit-norm on embedded rows, zero on non-embedded rows.
            emb_norms = np.linalg.norm(centered[eng.has_emb_mask], axis=1)
            np.testing.assert_allclose(emb_norms, np.ones_like(emb_norms), rtol=1e-5, atol=1e-5)
            self.assertTrue(np.all(centered[~eng.has_emb_mask] == 0.0))

    def test_emb_centered_full_coverage_and_degenerate_caching(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            # Full-coverage library: emb_count == n
            eng_full, _ = _build_engine(root / "full", total_tracks=4, embedded_tracks=4, dim=3072)
            view_en = _localized_view(eng_full, "en")
            self.assertIsNone(eng_full.emb_centered)
            self.assertTrue(view_en.has_modality_centroid("image"))
            self.assertIsNotNone(eng_full.emb_centered)
            self.assertIs(eng_full.emb_centered, view_en.emb_centered)

            # Degenerate library: identical embeddings (power-of-two count so float32 mean is exact)
            # -> zero centered norms -> cached as unavailable
            eng_deg, _ = _build_engine(
                root / "deg",
                total_tracks=4,
                embedded_tracks=2,
                dim=3072,
                identical_embeddings=True,
            )
            view_deg_en = _localized_view(eng_deg, "en")
            norm_calls = 0
            orig_norm = np.linalg.norm

            def counting_norm(*args, **kwargs):
                nonlocal norm_calls
                norm_calls += 1
                return orig_norm(*args, **kwargs)

            with patch.object(engine_mod.np.linalg, "norm", side_effect=counting_norm):
                self.assertFalse(eng_deg.has_modality_centroid("image"))
                self.assertFalse(view_deg_en.has_modality_centroid("image"))
                self.assertFalse(eng_deg.has_modality_centroid("image"))

            self.assertEqual(norm_calls, 1)
            self.assertIsNone(eng_deg.emb_centered)
            self.assertIsNone(view_deg_en.emb_centered)


class CrateLazyFeatureSpaceTests(unittest.TestCase):
    def test_crate_non_feature_shelves_skip_projection_feature_matrix(self):
        with tempfile.TemporaryDirectory() as tmp:
            eng, tids = _build_engine(Path(tmp), total_tracks=8, embedded_tracks=4, dim=64)
            notes_map = {
                tids[0]: {"favorite": True, "important": False, "note": "great", "updated_at": "2026-01-02T00:00:00Z"},
                tids[2]: {"favorite": True, "important": True, "note": "", "updated_at": "2026-01-01T00:00:00Z"},
            }
            playlists = [
                {
                    "id": 1,
                    "name": "Night Mix",
                    "matched_count": 3,
                    "track_ids": [tids[0], tids[1], tids[3]],
                }
            ]

            multi_cluster = max(eng.clusters, key=lambda c: c["sound_count"])
            self.assertGreaterEqual(multi_cluster["sound_count"], 2)
            cid = str(multi_cluster["id"])

            with patch.object(
                eng,
                "_projection_feature_matrix",
                wraps=eng._projection_feature_matrix,
            ) as spy:
                # 1. Default 'all' shelf (first page and paginated page)
                res_all = crate_mod.build_crate_payload(
                    eng, notes_map=notes_map, playlists=playlists, shelf="all", seed="424242", offset=0, limit=4
                )
                self.assertEqual(res_all["shelf"], "all")
                self.assertEqual(len(res_all["records"]), 4)
                self.assertEqual(res_all["total_in_shelf"], eng.n)

                res_page2 = crate_mod.build_crate_payload(
                    eng, notes_map=notes_map, playlists=playlists, shelf="all", seed="424242", offset=4, limit=4
                )
                self.assertEqual(len(res_page2["records"]), 4)
                self.assertIsNone(res_page2["summary"])

                # 2. Favorites shelf
                res_fav = crate_mod.build_crate_payload(
                    eng, notes_map=notes_map, playlists=playlists, shelf="favorites", seed="424242"
                )
                self.assertEqual(res_fav["shelf"], "favorites")
                self.assertEqual(res_fav["total_in_shelf"], 2)
                self.assertEqual({r["id"] for r in res_fav["records"]}, {tids[0], tids[2]})

                # 3. Playlist shelf
                res_pl = crate_mod.build_crate_payload(
                    eng, notes_map=notes_map, playlists=playlists, shelf="playlist", shelf_id="1", seed="424242"
                )
                self.assertEqual(res_pl["shelf"], "playlist")
                self.assertEqual(res_pl["total_in_shelf"], 3)

                # 4. Seeded cluster shelf (shuffles members without feature-space centroid sort)
                res_cluster_seeded = crate_mod.build_crate_payload(
                    eng, notes_map=notes_map, playlists=playlists, shelf="cluster", shelf_id=cid, seed="424242"
                )
                self.assertEqual(res_cluster_seeded["total_in_shelf"], multi_cluster["sound_count"])

                self.assertEqual(spy.call_count, 0)

                # 5. Curated shelf MUST still work accurately and fetch feature space
                res_curated = crate_mod.build_crate_payload(
                    eng, notes_map=notes_map, playlists=playlists, shelf="curated", seed="424242"
                )
                self.assertEqual(res_curated["shelf"], "curated")
                self.assertGreater(len(res_curated["records"]), 0)
                self.assertEqual(res_curated["records"][0]["curation"]["role"], "anchor")
                self.assertEqual(spy.call_count, 1)

                # 6. Unseeded cluster shelf sorts members by centroid similarity in feature space
                spy.reset_mock()
                res_cluster = crate_mod.build_crate_payload(
                    eng, notes_map=notes_map, playlists=playlists, shelf="cluster", shelf_id=cid, seed=None
                )
                self.assertEqual(spy.call_count, 1)
                self.assertEqual(res_cluster["total_in_shelf"], multi_cluster["sound_count"])

                # Verify centroid-similarity ordering matches expected order
                members = [
                    i for i, t in enumerate(eng.tracks)
                    if t["cluster_id"] == multi_cluster["id"] and (t["has_tags"] or t["has_embedding"])
                ]
                feat = eng._projection_feature_matrix()
                sub = feat[members]
                cvec = sub.mean(axis=0)
                expected_ids = [
                    eng.tracks[members[int(k)]]["id"]
                    for k in np.argsort(-(sub @ (cvec / float(np.linalg.norm(cvec)))))
                ]
                actual_ids = [r["id"] for r in res_cluster["records"]]
                self.assertEqual(actual_ids, expected_ids)


if __name__ == "__main__":
    unittest.main()
