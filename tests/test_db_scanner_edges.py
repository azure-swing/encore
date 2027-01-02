"""Offline unit tests for database and scanner edge cases."""

from __future__ import annotations

import contextlib
import errno
import json
import os
import sys
import tempfile
import unittest
import wave
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

# The backend CLI modules use imports relative to backend/.
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))

import db
import scanner
from config import PipelineConfig
from taxonomy_adapter import QuestionMeta


def write_wav(path: Path, seconds: int = 70, byte_val: bytes = b"\x80") -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), "wb") as audio:
        audio.setparams((1, 1, 8000, 0, "NONE", ""))
        audio.writeframes(byte_val * (8000 * seconds))


def make_meta(qid: str, qtype: str = "choice") -> QuestionMeta:
    return QuestionMeta(
        question_id=qid,
        question_type=qtype,
        name=f"Name {qid}",
        category="mood",
        desc=f"Desc {qid}",
        meta_json=json.dumps({"id": qid, "type": qtype}),
    )


def insert_track_row(db_path: Path, file_path: Path, *, duration_sec: float = 120.0) -> int:
    now = db.utc_now_iso()
    with contextlib.closing(db.get_connection(db_path)) as conn, conn:
        cur = conn.execute(
            """
            INSERT INTO tracks (
                file_path, file_name, rel_dir, ext, file_size, file_mtime, file_sha256,
                title, artist, album, duration_sec, dedup_key,
                is_duplicate, duplicate_of_id, duplicate_reason, status, is_missing,
                created_at, updated_at
            ) VALUES (?, ?, '.', ?, 1024, 1700000000.0, ?, 'Title', 'Artist', 'Album', ?, 'at:artist::title',
                      0, NULL, NULL, 'pending', 0, ?, ?)
            """,
            (
                str(file_path),
                file_path.name,
                file_path.suffix.lower(),
                f"sha-{file_path.name}",
                duration_sec,
                now,
                now,
            ),
        )
        return int(cur.lastrowid)


