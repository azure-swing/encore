"""Isolated offline unit tests for MusicEngine.revision, score_z masking, and explain_pair."""
from __future__ import annotations

import hashlib
import json
import sys
import tempfile
import unittest
from pathlib import Path

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
if str(ROOT / "backend") not in sys.path:
    sys.path.insert(0, str(ROOT / "backend"))

from db import get_connection, init_db, save_decision_result, utc_now_iso  # noqa: E402
from taxonomy_adapter import QuestionMeta  # noqa: E402
from viewer.engine import MusicEngine  # noqa: E402
from viewer.facets import FacetIndex  # noqa: E402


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
        # Shared base scores (present in both v1.5 and v1.6)
        _make_meta("energy_intensity", "score", "Energy / 能量强度", "base"),
        _make_meta("emotional_valence", "score", "Valence / 情绪明暗", "base"),
        _make_meta("danceability_groove", "score", "Groove / 律动感", "base"),
        _make_meta("electronic_ratio", "score", "Electronic / 电子感", "base"),
        _make_meta("melodic_prominence", "score", "Melody / 旋律性", "base"),
        # Shared scene score
        _make_meta("scene_night_drive", "score", "Night Drive / 夜车兜风", "scene"),
        # v1.6 native mood axes
        _make_meta("axis_valence", "score", "Valence Axis / 幽暗—明亮", "mood_axis"),
        _make_meta("axis_tension", "score", "Tension Axis / 松弛—紧绷", "mood_axis"),
        _make_meta("axis_warmth", "score", "Warmth Axis / 清冷—温暖", "mood_axis"),
        _make_meta("axis_scale", "score", "Scale Axis / 私密—宏大", "mood_axis"),
        _make_meta("axis_tone", "score", "Tone Axis / 庄严—俏皮", "mood_axis"),
        # v1.5 legacy mood scores
        _make_meta("mood_happy_sunny", "score", "Happy Sunny / 明快阳光", "mood"),
        _make_meta("mood_melancholic", "score", "Melancholic / 忧郁伤感", "mood"),
        _make_meta("mood_aggressive", "score", "Aggressive / 激进张扬", "mood"),
        _make_meta("mood_chill_lazy", "score", "Chill Lazy / 慵懒松弛", "mood"),
        # Noul tags
        _make_meta("mood_euphoric", "noul", "Euphoric / 狂喜释放", "mood_tag"),
        _make_meta("inst_piano", "noul", "Piano / 钢琴", "instruments_timbres"),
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
    status: str = "pending",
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
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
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
                status,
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
        bpm=120.0,
        tag_version=tag_version,
    )


