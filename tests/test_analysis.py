"""Exercise the two analysis queues with generated WAVs and simulated Gemini replies."""
import json
import os
import sys
import tempfile
import unittest
import wave
from dataclasses import replace
from pathlib import Path
from unittest.mock import patch

import httpx

# The CLI modules use imports relative to backend/.
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
import db
import embeddings
import main
from catalog import snapshot
from config import PipelineConfig


def write_wav(path, seconds):
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), "wb") as audio:
        audio.setparams((1, 1, 8000, 0, "NONE", ""))
        audio.writeframes(b"\x80" * (8000 * seconds))


class AnalysisTests(unittest.TestCase):
    def setUp(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.music = root / "music"
        self.db = root / "index" / "sample.db"
        self.enterContext(patch.dict(os.environ, {
            "ENCORE_CONFIG_DIR": str(root / "config"), "ENCORE_STOP_FILE": "",
            "GEMINI_API_KEY": "offline-test",
        }))
        # Never start a local Gemini CLI or download optional tempo models.
        self.enterContext(patch("gemini_cli.resolve_gemini_api_exe", side_effect=FileNotFoundError))
        self.enterContext(patch.object(main, "analyze", return_value=None))
        self.send = self.enterContext(patch.object(httpx.AsyncClient, "send"))
        self.tagged = httpx.Response(200, json={"answers": {
            "piano": {"type": "noul", "noul": 0.9, "confidence": 0.8},
        }})
        self.send.return_value = self.tagged
        self.config = PipelineConfig(
            music_dir=self.music, db_path=self.db, analyze_audio=False, proxy_url="",
            taxonomy_path=root / "questions.json", compiled_questions_path=root / "compiled.json",
            rpm_limit=30, tpm_limit=1_000_000, max_concurrency=1,
        )
        self.config.taxonomy_path.write_text(json.dumps({
            "schema_version": "1.0", "noul": [{"id": "piano", "name": "Piano", "desc": "Piano is audible"}],
        }), encoding="utf-8")
        self.first = self.music / "A.wav"
        write_wav(self.first, 61)

    def scan(self, directory):
        with db.acquire_db_lock(self.db):
            main.cmd_scan(replace(self.config, music_dir=directory))

    def tag(self, limit=None):
        with db.acquire_db_lock(self.db):
            return main.cmd_run(self.config, rescan=False, include_errors=False, limit=limit)

    def embed_one(self):
        self.send.return_value = httpx.Response(200, json={"embedding": {"values": [0.6, 0.8]}})
        result = embeddings.run_batch_embeddings(embeddings.EmbeddingConfig(
            db_path=self.db, music_dir=self.music, dimensions=2, proxy_url="",
        ), limit=1)
        self.assertEqual(result["succeeded"], 1)

    def test_both_queues_apply_directory_before_song_limit(self):
        # A sibling with the same path prefix is already in the catalogue.
        other = self.music.with_name("music-old")
        write_wav(other / "outside.wav", 65)
        self.scan(other)
        write_wav(self.music / "B.wav", 62)
        self.scan(self.music)
        self.send.assert_not_awaited()
        self.embed_one()
        self.send.return_value = self.tagged
        self.assertEqual(self.tag(limit=1), 0)
        self.assertEqual(self.send.await_count, 2)
        with snapshot(self.db) as conn:
            rows = conn.execute("""
                SELECT t.file_path, t.status, e.status FROM tracks t
                LEFT JOIN track_embeddings e ON e.track_id = t.id
                WHERE t.status = 'done' OR e.track_id IS NOT NULL
            """)
            self.assertEqual(list(map(tuple, rows)), [(str(self.first), "done", "done")])

    def test_daily_quota_pauses_and_resume_skips_completed_songs(self):
        write_wav(self.music / "B.wav", 62)
        write_wav(self.music / "C.wav", 63)
        self.scan(self.music)
        exhausted = httpx.Response(429, json={"error": {"message": "Daily quota exceeded"}})
        self.send.side_effect = [self.tagged, exhausted]
        self.assertEqual(self.tag(), 75)
        self.assertEqual(self.send.await_count, 2)
        pending = db.get_pending_tracks(self.db, include_errors=False)
        self.assertEqual([row["file_name"] for row in pending], ["B.wav", "C.wav"])

        self.send.reset_mock(side_effect=True)
        self.assertEqual(self.tag(), 0)
        self.assertEqual(self.send.await_count, 2)
        self.assertEqual(db.get_pending_tracks(self.db), [])

    def test_incomplete_retag_preserves_previous_answers(self):
        self.scan(self.music)
        self.assertEqual(self.tag(), 0)
        track = db.get_track_by_path(self.db, self.first)
        with snapshot(self.db) as conn:
            archive = db.load_track_archive(conn, track["id"])
            pack = db.load_track_pack(conn, track["id"])
        self.assertIsNotNone(archive)
        self.assertIsNotNone(pack)
        self.send.return_value = httpx.Response(200, json={"answers": {}})
        with db.acquire_db_lock(self.db):
            self.assertEqual(main.cmd_tag_one(self.config, self.first), 1)
        self.assertEqual(self.send.await_count, 2)
        self.assertEqual(db.get_track_by_path(self.db, self.first)["status"], "done")
        with snapshot(self.db) as conn:
            self.assertEqual(db.load_track_archive(conn, track["id"]), archive)
            self.assertEqual(db.load_track_pack(conn, track["id"]), pack)

    def test_rescan_invalidates_analysis_only_when_recording_changes(self):
        self.scan(self.music)
        self.assertEqual(self.tag(), 0)
        self.embed_one()
        self.scan(self.music)
        self.assertEqual(db.get_pending_tracks(self.db), [])
        self.assertEqual(embeddings.get_pending_embedding_tracks(self.db), [])

        write_wav(self.first, 67)
        self.scan(self.music)
        track = db.get_track_by_path(self.db, self.first)
        self.assertEqual(track["status"], "pending")
        self.assertEqual([r["id"] for r in embeddings.get_pending_embedding_tracks(self.db)], [track["id"]])
        with snapshot(self.db) as conn:
            self.assertIsNone(db.load_track_archive(conn, track["id"]))
            self.assertIsNone(db.load_track_pack(conn, track["id"]))
            self.assertIsNone(conn.execute("SELECT 1 FROM decision_nouls").fetchone())
