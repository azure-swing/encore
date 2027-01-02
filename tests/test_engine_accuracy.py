"""Isolated offline unit tests for retrieval accuracy, NaN guards, portrait/contrast fixes, and crate curation."""
from __future__ import annotations

import hashlib
import json
import os
import struct
import sys
import tempfile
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
from viewer.engine import IMAGE_MEAN_MODEL, MusicEngine  # noqa: E402
from viewer.i18n import msg  # noqa: E402


def _make_meta(qid: str, qtype: str, name: str, category: str) -> QuestionMeta:
    return QuestionMeta(
        question_id=qid,
        question_type=qtype,
        name=name,
        category=category,
        desc=name,
        meta_json=json.dumps({"id": qid, "name": name, "category": category}),
    )


def _full_metas() -> dict[str, QuestionMeta]:
    items = [
        # Base scores
        _make_meta("energy_intensity", "score", "Energy / 能量强度", "base"),
        _make_meta("emotional_valence", "score", "Valence / 情绪明暗", "base"),
        _make_meta("danceability_groove", "score", "Groove / 律动感", "base"),
        _make_meta("electronic_ratio", "score", "Electronic / 电子感", "base"),
        _make_meta("melodic_prominence", "score", "Melody / 旋律性", "base"),
        _make_meta("vintage_texture", "score", "Vintage / 复古质感", "base"),
        # Scene scores
        _make_meta("scene_night_drive", "score", "Night Drive / 夜车兜风", "scene"),
        _make_meta("scene_sleep_relax", "score", "Sleep Relax / 助眠放松", "scene"),
        # v1.6 mood axes
        _make_meta("axis_valence", "score", "Valence Axis / 幽暗—明亮", "mood_axis"),
        _make_meta("axis_tension", "score", "Tension Axis / 松弛—紧绷", "mood_axis"),
        _make_meta("axis_warmth", "score", "Warmth Axis / 清冷—温暖", "mood_axis"),
        _make_meta("axis_scale", "score", "Scale Axis / 私密—宏大", "mood_axis"),
        _make_meta("axis_tone", "score", "Tone Axis / 庄严—俏皮", "mood_axis"),
        # Legacy v1.5 mood scores
        _make_meta("mood_happy_sunny", "score", "Happy Sunny / 明快阳光", "mood"),
        _make_meta("mood_melancholic", "score", "Melancholic / 忧郁伤感", "mood"),
        _make_meta("mood_dramatic", "score", "Dramatic / 戏剧张力", "mood"),
        # Noul tags
        _make_meta("mood_theatrical", "noul", "Theatrical / 剧场感", "mood_tag"),
        _make_meta("mood_euphoric", "noul", "Euphoric / 狂喜释放", "mood_tag"),
        _make_meta("inst_piano", "noul", "Piano / 钢琴", "instruments_timbres"),
        _make_meta("inst_sitar", "noul", "Sitar / 西塔琴", "instruments_timbres"),
        _make_meta("inst_synth", "noul", "Synth / 合成器", "instruments_timbres"),
        _make_meta("genre_synthpop", "noul", "Synthpop / 合成器流行", "electronic_dance_internet"),
        _make_meta("genre_jazz", "noul", "Jazz / 爵士", "jazz_funk_soul_hiphop"),
        # Choice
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


def _tag_track(
    db_path: Path,
    track_id: int,
    *,
    scores: dict[str, float],
    nouls: dict[str, float] | None = None,
    choices: dict[str, str] | None = None,
    bpm: float | None = 120.0,
    tag_version: str = "1.6.0",
) -> None:
    answers: dict[str, dict] = {}
    for qid, val in scores.items():
        answers[qid] = {"type": "score", "score": val, "confidence": 0.9}
    for qid, prob in (nouls or {}).items():
        answers[qid] = {"type": "noul", "noul": prob, "confidence": 0.9}
    for qid, ch in (choices or {}).items():
        answers[qid] = {"type": "choice", "choice": ch, "confidence": 0.9}
    save_decision_result(
        db_path=db_path,
        track_id=track_id,
        model="gemini-decision-2",
        audio_bytes_sent=1000,
        response={"answers": answers, "usage": {"input_tokens": 10, "total_tokens": 20}},
        bpm=bpm,
        tag_version=tag_version,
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


class ConditionMaskAndQueryTests(unittest.TestCase):
    def test_unknown_ids_return_empty_and_present_masking_and_cluster_mask(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            db_path = root / "music_tags.db"
            init_db(db_path, _full_metas())

            # Track 1: v1.6 with explicit axis_valence=0.0 and inst_sitar=0.10
            t1 = _insert_track(db_path, file_name="t1.flac", title="Zero Axis", artist="A1")
            _tag_track(
                db_path,
                t1,
                scores={"energy_intensity": 3.0, "emotional_valence": 2.0, "axis_valence": 0.0},
                nouls={"inst_piano": 0.85, "inst_sitar": 0.10},
            )
            # Track 2: v1.5 tagged WITHOUT axis_valence and WITHOUT inst_sitar
            t2 = _insert_track(db_path, file_name="t2.flac", title="Legacy Track", artist="A2")
            _tag_track(
                db_path,
                t2,
                scores={"energy_intensity": 4.0, "emotional_valence": 3.5, "mood_happy_sunny": 4.2},
                nouls={"inst_piano": 0.70},
                tag_version="1.5.0",
            )
            # Track 3: completely untagged and unembedded (defaults to cluster_id == 0)
            t3 = _insert_track(db_path, file_name="t3.flac", title="Bare File", artist="A3")

            eng = MusicEngine(db_path=db_path, cache_dir=root / "cache")

            # Unknown score / tag IDs must return 0 matches, never all tagged tracks.
            res_unknown_score = eng.query_tracks([{"type": "score", "id": "does_not_exist", "min": 0, "max": 5}])
            self.assertEqual(res_unknown_score["total"], 0)

            res_unknown_tag = eng.query_tracks([{"type": "tag", "id": "does_not_exist"}])
            self.assertEqual(res_unknown_tag["total"], 0)

            res_unknown_tag_neg = eng.query_tracks([{"type": "tag", "id": "does_not_exist", "negate": True}])
            self.assertEqual(res_unknown_tag_neg["total"], 0)

            res_non_str_id = eng.query_tracks([{"type": "score", "id": ["bad"], "min": 0, "max": 5}])
            self.assertEqual(res_non_str_id["total"], 0)

            # score_present masking: t1 has real 0.0, t2 lacks axis_valence (raw 0.0 in score_mat)
            res_axis = eng.query_tracks([{"type": "score", "id": "axis_valence", "min": 0, "max": 1}])
            self.assertEqual([item["id"] for item in res_axis["items"]], [t1])

            # noul_present masking: negate tag must NOT match t2 where inst_sitar was absent
            res_neg_sitar = eng.query_tracks([{"type": "tag", "id": "inst_sitar", "negate": True}])
            self.assertEqual([item["id"] for item in res_neg_sitar["items"]], [t1])

            # cluster condition must mask with (has_tags | has_emb_mask) so untagged/unembedded t3 is excluded
            t3_idx = eng.id_to_idx[t3]
            t3_cluster = int(eng.cluster_ids[t3_idx])
            res_cluster_t3 = eng.query_tracks([{"type": "cluster", "cluster_id": t3_cluster}])
            matched_ids = {item["id"] for item in res_cluster_t3["items"]}
            self.assertNotIn(t3, matched_ids)
            self.assertTrue(matched_ids.issubset({t1, t2}))
            # Also explicitly verify cluster 0 never includes t3 even if forced to 0
            eng.cluster_ids[t3_idx] = 0
            res_cluster0 = eng.query_tracks([{"type": "cluster", "cluster_id": 0}])
            self.assertNotIn(t3, {item["id"] for item in res_cluster0["items"]})

    def test_tag_cutoff_modes_and_malformed_numeric_coercion(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            db_path = root / "music_tags.db"
            init_db(db_path, _full_metas())

            probs = [0.20, 0.40, 0.49, 0.52, 0.66, 0.85]
            tids: list[int] = []
            for idx, prob in enumerate(probs):
                tid = _insert_track(db_path, file_name=f"p{idx}.flac", title=f"P{idx}", artist=f"Art{idx}", bpm=100.0 + idx * 10)
                _tag_track(
                    db_path,
                    tid,
                    scores={"energy_intensity": float(idx % 5), "emotional_valence": 2.5},
                    nouls={"inst_piano": prob},
                    bpm=100.0 + idx * 10,
                )
                tids.append(tid)

            eng = MusicEngine(db_path=db_path, cache_dir=root / "cache")

            def _ids(cond):
                return {item["id"] for item in eng.query_tracks([cond])["items"]}

            # Explicit cutoff overrides mode
            self.assertEqual(_ids({"type": "tag", "id": "inst_piano", "cutoff": 0.70, "mode": "loose"}), {tids[5]})
            self.assertEqual(_ids({"type": "tag", "id": "inst_piano", "cutoff": 0.30, "negate": True}), {tids[0]})
            # Negate default cutoff = 0.35
            self.assertEqual(_ids({"type": "tag", "id": "inst_piano", "negate": True}), {tids[0]})
            # Mode fallbacks: strong=0.65, loose/present=0.48, omitted=0.50
            self.assertEqual(_ids({"type": "tag", "id": "inst_piano", "mode": "strong"}), {tids[4], tids[5]})
            self.assertEqual(_ids({"type": "tag", "id": "inst_piano", "mode": "loose"}), set(tids[2:]))
            self.assertEqual(_ids({"type": "tag", "id": "inst_piano", "mode": "present"}), set(tids[2:]))
            self.assertEqual(_ids({"type": "tag", "id": "inst_piano"}), set(tids[3:]))

            # Malformed / None numeric values fall back cleanly instead of raising TypeError/ValueError
            self.assertEqual(
                _ids({"type": "tag", "id": "inst_piano", "cutoff": None, "mode": "strong"}),
                {tids[4], tids[5]},
            )
            self.assertEqual(
                _ids({"type": "tag", "id": "inst_piano", "cutoff": "not-a-float"}),
                set(tids[3:]),
            )
            self.assertEqual(
                _ids({"type": "tag", "id": "inst_piano", "cutoff": float("nan"), "mode": "loose"}),
                set(tids[2:]),
            )
            self.assertEqual(
                _ids({"type": "score", "id": "energy_intensity", "min": None, "max": "bad"}),
                set(tids),
            )
            self.assertEqual(
                _ids({"type": "bpm", "min": None, "max": "invalid"}),
                set(tids),
            )
            self.assertEqual(_ids({"type": "cluster", "cluster_id": None}), set())
            self.assertEqual(_ids({"type": "cluster", "cluster_id": "invalid"}), set())
            self.assertEqual(_ids({"type": "favorite", "track_ids": None}), set())
            self.assertEqual(
                _ids({"type": "favorite", "track_ids": [tids[1], "bad", True, {"x": 1}]}),
                {tids[1]},
            )

    def test_query_tracks_sort_custom_taxonomy_missing_energy_and_valence(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            db_path = root / "music_tags.db"
            custom_metas = {
                "custom_warmth": _make_meta("custom_warmth", "score", "Warmth / 暖度", "base"),
                "custom_tag": _make_meta("custom_tag", "noul", "Custom / 自定义", "instruments_timbres"),
            }
            init_db(db_path, custom_metas)

            t1 = _insert_track(db_path, file_name="c1.flac", title="C1", artist="A1")
            t2 = _insert_track(db_path, file_name="c2.flac", title="C2", artist="A2")
            _tag_track(db_path, t1, scores={"custom_warmth": 2.0}, nouls={"custom_tag": 0.8})
            _tag_track(db_path, t2, scores={"custom_warmth": 4.5}, nouls={"custom_tag": 0.6})

            eng = MusicEngine(db_path=db_path, cache_dir=root / "cache")
            self.assertNotIn("energy_intensity", eng.score_id_to_col)
            self.assertNotIn("emotional_valence", eng.score_id_to_col)

            for sort_mode in ("energy", "valence", "match"):
                res = eng.query_tracks([], sort=sort_mode)
                self.assertEqual(res["total"], 2)
                self.assertEqual({item["id"] for item in res["items"]}, {t1, t2})


class ContrastLensAndNeighborsTests(unittest.TestCase):
    def test_contrast_excludes_same_artist_with_high_contrast_score_and_untagged_embedded(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            db_path = root / "music_tags.db"
            init_db(db_path, _full_metas())

            # Center track A (Artist X): bright, high energy, synthpop + synth
            t_center = _insert_track(db_path, file_name="center.flac", title="Center", artist="Artist X")
            # Same-artist contrast track B (Artist X): identical genre/timbre, completely opposite mood/valence/energy
            # -> same_genre_diff_mood easily exceeds 2.0 (would survive old "-= 2.0" penalty!)
            t_same_art = _insert_track(db_path, file_name="same.flac", title="SameArt Dark", artist="Artist X")
            # Different-artist tagged contrast track C (Artist Y)
            t_other_art = _insert_track(db_path, file_name="other.flac", title="OtherArt Contrast", artist="Artist Y")
            # Untagged embedded track U (Artist Z) with identical audio vector to center
            t_untagged = _insert_track(db_path, file_name="untagged.flac", title="Untagged Clone", artist="Artist Z")

            _tag_track(
                db_path,
                t_center,
                scores={
                    "energy_intensity": 5.0,
                    "emotional_valence": 5.0,
                    "axis_valence": 5.0,
                    "axis_tension": 4.5,
                    "axis_warmth": 4.5,
                    "axis_scale": 4.5,
                    "axis_tone": 4.5,
                },
                nouls={"genre_synthpop": 0.95, "inst_synth": 0.95, "genre_jazz": 0.05, "inst_piano": 0.05},
            )
            _tag_track(
                db_path,
                t_same_art,
                scores={
                    "energy_intensity": 0.0,
                    "emotional_valence": 0.0,
                    "axis_valence": 0.0,
                    "axis_tension": 0.5,
                    "axis_warmth": 0.5,
                    "axis_scale": 0.5,
                    "axis_tone": 0.5,
                },
                nouls={"genre_synthpop": 0.95, "inst_synth": 0.95, "genre_jazz": 0.05, "inst_piano": 0.05},
            )
            _tag_track(
                db_path,
                t_other_art,
                scores={
                    "energy_intensity": 1.0,
                    "emotional_valence": 1.0,
                    "axis_valence": 1.0,
                    "axis_tension": 1.0,
                    "axis_warmth": 1.0,
                    "axis_scale": 1.0,
                    "axis_tone": 1.0,
                },
                nouls={"genre_synthpop": 0.90, "inst_synth": 0.90, "genre_jazz": 0.05, "inst_piano": 0.05},
            )

            vec_center = np.array([1.0, 0.0, 0.0, 0.0], dtype=np.float32)
            vec_other = np.array([0.8, 0.6, 0.0, 0.0], dtype=np.float32)
            _insert_embedding(db_path, t_center, vec_center)
            _insert_embedding(db_path, t_same_art, vec_other)
            _insert_embedding(db_path, t_other_art, vec_other)
            _insert_embedding(db_path, t_untagged, vec_center)

            eng = MusicEngine(db_path=db_path, cache_dir=root / "cache")

            # Verify exclude_same_artist=True strictly excludes t_same_art AND untagged t_untagged
            res = eng.get_neighbors(t_center, lens="contrast", exclude_same_artist=True, limit=8)
            self.assertIsNotNone(res)
            nb_ids = [nb["track"]["id"] for nb in res["neighbors"]]
            self.assertNotIn(t_same_art, nb_ids)
            self.assertNotIn(t_untagged, nb_ids)
            self.assertEqual(nb_ids, [t_other_art])

            # With exclude_same_artist=False, t_same_art is allowed while t_untagged remains excluded
            res_inc = eng.get_neighbors(t_center, lens="contrast", exclude_same_artist=False, limit=8)
            nb_ids_inc = [nb["track"]["id"] for nb in res_inc["neighbors"]]
            self.assertIn(t_same_art, nb_ids_inc)
            self.assertNotIn(t_untagged, nb_ids_inc)

    def test_small_scoped_playlist_not_truncated_by_artist_diversity_cap(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            db_path = root / "music_tags.db"
            init_db(db_path, _full_metas())

            # 5 tracks by Solo Artist + 20 filler tracks by other artists (total N=25 > limit*2=16)
            solo_ids: list[int] = []
            for idx in range(5):
                tid = _insert_track(db_path, file_name=f"solo_{idx}.flac", title=f"Solo {idx}", artist="Solo Artist")
                _tag_track(
                    db_path,
                    tid,
                    scores={"energy_intensity": 3.0, "emotional_valence": 3.0, "axis_valence": 3.0},
                    nouls={"inst_piano": 0.8},
                )
                solo_ids.append(tid)

            for idx in range(20):
                tid = _insert_track(db_path, file_name=f"bg_{idx}.flac", title=f"BG {idx}", artist=f"Other {idx}")
                _tag_track(
                    db_path,
                    tid,
                    scores={"energy_intensity": 2.5, "emotional_valence": 2.5, "axis_valence": 2.5},
                    nouls={"inst_synth": 0.7},
                )

            eng = MusicEngine(db_path=db_path, cache_dir=root / "cache")

            # Scoped to the 5-track solo playlist: valid_candidates == 4 <= 16 -> return all 4 remaining tracks
            scoped = eng.get_neighbors(
                solo_ids[0],
                lens="hybrid",
                exclude_same_artist=False,
                limit=8,
                allowed_ids=set(solo_ids),
            )
            self.assertIsNotNone(scoped)
            self.assertEqual(len(scoped["neighbors"]), 4)
            self.assertEqual({nb["track"]["id"] for nb in scoped["neighbors"]}, set(solo_ids[1:]))

            # Unscoped (valid_candidates == 24 > 16): per-artist cap of 2 still applies
            unscoped = eng.get_neighbors(
                solo_ids[0],
                lens="hybrid",
                exclude_same_artist=False,
                limit=8,
            )
            solo_hits = [nb for nb in unscoped["neighbors"] if nb["track"]["artist"] == "Solo Artist"]
            self.assertLessEqual(len(solo_hits), 2)


class PortraitOutlierAndPresenceTests(unittest.TestCase):
    def test_portrait_omits_outlier_when_fewer_than_two_embeddings_and_guards_score_present(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            db_path = root / "music_tags.db"
            init_db(db_path, _full_metas())

            # Tags-only library with v1.6 axis_valence, deliberately omitting scene_sleep_relax
            t1 = _insert_track(db_path, file_name="p1.flac", title="Dark", artist="A1")
            t2 = _insert_track(db_path, file_name="p2.flac", title="Bright", artist="A2")
            _tag_track(db_path, t1, scores={"axis_valence": 1.0, "axis_tension": 4.2})
            _tag_track(db_path, t2, scores={"axis_valence": 4.5, "axis_tension": 1.5})

            eng0 = MusicEngine(db_path=db_path, cache_dir=root / "cache0")
            p0 = eng0.get_portrait()
            labels0 = [e["label"] for e in p0["extremes"]]
            self.assertNotIn(msg("api.engine.054"), labels0)  # Outlier omitted for 0 embeddings
            self.assertNotIn(msg("api.engine.042"), labels0)  # scene_sleep_relax omitted (score_present all False)

            # Add 1 embedding (still < 2) -> outlier still omitted
            _insert_embedding(db_path, t1, np.array([1.0, 0.0, 0.0], dtype=np.float32))
            eng1 = MusicEngine(db_path=db_path, cache_dir=root / "cache1")
            p1 = eng1.get_portrait()
            self.assertNotIn(msg("api.engine.054"), [e["label"] for e in p1["extremes"]])

    def test_portrait_outlier_selects_only_from_embedded_tracks_and_legacy_score_present(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            db_path = root / "music_tags.db"
            init_db(db_path, _full_metas())

            # Legacy v1.5 branch (no axis_valence present), also omitting vintage_texture & scene_sleep_relax
            t_no_emb = _insert_track(db_path, file_name="no_emb.flac", title="No Emb", artist="A0")
            t_emb1 = _insert_track(db_path, file_name="emb1.flac", title="Emb 1", artist="A1")
            t_emb2 = _insert_track(db_path, file_name="emb2.flac", title="Emb 2", artist="A2")
            t_outlier = _insert_track(db_path, file_name="outlier.flac", title="Outlier", artist="A3")

            for tid, mel in [(t_no_emb, 2.0), (t_emb1, 3.0), (t_emb2, 1.5), (t_outlier, 4.0)]:
                _tag_track(db_path, tid, scores={"mood_melancholic": mel}, tag_version="1.5.0")

            # t_emb1 & t_emb2 are identical along [1, 0, 0]; t_outlier is orthogonal [0, 1, 0]
            _insert_embedding(db_path, t_emb1, np.array([1.0, 0.0, 0.0], dtype=np.float32))
            _insert_embedding(db_path, t_emb2, np.array([1.0, 0.0, 0.0], dtype=np.float32))
            _insert_embedding(db_path, t_outlier, np.array([0.0, 1.0, 0.0], dtype=np.float32))

            eng = MusicEngine(db_path=db_path, cache_dir=root / "cache")
            portrait = eng.get_portrait()
            by_label = {e["label"]: e for e in portrait["extremes"]}

            self.assertIn(msg("api.engine.054"), by_label)
            self.assertEqual(by_label[msg("api.engine.054")]["track"]["id"], t_outlier)
            # Present legacy score is included; absent ones are skipped
            self.assertIn(msg("api.engine.044"), by_label)
            self.assertNotIn(msg("api.engine.050"), by_label)
            self.assertNotIn(msg("api.engine.042"), by_label)

            # Even if all embedded tracks have negative/tiny outlier_scores due to float precision,
            # unembedded track 0 (outlier_scores == 0.0) must NEVER be chosen as outlier.
            eng.outlier_scores[eng.has_emb_mask] = -1e-6
            eng.outlier_scores[~eng.has_emb_mask] = 0.0
            portrait2 = eng.get_portrait()
            out_entry = next(e for e in portrait2["extremes"] if e["label"] == msg("api.engine.054"))
            self.assertNotEqual(out_entry["track"]["id"], t_no_emb)


class NonFiniteIdfAndKnnCacheTests(unittest.TestCase):
    def test_non_finite_pack_floats_sanitized_for_identity_and_subset_layouts(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            db_path = root / "music_tags.db"
            metas = {
                "energy_intensity": _make_meta("energy_intensity", "score", "Energy / 能量", "base"),
                "emotional_valence": _make_meta("emotional_valence", "score", "Valence / 情绪", "base"),
                "inst_piano": _make_meta("inst_piano", "noul", "Piano / 钢琴", "instruments_timbres"),
                "inst_sitar": _make_meta("inst_sitar", "noul", "Sitar / 西塔琴", "instruments_timbres"),
            }
            init_db(db_path, metas)

            # Track 1 uses full (identity) layout
            t1 = _insert_track(db_path, file_name="ident.flac", title="Ident", artist="A1")
            _tag_track(
                db_path,
                t1,
                scores={"energy_intensity": 3.5, "emotional_valence": 2.5},
                nouls={"inst_piano": 0.8, "inst_sitar": 0.7},
            )
            # Track 2 uses a subset (non-identity) layout
            t2 = _insert_track(db_path, file_name="subset.flac", title="Subset", artist="A2")
            _tag_track(
                db_path,
                t2,
                scores={"emotional_valence": 4.0},
                nouls={"inst_sitar": 0.9},
            )

            # Corrupt blobs in DB: inject NaN / +Inf / -Inf at exact layout positions
            conn = get_connection(db_path)
            try:
                layouts = {
                    lid: (json.loads(sq), json.loads(nq))
                    for lid, sq, nq in conn.execute(
                        "SELECT layout_id, score_qids_json, noul_qids_json FROM decision_layouts"
                    ).fetchall()
                }
                for tid, lid, s_blob, n_blob in conn.execute(
                    "SELECT track_id, layout_id, scores_blob, nouls_blob FROM track_decision_packs"
                ).fetchall():
                    s_qids, n_qids = layouts[lid]
                    s_arr = np.frombuffer(s_blob, dtype="<f4").copy()
                    n_arr = np.frombuffer(n_blob, dtype="<f4").copy()
                    if tid == t1:
                        s_arr[s_qids.index("energy_intensity")] = np.nan
                        n_arr[n_qids.index("inst_piano")] = np.inf
                    else:
                        s_arr[s_qids.index("emotional_valence")] = -np.inf
                        n_arr[n_qids.index("inst_sitar")] = np.nan
                    conn.execute(
                        "UPDATE track_decision_packs SET scores_blob = ?, nouls_blob = ? WHERE track_id = ?",
                        (s_arr.tobytes(), n_arr.tobytes(), tid),
                    )
                conn.commit()
            finally:
                conn.close()

            eng = MusicEngine(db_path=db_path, cache_dir=root / "cache")
            self.assertTrue(np.isfinite(eng.score_mat).all())
            self.assertTrue(np.isfinite(eng.noul_mat).all())
            self.assertTrue(np.isfinite(eng.score_z).all())

            i1, i2 = eng.id_to_idx[t1], eng.id_to_idx[t2]
            c_ene = eng.score_id_to_col["energy_intensity"]
            c_val = eng.score_id_to_col["emotional_valence"]
            c_pia = eng.noul_id_to_col["inst_piano"]
            c_sit = eng.noul_id_to_col["inst_sitar"]

            # Corrupted cells must be 0.0 and NOT present; clean cells remain present
            self.assertFalse(bool(eng.score_present[i1, c_ene]))
            self.assertEqual(float(eng.score_mat[i1, c_ene]), 0.0)
            self.assertTrue(bool(eng.score_present[i1, c_val]))
            self.assertAlmostEqual(float(eng.score_mat[i1, c_val]), 2.5, places=5)

            self.assertFalse(bool(eng.noul_present[i1, c_pia]))
            self.assertEqual(float(eng.noul_mat[i1, c_pia]), 0.0)
            self.assertTrue(bool(eng.noul_present[i1, c_sit]))
            self.assertAlmostEqual(float(eng.noul_mat[i1, c_sit]), 0.7, places=5)

            self.assertFalse(bool(eng.score_present[i2, c_val]))
            self.assertEqual(float(eng.score_mat[i2, c_val]), 0.0)
            self.assertFalse(bool(eng.noul_present[i2, c_sit]))
            self.assertEqual(float(eng.noul_mat[i2, c_sit]), 0.0)

    def test_single_track_idf_clamped_and_explain_pair_avoids_complex_numbers(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            db_path = root / "music_tags.db"
            init_db(db_path, _full_metas())

            t1 = _insert_track(db_path, file_name="solo.flac", title="Only Song", artist="Solo")
            _tag_track(
                db_path,
                t1,
                scores={"energy_intensity": 3.0, "emotional_valence": 3.0},
                nouls={"inst_piano": 0.92, "inst_sitar": 0.85},
            )

            eng = MusicEngine(db_path=db_path, cache_dir=root / "cache")
            self.assertEqual(eng.tagged_count, 1)
            self.assertTrue((eng.noul_idf >= np.float32(0.1 - 1e-6)).all())
            for q in eng.noul_qs:
                self.assertGreaterEqual(q["idf"], 0.1)

            # Previously (-0.055) ** 1.25 produced complex numbers and crashed sorting in explain_pair
            exp = eng.explain_pair(0, 0)
            self.assertIsInstance(exp, dict)
            self.assertGreaterEqual(len(exp["shared"]), 1)

    def test_knn_cache_rejects_non_finite_key_includes_shapes_and_weights_and_prunes(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            db_path = root / "music_tags.db"
            cache_dir = root / "cache"
            init_db(db_path, _full_metas())

            for idx in range(4):
                tid = _insert_track(db_path, file_name=f"k{idx}.flac", title=f"K{idx}", artist=f"Art{idx}")
                _tag_track(
                    db_path,
                    tid,
                    scores={"energy_intensity": 1.0 + idx, "emotional_valence": 1.0 + idx, "axis_valence": 1.0 + idx},
                    nouls={"inst_piano": 0.8 if idx % 2 == 0 else 0.1, "genre_synthpop": 0.8 if idx % 2 == 1 else 0.1},
                )
                vec = np.zeros(4, dtype=np.float32)
                vec[idx] = 1.0
                _insert_embedding(db_path, tid, vec)

            eng = MusicEngine(db_path=db_path, cache_dir=cache_dir)
            cache_path = eng._knn_cache_path()
            self.assertTrue(cache_path.exists())
            self.assertTrue(eng._try_load_knn_cache(cache_path))

            # 1. Corrupt last score float in KNN cache with NaN -> must be rejected
            raw = bytearray(cache_path.read_bytes())
            struct.pack_into("<f", raw, len(raw) - 4, float("nan"))
            bad_nan = cache_dir / "bad_nan.bin"
            bad_nan.write_bytes(bytes(raw))
            self.assertFalse(eng._try_load_knn_cache(bad_nan))

            # Corrupt with +Inf -> must also be rejected
            struct.pack_into("<f", raw, len(raw) - 4, float("inf"))
            bad_inf = cache_dir / "bad_inf.bin"
            bad_inf.write_bytes(bytes(raw))
            self.assertFalse(eng._try_load_knn_cache(bad_inf))

            # 2. Cache path changes when algorithm signature, weights, or matrix shapes change
            base_path = eng._knn_cache_path()

            orig_sig = eng._KNN_ALGO_SIGNATURE
            try:
                eng._KNN_ALGO_SIGNATURE = orig_sig + b":v2"
                self.assertNotEqual(eng._knn_cache_path(), base_path)
            finally:
                eng._KNN_ALGO_SIGNATURE = orig_sig

            orig_features = eng.similarity.features
            try:
                eng.similarity.features = tuple((w + 0.01, m) for w, m in orig_features)
                self.assertNotEqual(eng._knn_cache_path(), base_path)
            finally:
                eng.similarity.features = orig_features

            # Same concatenated flat bytes, different shapes between _norm_mood and _norm_timbre
            orig_mood, orig_timbre = eng._norm_mood, eng._norm_timbre
            try:
                flat = np.arange(eng.n * 3, dtype=np.float32)
                eng._norm_mood = flat[: eng.n * 1].reshape(eng.n, 1)
                eng._norm_timbre = flat[eng.n * 1 :].reshape(eng.n, 2)
                path_shape_a = eng._knn_cache_path()

                eng._norm_mood = flat[: eng.n * 2].reshape(eng.n, 2)
                eng._norm_timbre = flat[eng.n * 2 :].reshape(eng.n, 1)
                path_shape_b = eng._knn_cache_path()
                self.assertNotEqual(path_shape_a, path_shape_b)
            finally:
                eng._norm_mood, eng._norm_timbre = orig_mood, orig_timbre

            # 3. Pruning keeps most recent _KNN_CACHE_KEEP files and preserves unrelated files
            bad_nan.unlink(missing_ok=True)
            bad_inf.unlink(missing_ok=True)
            unrelated = cache_dir / "galaxy_v1_keep.bin"
            unrelated.write_bytes(b"keep-me")

            stale_files: list[Path] = []
            base_ts = 1_700_000_000
            for idx in range(5):
                p = cache_dir / f"knn_v1_stale_{idx:02d}.bin"
                p.write_bytes(b"stale")
                os.utime(p, (base_ts + idx * 10, base_ts + idx * 10))
                stale_files.append(p)

            # Remove original cache_path so we test saving fresh and pruning against the 5 stale files
            cache_path.unlink(missing_ok=True)
            eng._save_knn_cache(cache_path)

            remaining = sorted(p.name for p in cache_dir.glob("knn_v1_*.bin"))
            self.assertEqual(len(remaining), eng._KNN_CACHE_KEEP)
            self.assertIn(cache_path.name, remaining)
            # The 2 newest stale files (03, 04) should remain; oldest 3 (00, 01, 02) pruned
            self.assertIn("knn_v1_stale_04.bin", remaining)
            self.assertIn("knn_v1_stale_03.bin", remaining)
            for old in stale_files[:3]:
                self.assertFalse(old.exists())
            self.assertTrue(unrelated.exists())


class CrateCurationTests(unittest.TestCase):
    def test_darkest_and_intimate_survive_many_untagged_tracks_and_measured_zero(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            db_path = root / "music_tags.db"
            init_db(db_path, _full_metas())

            # 14 untagged tracks (>= 10 untagged tracks with 0.0 in score_mat & score_present=False)
            for idx in range(14):
                _insert_track(db_path, file_name=f"untagged_{idx:02d}.flac", title=f"Untagged {idx}", artist=f"U{idx}")

            # 5 tagged tracks with well-separated axis_valence & axis_scale (including a real measured 0.0!)
            t_dark = _insert_track(db_path, file_name="dark.flac", title="Midnight Zero", artist="Art Dark")
            t_bright = _insert_track(db_path, file_name="bright.flac", title="Sunburst", artist="Art Bright")
            t_intimate = _insert_track(db_path, file_name="intimate.flac", title="Whisper Room", artist="Art Intimate")
            t_epic = _insert_track(db_path, file_name="epic.flac", title="Cathedral", artist="Art Epic")
            t_mid = _insert_track(db_path, file_name="mid.flac", title="Middle", artist="Art Mid")

            _tag_track(db_path, t_dark, scores={"axis_valence": 0.0, "axis_scale": 3.0, "vintage_texture": 2.0})
            _tag_track(db_path, t_bright, scores={"axis_valence": 4.9, "axis_scale": 3.0, "vintage_texture": 2.0})
            _tag_track(db_path, t_intimate, scores={"axis_valence": 2.5, "axis_scale": 0.3, "vintage_texture": 2.0})
            _tag_track(db_path, t_epic, scores={"axis_valence": 2.5, "axis_scale": 4.8, "vintage_texture": 2.0})
            _tag_track(db_path, t_mid, scores={"axis_valence": 2.6, "axis_scale": 2.6, "vintage_texture": 4.5})

            eng = MusicEngine(db_path=db_path, cache_dir=root / "cache")
            pool = list(range(eng.n))
            feat_space = np.zeros((eng.n, 0), dtype=np.float32)

            items = crate_mod._pick_curated_records(eng, pool, feat_space, notes_map={}, seed=None)
            by_role = {rec["curation"]["role"]: rec for rec in items}

            self.assertIn("darkest", by_role)
            self.assertEqual(by_role["darkest"]["id"], t_dark)
            self.assertIn("intimate", by_role)
            self.assertEqual(by_role["intimate"]["id"], t_intimate)
            self.assertIn("brightest", by_role)
            self.assertEqual(by_role["brightest"]["id"], t_bright)
            self.assertIn("epic", by_role)
            self.assertEqual(by_role["epic"]["id"], t_epic)

    def test_rare_gem_selection_is_vectorized_and_picks_rarest_valid_track(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            db_path = root / "music_tags.db"
            init_db(db_path, _full_metas())

            # Create 22 tagged tracks:
            # - All have common inst_piano=0.85 (high df -> excluded as common / > 16% df)
            # - Track 10 alone has rare inst_sitar=0.92 (df=1 <= max(3, int(22*0.16))=3)
            # - Track 11 has mood_theatrical=0.95 (mood_tag -> excluded from rare_gem)
            tids: list[int] = []
            for idx in range(22):
                tid = _insert_track(db_path, file_name=f"rg_{idx:02d}.flac", title=f"Track {idx}", artist=f"Artist {idx}")
                nouls = {"inst_piano": 0.85}
                if idx == 10:
                    nouls["inst_sitar"] = 0.92
                if idx == 11:
                    nouls["mood_theatrical"] = 0.95
                scores = {
                    "axis_valence": 2.0 + (idx % 5) * 0.5,
                    "axis_scale": 2.0 + ((idx + 2) % 5) * 0.5,
                    "vintage_texture": 1.0 + (idx % 4) * 0.8,
                }
                if idx == 10:
                    # Keep Track 10 strictly mid-range so extreme sleeves don't consume it before rare_gem
                    scores = {"axis_valence": 3.0, "axis_scale": 3.0, "vintage_texture": 2.0}
                _tag_track(
                    db_path,
                    tid,
                    scores=scores,
                    nouls=nouls,
                )
                tids.append(tid)

            eng = MusicEngine(db_path=db_path, cache_dir=root / "cache")
            pool = list(range(eng.n))
            feat_space = np.zeros((eng.n, 0), dtype=np.float32)

            # Verify _track_rare_tags is NOT called once per track in pool (only for serialized curated sleeves <= 12)
            with patch.object(crate_mod, "_track_rare_tags", wraps=crate_mod._track_rare_tags) as spy:
                items = crate_mod._pick_curated_records(eng, pool, feat_space, notes_map={}, seed=None)
                self.assertLessEqual(spy.call_count, len(items))
                self.assertLess(spy.call_count, len(pool))

            by_role = {rec["curation"]["role"]: rec for rec in items}
            self.assertIn("rare_gem", by_role)
            self.assertEqual(by_role["rare_gem"]["id"], tids[10])
            sitar_name = eng.noul_qs[eng.noul_id_to_col["inst_sitar"]]["name"]
            self.assertEqual(by_role["rare_gem"]["curation"]["metric"], sitar_name)

            # Seeded run also stays vectorized and deterministic
            items_seeded_a = crate_mod._pick_curated_records(eng, pool, feat_space, notes_map={}, seed="seed-42")
            items_seeded_b = crate_mod._pick_curated_records(eng, pool, feat_space, notes_map={}, seed="seed-42")
            self.assertEqual(
                [(r["curation"]["role"], r["id"]) for r in items_seeded_a],
                [(r["curation"]["role"], r["id"]) for r in items_seeded_b],
            )
            by_role_seeded = {rec["curation"]["role"]: rec for rec in items_seeded_a}
            self.assertIn("rare_gem", by_role_seeded)
            self.assertEqual(by_role_seeded["rare_gem"]["id"], tids[10])


if __name__ == "__main__":
    unittest.main()