class EngineRevisionAndScoresTests(unittest.TestCase):
    def test_empty_engine_has_revision_and_works_with_facets(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            eng = MusicEngine(db_path=root / "nonexistent.db", cache_dir=root / "cache", empty=True)
            other = MusicEngine(db_path=root / "nonexistent.db", cache_dir=root / "cache", empty=True)

            self.assertIsInstance(eng.revision, str)
            self.assertTrue(eng.revision)
            self.assertNotEqual(eng.revision, other.revision)
            self.assertEqual(eng.localized().revision, eng.revision)

            facets = FacetIndex(eng, None)
            self.assertEqual(facets.catalogue(), [])
            browser = facets.browser(None, eng, include_matches=True)
            self.assertEqual(browser["revision"], eng.revision)
            self.assertEqual(browser["items"], [])
            self.assertEqual(browser["track_ids"], [])

    def test_mixed_v15_v16_score_z_masking_mood_vectors_and_explain_pair(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            db_path = root / "music_tags.db"
            cache_dir = root / "cache"
            init_db(db_path, _base_metas())

            # Two v1.5 tracks with opposite moods and NO v1.6 axis_* columns.
            t_v15_bright = _insert_track(db_path, file_name="v15_bright.flac", title="Sunny Day", artist="Artist A")
            t_v15_dark = _insert_track(db_path, file_name="v15_dark.flac", title="Storm Night", artist="Artist B")

            # Three v1.6 tracks with axis_* columns and NO v1.5 mood_* columns.
            t_v16_a = _insert_track(db_path, file_name="v16_a.flac", title="Neon Pulse", artist="Artist C")
            t_v16_b = _insert_track(db_path, file_name="v16_b.flac", title="Midnight Drift", artist="Artist D")
            t_v16_c = _insert_track(db_path, file_name="v16_c.flac", title="Golden Dawn", artist="Artist E")

            shared_base = {
                "energy_intensity": 3.0,
                "emotional_valence": 3.0,
                "danceability_groove": 3.0,
                "electronic_ratio": 2.5,
                "melodic_prominence": 3.5,
                "scene_night_drive": 3.8,
            }

            _tag_track(
                db_path,
                t_v15_bright,
                scores={
                    **shared_base,
                    "mood_happy_sunny": 4.9,
                    "mood_melancholic": 0.2,
                    "mood_aggressive": 0.3,
                    "mood_chill_lazy": 4.6,
                },
                nouls={"inst_piano": 0.85},
                choices={"vocal_language": "japanese"},
                tag_version="1.5.0",
            )
            _tag_track(
                db_path,
                t_v15_dark,
                scores={
                    **shared_base,
                    "mood_happy_sunny": 0.1,
                    "mood_melancholic": 4.8,
                    "mood_aggressive": 4.7,
                    "mood_chill_lazy": 0.4,
                },
                nouls={"inst_piano": 0.85},
                choices={"vocal_language": "japanese"},
                tag_version="1.5.0",
            )

            v16_axis_valence = [1.0, 3.0, 5.0]
            v16_axis_tension = [4.8, 2.5, 0.8]
            for tid, aval, aten, euph in (
                (t_v16_a, v16_axis_valence[0], v16_axis_tension[0], 0.15),
                (t_v16_b, v16_axis_valence[1], v16_axis_tension[1], 0.45),
                (t_v16_c, v16_axis_valence[2], v16_axis_tension[2], 0.90),
            ):
                _tag_track(
                    db_path,
                    tid,
                    scores={
                        **shared_base,
                        "axis_valence": aval,
                        "axis_tension": aten,
                        "axis_warmth": 2.5,
                        "axis_scale": 3.0,
                        "axis_tone": 2.5,
                    },
                    nouls={"inst_piano": 0.85, "mood_euphoric": euph},
                    choices={"vocal_language": "english"},
                    tag_version="1.6.0",
                )

            eng = MusicEngine(db_path=db_path, cache_dir=cache_dir)

            i_v15_bright = eng.id_to_idx[t_v15_bright]
            i_v15_dark = eng.id_to_idx[t_v15_dark]
            i_v16_a = eng.id_to_idx[t_v16_a]
            i_v16_b = eng.id_to_idx[t_v16_b]
            i_v16_c = eng.id_to_idx[t_v16_c]

            # 1. Every absent cell in score_z must be exactly 0.0.
            self.assertTrue(np.all(eng.score_z[~eng.score_present] == 0.0))
            self.assertTrue(np.all(np.isfinite(eng.score_z)))

            # 2. axis_valence mean/std must be computed strictly over the 3 v1.6 tracks ([1, 3, 5]).
            ax_val_col = eng.score_id_to_col["axis_valence"]
            self.assertFalse(bool(eng.score_present[i_v15_bright, ax_val_col]))
            self.assertFalse(bool(eng.score_present[i_v15_dark, ax_val_col]))
            self.assertEqual(float(eng.score_z[i_v15_bright, ax_val_col]), 0.0)
            self.assertEqual(float(eng.score_z[i_v15_dark, ax_val_col]), 0.0)

            expected_vals = np.asarray(v16_axis_valence, dtype=np.float64)
            expected_z = (expected_vals - expected_vals.mean()) / expected_vals.std()
            for idx, exp in zip((i_v16_a, i_v16_b, i_v16_c), expected_z):
                self.assertAlmostEqual(float(eng.score_z[idx, ax_val_col]), float(exp), places=5)

            # 3. v1.5 mood_happy_sunny z-scores must be computed strictly over the 2 v1.5 tracks.
            happy_col = eng.score_id_to_col["mood_happy_sunny"]
            self.assertEqual(float(eng.score_z[i_v16_a, happy_col]), 0.0)
            self.assertAlmostEqual(float(eng.score_z[i_v15_bright, happy_col]), 1.0, places=5)
            self.assertAlmostEqual(float(eng.score_z[i_v15_dark, happy_col]), -1.0, places=5)

            # 4. Opposite-mood v1.5 tracks must retain non-zero, opposite _norm_mood vectors.
            vec_bright = eng._norm_mood[i_v15_bright]
            vec_dark = eng._norm_mood[i_v15_dark]
            self.assertGreater(float(np.linalg.norm(vec_bright)), 0.99)
            self.assertGreater(float(np.linalg.norm(vec_dark)), 0.99)
            self.assertFalse(np.allclose(vec_bright, vec_dark))
            self.assertLess(eng._mood_sim_pair(i_v15_bright, i_v15_dark), -0.9)

            # 5. explain_pair between v1.5 and v1.6 must never report absent axis_* or v1.5 mood_* columns.
            absent_for_pair = {
                "axis_valence",
                "axis_tension",
                "axis_warmth",
                "axis_scale",
                "axis_tone",
                "mood_happy_sunny",
                "mood_melancholic",
                "mood_aggressive",
                "mood_chill_lazy",
            }
            for a_idx, b_idx in ((i_v15_bright, i_v16_c), (i_v16_c, i_v15_bright), (i_v15_dark, i_v16_a)):
                exp = eng.explain_pair(a_idx, b_idx)
                reported_score_ids = {
                    item["id"]
                    for item in (*exp["shared"], *exp["diffs"])
                    if item["kind"] in ("score", "score_diff")
                }
                self.assertTrue(
                    reported_score_ids.isdisjoint(absent_for_pair),
                    f"Absent score columns leaked into explain_pair: {reported_score_ids & absent_for_pair}",
                )

            # Two v1.6 tracks still report real diffs on shared axis_* columns.
            exp_v16 = eng.explain_pair(i_v16_a, i_v16_c)
            diff_ids = {item["id"] for item in exp_v16["diffs"]}
            self.assertIn("axis_valence", diff_ids)

    def test_pure_v16_library_keeps_mood_axis_representation(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            db_path = root / "pure_v16.db"
            cache_dir = root / "cache"
            init_db(db_path, _base_metas())

            t1 = _insert_track(db_path, file_name="a.flac", title="Calm Light", artist="Artist 1")
            t2 = _insert_track(db_path, file_name="b.flac", title="Tense Dark", artist="Artist 2")

            _tag_track(
                db_path,
                t1,
                scores={
                    "energy_intensity": 2.0,
                    "emotional_valence": 4.2,
                    "axis_valence": 4.5,
                    "axis_tension": 1.0,
                    "axis_warmth": 4.0,
                    "axis_scale": 2.0,
                    "axis_tone": 3.5,
                },
                nouls={"mood_euphoric": 0.8},
                tag_version="1.6.0",
            )
            _tag_track(
                db_path,
                t2,
                scores={
                    "energy_intensity": 4.5,
                    "emotional_valence": 1.1,
                    "axis_valence": 0.8,
                    "axis_tension": 4.7,
                    "axis_warmth": 1.2,
                    "axis_scale": 4.5,
                    "axis_tone": 1.5,
                },
                nouls={"mood_euphoric": 0.1},
                tag_version="1.6.0",
            )

            eng = MusicEngine(db_path=db_path, cache_dir=cache_dir)
            # Legacy mood_cols exist in taxonomy_questions, but all tagged tracks have mood_axis_cols,
            # so _norm_mood keeps the compact v1.6 layout (mood_axis_cols + mood_tag_cols).
            self.assertEqual(eng._norm_mood.shape[1], len(eng.mood_axis_cols) + len(eng.mood_tag_cols))
            self.assertLess(eng._mood_sim_pair(eng.id_to_idx[t1], eng.id_to_idx[t2]), 0.0)

    def test_score_z_edge_cases_zero_and_one_present_values_and_untagged(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            db_path = root / "edge_cases.db"
            cache_dir = root / "cache"
            init_db(db_path, _base_metas())

            # Track 1 has energy_intensity (constant across 2 tracks) and axis_valence (ONLY 1 track present).
            # axis_tension has 0 present values across all tagged tracks.
            t1 = _insert_track(db_path, file_name="one.flac", title="One", artist="Solo 1")
            t2 = _insert_track(db_path, file_name="two.flac", title="Two", artist="Solo 2")
            t_untagged = _insert_track(
                db_path,
                file_name="untagged.flac",
                title="Pending",
                artist="Solo 3",
                status="pending",
            )

            _tag_track(
                db_path,
                t1,
                scores={"energy_intensity": 3.5, "axis_valence": 4.2},
                tag_version="1.6.0",
            )
            _tag_track(
                db_path,
                t2,
                scores={"energy_intensity": 3.5},
                tag_version="1.5.0",
            )

            eng = MusicEngine(db_path=db_path, cache_dir=cache_dir)

            self.assertTrue(np.all(np.isfinite(eng.score_z)))

            # 0 present values column -> all 0.0, finite
            zero_col = eng.score_id_to_col["axis_tension"]
            self.assertEqual(int(eng.score_present[:, zero_col].sum()), 0)
            self.assertTrue(np.all(eng.score_z[:, zero_col] == 0.0))

            # 1 present value column -> all 0.0, finite (std falls back to 1.0)
            one_col = eng.score_id_to_col["axis_valence"]
            self.assertEqual(int(eng.score_present[:, one_col].sum()), 1)
            self.assertTrue(np.all(eng.score_z[:, one_col] == 0.0))

            # Constant column (2 identical values) -> all 0.0, finite
            const_col = eng.score_id_to_col["energy_intensity"]
            self.assertEqual(int(eng.score_present[:, const_col].sum()), 2)
            self.assertTrue(np.all(eng.score_z[:, const_col] == 0.0))

            # Untagged track has all 0.0 score_z
            idx_untagged = eng.id_to_idx[t_untagged]
            self.assertTrue(np.all(eng.score_z[idx_untagged] == 0.0))

            # explain_pair comparison must also omit columns absent on either track
            exp = eng.explain_pair(eng.id_to_idx[t1], eng.id_to_idx[t2])
            comp_ids = {item["id"] for item in exp["comparison"]}
            self.assertEqual(comp_ids, {"energy_intensity"})


if __name__ == "__main__":
    unittest.main()
