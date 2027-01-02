"""Offline unit tests for showcase bridge edge mapping."""
from __future__ import annotations

import sys
import tempfile
import unittest
import wave
from pathlib import Path
from unittest.mock import patch

import numpy as np

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
if str(ROOT / "backend") not in sys.path:
    sys.path.insert(0, str(ROOT / "backend"))

import db  # noqa: E402
import embeddings  # noqa: E402
from viewer.engine import MusicEngine  # noqa: E402
from viewer.showcase import _build_showcase_bridge, build_showcase_more  # noqa: E402


def _write_wav(path: Path, seconds: int = 62) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), "wb") as audio:
        audio.setparams((1, 1, 8000, 0, "NONE", ""))
        audio.writeframes(b"\x80" * (8000 * seconds))


def _seed_bridge_db(root: Path) -> Path:
    db_path = root / "index" / "bridge_sample.db"
    music_dir = root / "music"
    db_path.parent.mkdir(parents=True, exist_ok=True)

    db.init_db(db_path)
    embeddings.init_embedding_table(db_path)
    conn = db.get_connection(db_path)
    try:
        questions = [
            ("vocal_language", "choice", "Vocal Language / 演唱语言", "base", "Primary vocal language"),
            ("era_sonic_feel", "choice", "Sonic Era / 听感年代", "base", "Era feel"),
            ("energy_intensity", "score", "Energy / 能量", "base", "Energy intensity"),
            ("emotional_valence", "score", "Valence / 情绪明朗度", "mood_axis", "Valence"),
            ("inst_grand_piano", "noul", "Grand Piano / 三角钢琴", "instruments_timbres", "Grand piano"),
            ("city_pop", "noul", "City Pop / 城市流行", "pop_rock_indie", "City pop"),
            ("ambient_pad", "noul", "Ambient Pad / 氛围铺底", "instruments_timbres", "Ambient pad"),
        ]
        conn.executemany(
            "INSERT OR REPLACE INTO taxonomy_questions "
            "(question_id, question_type, name, category, desc, meta_json) "
            "VALUES (?, ?, ?, ?, ?, '{}')",
            questions,
        )

        # Chain of 5 distinct tracks spanning distant corners so find_bridge produces real hops.
        tracks = [
            ("Midnight Avenue", "Artist A", "Album 1", "japanese", "1980s", 4.3, 4.2, 0.92, 0.90, 0.05, [0.95, 0.08, 0.05, 0.05]),
            ("Neon Coastline", "Artist B", "Album 2", "japanese", "1980s", 3.8, 3.6, 0.70, 0.82, 0.25, [0.78, 0.45, 0.15, 0.08]),
            ("Harbor Mist", "Artist C", "Album 3", "mandarin", "2000s", 3.0, 2.8, 0.65, 0.35, 0.65, [0.40, 0.72, 0.45, 0.20]),
            ("Rain on Keys", "Artist D", "Album 4", "mandarin", "2000s", 2.1, 1.9, 0.94, 0.10, 0.78, [0.15, 0.42, 0.82, 0.35]),
            ("Quiet Prelude", "Artist E", "Album 5", "none_wordless", "2010s", 1.5, 1.6, 0.88, 0.04, 0.92, [0.05, 0.12, 0.45, 0.92]),
        ]
        payloads = []
        for idx, (title, artist, album, lang, era, energy, valence, p_piano, p_city, p_pad, vec) in enumerate(tracks, 1):
            wav = music_dir / f"track_{idx}.wav"
            _write_wav(wav, 62 + idx)
            st = wav.stat()
            cur = conn.execute(
                """
                INSERT INTO tracks (
                    file_path, file_name, rel_dir, ext, file_size, file_mtime, file_sha256,
                    title, artist, album, duration_sec, dedup_key, bpm, status, tag_version,
                    created_at, updated_at
                ) VALUES (?, ?, '.', '.wav', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', '1.6', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')
                """,
                (
                    str(wav), wav.name, st.st_size, st.st_mtime, f"sha-{idx}",
                    title, artist, album, 62 + idx, f"dedup-{idx}", 92.0 + idx * 7,
                ),
            )
            tid = int(cur.lastrowid)
            answers = {
                "vocal_language": {"type": "choice", "choice": lang, "confidence": 0.9},
                "era_sonic_feel": {"type": "choice", "choice": era, "confidence": 0.85},
                "energy_intensity": {"type": "score", "score": energy, "confidence": 0.9},
                "emotional_valence": {"type": "score", "score": valence, "confidence": 0.9},
                "inst_grand_piano": {"type": "noul", "noul": p_piano, "confidence": 0.88},
                "city_pop": {"type": "noul", "noul": p_city, "confidence": 0.86},
                "ambient_pad": {"type": "noul", "noul": p_pad, "confidence": 0.84},
            }
            arr = np.asarray(vec, dtype=np.float32)
            arr = arr / np.linalg.norm(arr)
            conn.execute(
                """
                INSERT INTO track_embeddings (
                    track_id, model, dimensions, segment_mode,
                    segment_start_sec, segment_duration_sec, chunk_count,
                    vector_blob, l2_norm, raw_norm,
                    prompt_tokens, audio_bytes_sent,
                    status, error_message, created_at, updated_at
                ) VALUES (?, 'gemini-embedding-2-exp', ?, 'center', 0.0, 60.0, 1, ?, 1.0, 1.0, 0, 0, 'done', NULL, '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')
                """,
                (tid, len(arr), arr.tobytes()),
            )
            payloads.append((tid, 92.0 + idx * 7, answers))
        conn.commit()
    finally:
        conn.close()

    for tid, bpm, answers in payloads:
        db.save_decision_result(
            db_path, tid, "gemini-decision-2", 0, {"answers": answers}, bpm=bpm, tag_version="1.6",
        )
    return db_path


class ShowcaseBridgeEdgesTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.db_path = _seed_bridge_db(self.root)
        self.engine = MusicEngine(self.db_path, cache_dir=self.root / "cache")

    def test_build_showcase_bridge_maps_hops_to_edges(self):
        pool = list(range(self.engine.n))
        feat_space = self.engine._projection_feature_matrix()

        bridge = _build_showcase_bridge(
            self.engine,
            pool,
            feat_space,
            notes_map={},
            allowed_ids=None,
            seed="bridge-edges-test",
        )
        self.assertIsNotNone(bridge)
        assert bridge is not None

        steps = bridge["steps"]
        edges = bridge["edges"]
        self.assertGreaterEqual(len(steps), 2)
        self.assertEqual(bridge["hop_count"], len(steps) - 1)
        self.assertEqual(len(edges), len(steps) - 1)

        for idx, edge in enumerate(edges):
            self.assertEqual(edge["from_id"], steps[idx]["id"])
            self.assertEqual(edge["to_id"], steps[idx + 1]["id"])
            self.assertIsInstance(edge["similarity"], (int, float))
            self.assertIsInstance(edge["short_reason"], str)
            self.assertTrue(edge["short_reason"].strip())
            self.assertIsInstance(edge["explain"], dict)
            self.assertEqual(edge["short_reason"], edge["explain"].get("short_reason", ""))

    def test_build_showcase_bridge_preserves_multihop_fields_and_handles_missing_explain(self):
        t0, t1, t2 = self.engine.tracks[0], self.engine.tracks[2], self.engine.tracks[4]
        fake_res = {
            "src": self.engine.brief_track(0),
            "dst": self.engine.brief_track(4),
            "hop_count": 2,
            "steps": [
                self.engine.brief_track(0),
                self.engine.brief_track(2),
                self.engine.brief_track(4),
            ],
            "hops": [
                {
                    "from_id": t0["id"],
                    "to_id": t1["id"],
                    "similarity": 0.742,
                    "explain": {
                        "short_reason": "Grand Piano · Warm Groove",
                        "summary": "Shared piano lead.",
                    },
                },
                {
                    "from_id": t1["id"],
                    "to_id": t2["id"],
                    "similarity": 0.618,
                    "explain": None,
                },
            ],
            "direct_similarity": 0.21,
        }
        pool = list(range(self.engine.n))
        feat_space = self.engine._projection_feature_matrix()

        with patch.object(self.engine, "find_bridge", return_value=fake_res):
            bridge = _build_showcase_bridge(
                self.engine,
                pool,
                feat_space,
                notes_map={},
                allowed_ids=None,
                seed="multihop-test",
            )

        self.assertIsNotNone(bridge)
        assert bridge is not None
        self.assertEqual(len(bridge["steps"]), 3)
        self.assertEqual(bridge["hop_count"], 2)
        self.assertEqual(len(bridge["edges"]), 2)

        self.assertEqual(
            bridge["edges"][0],
            {
                "from_id": t0["id"],
                "to_id": t1["id"],
                "similarity": 0.742,
                "short_reason": "Grand Piano · Warm Groove",
                "explain": {
                    "short_reason": "Grand Piano · Warm Groove",
                    "summary": "Shared piano lead.",
                },
            },
        )
        self.assertEqual(
            bridge["edges"][1],
            {
                "from_id": t1["id"],
                "to_id": t2["id"],
                "similarity": 0.618,
                "short_reason": "",
                "explain": {},
            },
        )

    def test_build_showcase_more_mini_bridge_card_has_populated_edges(self):
        payload = build_showcase_more(
            self.engine,
            notes_map={},
            playlists=[],
            page=0,
            seed="more-card-test",
        )
        mini_cards = [c for c in payload.get("cards", []) if c.get("kind") == "mini_bridge"]
        self.assertEqual(len(mini_cards), 1)
        bridge = mini_cards[0]["bridge"]
        self.assertEqual(len(bridge["edges"]), len(bridge["steps"]) - 1)
        for edge in bridge["edges"]:
            self.assertTrue(edge["short_reason"].strip())
            self.assertIsInstance(edge["similarity"], (int, float))


if __name__ == "__main__":
    unittest.main()