class DbEdgeCasesTests(unittest.TestCase):
    def setUp(self) -> None:
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.db_path = self.root / "index" / "music_tags.db"
        self.enterContext(
            patch.dict(
                os.environ,
                {
                    "ENCORE_CONFIG_DIR": str(self.root / "config"),
                    "ENCORE_STOP_FILE": "",
                },
            )
        )

    def test_init_db_preserves_choices_json_question_ids(self) -> None:
        initial_metas = {
            "q_choice_used": make_meta("q_choice_used", "choice"),
            "q_score_used": make_meta("q_score_used", "score"),
            "q_noul_used": make_meta("q_noul_used", "noul"),
            "q_unused": make_meta("q_unused", "choice"),
            "q_active": make_meta("q_active", "choice"),
        }
        db.init_db(self.db_path, metas=initial_metas)

        tid = insert_track_row(self.db_path, self.root / "music" / "song.wav")
        db.save_decision_result(
            self.db_path,
            tid,
            model="gemini-decision-2",
            audio_bytes_sent=1234,
            response={
                "answers": {
                    "q_choice_used": {"type": "choice", "choice": "warm", "confidence": 0.9},
                    "q_score_used": {"type": "score", "score": 0.7, "confidence": 0.8},
                    "q_noul_used": {"type": "noul", "noul": 0.85, "confidence": 0.9},
                },
                "usage": {"total_input_tokens": 100, "total_tokens": 120},
            },
        )

        # Also add a second pack with malformed JSON to ensure init_db ignores it safely.
        tid2 = insert_track_row(self.db_path, self.root / "music" / "bad_json.wav")
        with contextlib.closing(db.get_connection(self.db_path)) as conn, conn:
            lid = conn.execute("SELECT layout_id FROM decision_layouts LIMIT 1").fetchone()[0]
            conn.execute(
                """
                INSERT INTO track_decision_packs (track_id, layout_id, choices_json, scores_blob, nouls_blob, updated_at)
                VALUES (?, ?, ?, ?, ?, ?)
                """,
                (tid2, lid, "{not-valid-json", b"", b"", db.utc_now_iso()),
            )

        # Re-initialize with only q_active in the new taxonomy.
        db.init_db(self.db_path, metas={"q_active": make_meta("q_active", "choice")})

        with contextlib.closing(db.get_connection(self.db_path)) as conn:
            remaining = {
                r["question_id"]
                for r in conn.execute("SELECT question_id FROM taxonomy_questions")
            }
        self.assertIn("q_choice_used", remaining)
        self.assertIn("q_score_used", remaining)
        self.assertIn("q_noul_used", remaining)
        self.assertIn("q_active", remaining)
        self.assertNotIn("q_unused", remaining)

    def test_init_db_handles_over_900_protected_and_stale_qids(self) -> None:
        protected_count = 1100
        stale_count = 1100
        all_metas = {
            f"q_keep_{i:04d}": make_meta(f"q_keep_{i:04d}", "choice")
            for i in range(protected_count)
        }
        for i in range(stale_count):
            qid = f"q_stale_{i:04d}"
            all_metas[qid] = make_meta(qid, "choice")

        db.init_db(self.db_path, metas=all_metas)

        # Protect half via choices_json and half via new metas (total > 1000 protected, > 1000 stale).
        tid = insert_track_row(self.db_path, self.root / "music" / "many.wav")
        choice_answers = {
            f"q_keep_{i:04d}": {"type": "choice", "choice": "yes", "confidence": 0.9}
            for i in range(600)
        }
        db.save_decision_result(
            self.db_path,
            tid,
            model="gemini-decision-2",
            audio_bytes_sent=512,
            response={"answers": choice_answers, "usage": {}},
        )
        new_metas = {
            f"q_keep_{i:04d}": make_meta(f"q_keep_{i:04d}", "choice")
            for i in range(600, protected_count)
        }

        db.init_db(self.db_path, metas=new_metas)

        with contextlib.closing(db.get_connection(self.db_path)) as conn:
            remaining = {
                r["question_id"]
                for r in conn.execute("SELECT question_id FROM taxonomy_questions")
            }
        expected = {f"q_keep_{i:04d}" for i in range(protected_count)}
        self.assertEqual(remaining, expected)

    def test_read_helpers_return_safe_defaults_when_db_missing(self) -> None:
        missing_db = self.root / "does_not_exist" / "music_tags.db"
        self.assertEqual(db.count_processed_last_24h(missing_db), 0)
        self.assertEqual(db.get_pending_tracks(missing_db), [])
        self.assertEqual(db.get_pending_tracks(missing_db, include_errors=False, limit=10), [])
        self.assertIsNone(db.get_track_by_path(missing_db, self.root / "song.wav"))

        missing_stats = db.get_summary_stats(missing_db)
        self.assertEqual(
            missing_stats,
            {
                "breakdown": [],
                "total_input_tokens": 0,
                "avg_input_tokens": 0.0,
            },
        )

        # Verify keys match normal initialized database stats.
        db.init_db(self.db_path)
        self.assertEqual(set(missing_stats.keys()), set(db.get_summary_stats(self.db_path).keys()))

    def test_acquire_db_lock_contention_vs_unexpected_oserror(self) -> None:
        # Real lock contention raises DatabaseLockedError.
        with db.acquire_db_lock(self.db_path):
            with self.assertRaises(db.DatabaseLockedError):
                with db.acquire_db_lock(self.db_path):
                    pass

        # Lock-contention errnos & Windows lock winerrors convert to DatabaseLockedError.
        contention_errors = [
            OSError(errno.EACCES, "Permission denied"),
            OSError(errno.EAGAIN, "Resource temporarily unavailable"),
            OSError(errno.EWOULDBLOCK, "Operation would block"),
            OSError(errno.EDEADLK, "Resource deadlock avoided"),
        ]
        win33 = OSError("Lock violation")
        win33.winerror = 33
        win32 = OSError("Sharing violation")
        win32.winerror = 32
        contention_errors.extend([win33, win32])

        target = "msvcrt.locking" if os.name == "nt" else "fcntl.flock"
        for err in contention_errors:
            with patch(target, side_effect=err):
                with self.assertRaises(db.DatabaseLockedError):
                    with db.acquire_db_lock(self.db_path):
                        pass

        # Non-contention I/O errors (ENOSPC, EIO) must be re-raised as OSError, not DatabaseLockedError.
        for code in (errno.ENOSPC, errno.EIO):
            with patch(target, side_effect=OSError(code, f"disk error {code}")):
                with self.assertRaises(OSError) as ctx:
                    with db.acquire_db_lock(self.db_path):
                        pass
                self.assertNotIsInstance(ctx.exception, db.DatabaseLockedError)
                self.assertEqual(ctx.exception.errno, code)


class ScannerEdgeCasesTests(unittest.TestCase):
    def setUp(self) -> None:
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.music = self.root / "music"
        self.music.mkdir(parents=True, exist_ok=True)
        self.db_path = self.root / "index" / "music_tags.db"
        self.enterContext(
            patch.dict(
                os.environ,
                {
                    "ENCORE_CONFIG_DIR": str(self.root / "config"),
                    "ENCORE_STOP_FILE": "",
                },
            )
        )
        db.init_db(self.db_path)

    def _config(self) -> PipelineConfig:
        return PipelineConfig(
            music_dir=self.music,
            db_path=self.db_path,
            analyze_audio=False,
        )

    def test_asymmetric_dedup_unknown_artist_flac_before_known_artist_mp3(self) -> None:
        flac_path = self.music / "Sunset.flac"
        mp3_path = self.music / "Artist - Sunset.mp3"
        far_mp3_path = self.music / "OtherArtist - Sunset.mp3"
        diff_a = self.music / "ArtistA - Dawn.flac"
        diff_b = self.music / "ArtistB - Dawn.mp3"
        rev_flac = self.music / "ArtistC - Noon.flac"
        rev_mp3 = self.music / "Noon.mp3"

        # Different bytes so SHA-256 differs across all files.
        for idx, p in enumerate((flac_path, mp3_path, far_mp3_path, diff_a, diff_b, rev_flac, rev_mp3), start=1):
            p.write_bytes(bytes([idx]) * 1024)

        meta_map = {
            flac_path.name: ("Sunset", "", "", 120.0),
            mp3_path.name: ("Sunset", "Artist", "", 122.0),
            far_mp3_path.name: ("Sunset", "OtherArtist", "", 130.0),
            diff_a.name: ("Dawn", "ArtistA", "", 150.0),
            diff_b.name: ("Dawn", "ArtistB", "", 150.0),
            rev_flac.name: ("Noon", "ArtistC", "", 180.0),
            rev_mp3.name: ("Noon", "", "", 181.0),
        }

        with patch.object(scanner, "_extract_metadata", side_effect=lambda p: meta_map[p.name]):
            res = scanner.scan_and_deduplicate(self._config())

        self.assertEqual(res["duplicates_skipped"], 2)
        self.assertEqual(res["unique_tracks"], 5)

        with contextlib.closing(db.get_connection(self.db_path)) as conn:
            by_name = {
                r["file_name"]: dict(r)
                for r in conn.execute("SELECT * FROM tracks")
            }

        # Unknown-artist .flac is canonical; known-artist .mp3 within 5s is deduplicated against it.
        self.assertEqual(by_name[flac_path.name]["is_duplicate"], 0)
        self.assertEqual(by_name[mp3_path.name]["is_duplicate"], 1)
        self.assertEqual(by_name[mp3_path.name]["duplicate_of_id"], by_name[flac_path.name]["id"])
        self.assertEqual(by_name[mp3_path.name]["duplicate_reason"], "unknown_artist_title_dur5s:sunset")
        self.assertEqual(by_name[mp3_path.name]["status"], "skipped_duplicate")

        # Outside 5s tolerance stays canonical.
        self.assertEqual(by_name[far_mp3_path.name]["is_duplicate"], 0)

        # Different known artists with same title & duration must NOT be deduplicated.
        self.assertEqual(by_name[diff_a.name]["is_duplicate"], 0)
        self.assertEqual(by_name[diff_b.name]["is_duplicate"], 0)

        # Reverse direction (known-artist .flac before unknown-artist .mp3) still deduplicates.
        self.assertEqual(by_name[rev_flac.name]["is_duplicate"], 0)
        self.assertEqual(by_name[rev_mp3.name]["is_duplicate"], 1)
        self.assertEqual(by_name[rev_mp3.name]["duplicate_of_id"], by_name[rev_flac.name]["id"])

    def test_case_only_rename_marks_old_row_missing_and_no_ghost_duplicate(self) -> None:
        old_path = self.music / "song.wav"
        new_path = self.music / "Song.wav"
        write_wav(old_path, seconds=70)

        res1 = scanner.scan_and_deduplicate(self._config())
        self.assertEqual(res1["unique_tracks"], 1)
        self.assertEqual(res1["missing_marked"], 0)

        os.rename(old_path, new_path)

        # Simulate case-insensitive filesystem behavior even on case-sensitive platforms:
        # Path(old_path).is_file() returns True, while Path(old_path).resolve() yields new_path.
        orig_is_file = Path.is_file
        orig_resolve = Path.resolve
        old_str = str(old_path)

        def fake_is_file(self_p: Path) -> bool:
            if str(self_p) == old_str:
                return True
            return orig_is_file(self_p)

        def fake_resolve(self_p: Path, strict: bool = False) -> Path:
            if str(self_p) == old_str:
                return orig_resolve(new_path, strict=strict)
            return orig_resolve(self_p, strict=strict)

        with patch.object(Path, "is_file", fake_is_file), patch.object(Path, "resolve", fake_resolve):
            res2 = scanner.scan_and_deduplicate(self._config())
            # Second re-scan should NOT re-increment missing_marked for the already-missing old row.
            res3 = scanner.scan_and_deduplicate(self._config())

        self.assertEqual(res2["missing_marked"], 1)
        self.assertEqual(res2["unique_tracks"], 1)
        self.assertEqual(res2["duplicates_skipped"], 0)
        self.assertEqual(res3["missing_marked"], 0)

        with contextlib.closing(db.get_connection(self.db_path)) as conn:
            rows = {r["file_name"]: dict(r) for r in conn.execute("SELECT * FROM tracks")}

        self.assertEqual(rows["song.wav"]["is_missing"], 1)
        self.assertEqual(rows["song.wav"]["is_duplicate"], 0)
        self.assertIsNone(rows["song.wav"]["duplicate_of_id"])
        self.assertEqual(rows["Song.wav"]["is_missing"], 0)
        self.assertEqual(rows["Song.wav"]["is_duplicate"], 0)

    def test_case_only_rename_real_filesystem(self) -> None:
        old_path = self.music / "melody.wav"
        new_path = self.music / "Melody.wav"
        write_wav(old_path, seconds=70)

        res1 = scanner.scan_and_deduplicate(self._config())
        self.assertEqual(res1["unique_tracks"], 1)

        os.rename(old_path, new_path)
        res2 = scanner.scan_and_deduplicate(self._config())
        self.assertEqual(res2["missing_marked"], 1)
        self.assertEqual(res2["unique_tracks"], 1)
        self.assertEqual(res2["duplicates_skipped"], 0)

        with contextlib.closing(db.get_connection(self.db_path)) as conn:
            rows = {r["file_name"]: dict(r) for r in conn.execute("SELECT * FROM tracks")}

        self.assertEqual(rows["melody.wav"]["is_missing"], 1)
        self.assertEqual(rows["Melody.wav"]["is_missing"], 0)
        self.assertEqual(rows["Melody.wav"]["is_duplicate"], 0)

    def test_missing_marked_only_counts_new_transitions(self) -> None:
        a = self.music / "a.wav"
        b = self.music / "b.wav"
        write_wav(a, seconds=70, byte_val=b"\x70")
        write_wav(b, seconds=70, byte_val=b"\x90")

        res1 = scanner.scan_and_deduplicate(self._config())
        self.assertEqual(res1["missing_marked"], 0)

        a.unlink()
        res2 = scanner.scan_and_deduplicate(self._config())
        self.assertEqual(res2["missing_marked"], 1)

        # Re-scan without further deletions: already-missing row must not be recounted.
        res3 = scanner.scan_and_deduplicate(self._config())
        self.assertEqual(res3["missing_marked"], 0)

        b.unlink()
        res4 = scanner.scan_and_deduplicate(self._config())
        self.assertEqual(res4["missing_marked"], 1)

        res5 = scanner.scan_and_deduplicate(self._config())
        self.assertEqual(res5["missing_marked"], 0)

    def test_extract_metadata_handles_empty_tag_lists_and_multi_artist(self) -> None:
        dummy = self.music / "sample.mp3"
        dummy.write_bytes(b"fake")

        fake_audio_1 = SimpleNamespace(
            tags={
                "title": [],
                "artist": ["", "  ", "Artist A", "Artist B"],
                "album": ["  ", "My Album", "Alt Album"],
            },
            info=SimpleNamespace(length=185.5),
        )
        with patch.object(scanner.mutagen, "File", return_value=fake_audio_1):
            title, artist, album, dur = scanner._extract_metadata(dummy)
        self.assertEqual((title, artist, album, dur), ("", "Artist A,Artist B", "My Album", 185.5))

        fake_audio_2 = SimpleNamespace(
            tags={
                "title": [None, "  ", "Real Title"],
                "artist": [],
                "album": [],
            },
            info=SimpleNamespace(length=210.0),
        )
        with patch.object(scanner.mutagen, "File", return_value=fake_audio_2):
            title, artist, album, dur = scanner._extract_metadata(dummy)
        self.assertEqual((title, artist, album, dur), ("Real Title", "", "", 210.0))

        fake_audio_3 = SimpleNamespace(
            tags={
                "title": "Solo Title",
                "artist": "Solo Artist",
                "album": "Solo Album",
            },
            info=SimpleNamespace(length=99.0),
        )
        with patch.object(scanner.mutagen, "File", return_value=fake_audio_3):
            title, artist, album, dur = scanner._extract_metadata(dummy)
        self.assertEqual((title, artist, album, dur), ("Solo Title", "Solo Artist", "Solo Album", 99.0))

    def test_upsert_updates_album_when_only_album_differs(self) -> None:
        track = self.music / "album_test.wav"
        write_wav(track, seconds=70)

        with patch.object(
            scanner,
            "_extract_metadata",
            return_value=("Track Name", "Singer", "Old Album", 70.0),
        ):
            scanner.scan_and_deduplicate(self._config())

        with contextlib.closing(db.get_connection(self.db_path)) as conn, conn:
            row = conn.execute("SELECT * FROM tracks WHERE file_path = ?", (str(track),)).fetchone()
            self.assertEqual(row["album"], "Old Album")
            orig_sha = row["file_sha256"]
            # Force re-extraction while keeping mtime, sha256, duration_sec, rel_dir, title, artist, is_missing identical.
            conn.execute("UPDATE tracks SET file_size = ? WHERE id = ?", (int(row["file_size"]) - 1, row["id"]))

        with (
            patch.object(
                scanner,
                "_extract_metadata",
                return_value=("Track Name", "Singer", "New Album", 70.0),
            ),
            patch.object(scanner, "_sha256_file", return_value=orig_sha),
        ):
            scanner.scan_and_deduplicate(self._config())

        with contextlib.closing(db.get_connection(self.db_path)) as conn:
            updated = conn.execute("SELECT album FROM tracks WHERE file_path = ?", (str(track),)).fetchone()
        self.assertEqual(updated["album"], "New Album")


if __name__ == "__main__":
    unittest.main()
