"""Offline unit tests for unified eligible_sql filtering and decryptor recovery."""

from __future__ import annotations

import contextlib
import io
import os
import sys
import tempfile
import unittest
import wave
from pathlib import Path
from unittest.mock import patch

# The backend CLI modules use imports relative to backend/.
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))

import audio_decrypt
import catalog
import chorus
import db
import embeddings
import local_analysis
import scanner
from config import MIN_DURATION_SEC, PipelineConfig


def write_wav(path: Path, seconds: int) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), "wb") as audio:
        audio.setparams((1, 1, 8000, 0, "NONE", ""))
        audio.writeframes(b"\x80" * (8000 * seconds))


def insert_track(
    db_path: Path,
    *,
    file_path: Path,
    status: str = "pending",
    duration_sec: float | None = 180.0,
    is_duplicate: int = 0,
    is_missing: int = 0,
    title: str = "",
    artist: str = "",
    error_message: str | None = None,
    chorus_method: str | None = None,
    bpm: float | None = None,
    file_sha256: str | None = None,
) -> int:
    now = db.utc_now_iso()
    st = file_path.stat() if file_path.is_file() else None
    size = st.st_size if st is not None else 1024
    mtime = st.st_mtime if st is not None else 1700000000.0
    sha = file_sha256 or f"sha-{file_path.name}"
    stem = file_path.stem
    t = title or stem
    a = artist or "Artist"
    with contextlib.closing(db.get_connection(db_path)) as conn, conn:
        cur = conn.execute(
            """
            INSERT INTO tracks (
                file_path, file_name, rel_dir, ext, file_size, file_mtime, file_sha256,
                title, artist, album, duration_sec, dedup_key,
                is_duplicate, duplicate_of_id, duplicate_reason,
                status, is_missing, error_message, bpm, chorus_method,
                created_at, updated_at
            ) VALUES (?, ?, '.', ?, ?, ?, ?, ?, ?, '', ?, ?, ?, NULL, NULL, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                str(file_path),
                file_path.name,
                file_path.suffix.lower(),
                size,
                mtime,
                sha,
                t,
                a,
                duration_sec,
                scanner._build_dedup_key(file_path.name, t, a),
                is_duplicate,
                status,
                is_missing,
                error_message,
                bpm,
                chorus_method,
                now,
                now,
            ),
        )
        return int(cur.lastrowid)


class EligibleSqlUnificationTests(unittest.TestCase):
    def setUp(self) -> None:
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.music = self.root / "music"
        self.music.mkdir(parents=True, exist_ok=True)
        self.db_path = self.root / "index" / "test.db"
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

    def _seed_eligibility_matrix(self) -> dict[str, int]:
        ids: dict[str, int] = {}
        ids["pending"] = insert_track(
            self.db_path,
            file_path=self.music / "01_pending.wav",
            status="pending",
            duration_sec=120.0,
            chorus_method=None,
            bpm=None,
        )
        ids["done"] = insert_track(
            self.db_path,
            file_path=self.music / "02_done.wav",
            status="done",
            duration_sec=180.0,
            chorus_method="ssm_chorus",
            bpm=120.0,
        )
        ids["error"] = insert_track(
            self.db_path,
            file_path=self.music / "03_error.wav",
            status="error",
            duration_sec=200.0,
            chorus_method="energy_peak",
            bpm=110.0,
        )
        ids["null_dur"] = insert_track(
            self.db_path,
            file_path=self.music / "04_null_dur.wav",
            status="pending",
            duration_sec=None,
            chorus_method=None,
            bpm=None,
        )
        ids["skipped_short"] = insert_track(
            self.db_path,
            file_path=self.music / "05_skipped_short.wav",
            status="skipped_short",
            duration_sec=120.0,
            chorus_method="skipped_short",
        )
        ids["skipped_duplicate"] = insert_track(
            self.db_path,
            file_path=self.music / "06_skipped_duplicate.wav",
            status="skipped_duplicate",
            is_duplicate=0,
            duration_sec=120.0,
        )
        ids["is_duplicate"] = insert_track(
            self.db_path,
            file_path=self.music / "07_is_duplicate.wav",
            status="done",
            is_duplicate=1,
            duration_sec=120.0,
            chorus_method="ssm_chorus",
        )
        ids["skipped_no_decryptor"] = insert_track(
            self.db_path,
            file_path=self.music / "08_locked.ncm",
            status="skipped_no_decryptor",
            duration_sec=190.0,
            error_message="No decryptor plugin found",
            chorus_method=None,
            bpm=None,
        )
        ids["is_missing"] = insert_track(
            self.db_path,
            file_path=self.music / "09_missing.wav",
            status="pending",
            is_missing=1,
            duration_sec=190.0,
            chorus_method="ssm_chorus",
        )
        ids["too_short_dur"] = insert_track(
            self.db_path,
            file_path=self.music / "10_short_dur.wav",
            status="pending",
            duration_sec=MIN_DURATION_SEC - 0.5,
            chorus_method=None,
            bpm=None,
        )
        return ids

    def test_eligible_sql_excludes_all_ineligible_rows(self) -> None:
        ids = self._seed_eligibility_matrix()
        expected = [ids["pending"], ids["done"], ids["error"], ids["null_dur"]]

        with catalog.snapshot(self.db_path) as conn:
            cols = {r[1] for r in conn.execute("PRAGMA table_info(tracks)")}
            direct = [
                r["id"]
                for r in conn.execute(f"SELECT id FROM tracks WHERE {catalog.eligible_sql(cols)} ORDER BY id")
            ]
            prefixed = [
                r["id"]
                for r in conn.execute(f"SELECT t.id FROM tracks t WHERE {catalog.eligible_sql(cols, 't.')} ORDER BY t.id")
            ]
            cat_rows, _ = catalog.catalogue_rows(conn)

        self.assertEqual(direct, expected)
        self.assertEqual(prefixed, expected)
        self.assertEqual([r["id"] for r in cat_rows], expected)

        # Older schemas lacking is_missing still filter skipped_* and duration correctly.
        sql_no_missing = catalog.eligible_sql(cols - {"is_missing"})
        self.assertNotIn("is_missing", sql_no_missing)
        self.assertIn("skipped_no_decryptor", sql_no_decryptor := sql_no_missing)
        self.assertIn("skipped_short", sql_no_decryptor)
        self.assertIn("skipped_duplicate", sql_no_decryptor)

    def test_embeddings_pending_skips_no_decryptor_and_preserves_limit(self) -> None:
        locked_1 = insert_track(
            self.db_path,
            file_path=self.music / "01_locked.ncm",
            status="skipped_no_decryptor",
            duration_sec=210.0,
            error_message="No decryptor",
        )
        locked_2 = insert_track(
            self.db_path,
            file_path=self.music / "02_locked.qmc0",
            status="skipped_no_decryptor",
            duration_sec=220.0,
            error_message="No decryptor",
        )
        pending_ok = insert_track(
            self.db_path,
            file_path=self.music / "03_pending.wav",
            status="pending",
            duration_sec=180.0,
        )
        done_ok = insert_track(
            self.db_path,
            file_path=self.music / "04_done.wav",
            status="done",
            duration_sec=180.0,
        )
        insert_track(
            self.db_path,
            file_path=self.music / "05_short.wav",
            status="skipped_short",
            duration_sec=30.0,
        )
        insert_track(
            self.db_path,
            file_path=self.music / "06_missing.wav",
            status="pending",
            is_missing=1,
            duration_sec=180.0,
        )

        # Even though locked_1 and locked_2 have the lowest IDs, limit=1 and limit=2
        # must return only eligible tracks without wasting slots.
        batch_1 = embeddings.get_pending_embedding_tracks(self.db_path, limit=1)
        self.assertEqual([r["id"] for r in batch_1], [done_ok])

        batch_2 = embeddings.get_pending_embedding_tracks(self.db_path, limit=2)
        self.assertEqual([r["id"] for r in batch_2], [done_ok, pending_ok])
        self.assertNotIn(locked_1, [r["id"] for r in batch_2])
        self.assertNotIn(locked_2, [r["id"] for r in batch_2])

        status = embeddings.get_embedding_status(self.db_path)
        self.assertEqual(status["total_eligible"], 2)
        self.assertEqual(status["remaining"], 2)

    def test_local_analysis_and_chorus_status_agree_with_eligible_sql(self) -> None:
        ids = self._seed_eligibility_matrix()
        expected_eligible = [ids["pending"], ids["done"], ids["error"], ids["null_dur"]]
        expected_unanalyzed = [ids["pending"], ids["null_dur"]]

        chorus_forced = local_analysis.analysis_tracks(self.db_path, chorus=True, force=True, limit=0)
        bpm_forced = local_analysis.analysis_tracks(self.db_path, chorus=False, force=True, limit=0)
        self.assertEqual([r["id"] for r in chorus_forced], expected_eligible)
        self.assertEqual([r["id"] for r in bpm_forced], expected_eligible)

        chorus_missing = local_analysis.analysis_tracks(self.db_path, chorus=True, force=False, limit=0)
        bpm_missing = local_analysis.analysis_tracks(self.db_path, chorus=False, force=False, limit=0)
        self.assertEqual([r["id"] for r in chorus_missing], expected_unanalyzed)
        self.assertEqual([r["id"] for r in bpm_missing], expected_unanalyzed)

        # Short non-duplicate track gets marked chorus_method='skipped_short' during chorus scan,
        # yet chorus status still excludes ineligible tracks.
        counts = dict(chorus.get_chorus_status(self.db_path) or [])
        self.assertEqual(counts, {None: 2, "ssm_chorus": 1, "energy_peak": 1})
        self.assertEqual(sum(counts.values()), len(expected_eligible))

        buf = io.StringIO()
        with patch.object(sys, "argv", ["chorus.py", "status", "--db", str(self.db_path)]):
            with contextlib.redirect_stdout(buf):
                chorus.main()
        output_lines = [line.strip() for line in buf.getvalue().splitlines() if line.strip()]
        self.assertIn("None 2", output_lines)
        self.assertIn("ssm_chorus 1", output_lines)
        self.assertIn("energy_peak 1", output_lines)
        self.assertNotIn("skipped_short", buf.getvalue())

    def test_scanner_skips_no_decryptor_for_spectra_and_recovers_when_decryptor_added(self) -> None:
        playable = self.music / "Artist - Playable.wav"
        write_wav(playable, 65)

        locked = self.music / "Artist - Locked.ncm"
        locked.write_bytes(b"fake-ncm-locked-content")

        short_locked = self.music / "Artist - Short.ncm"
        short_locked.write_bytes(b"fake-ncm-short-content")

        dup_locked = self.music / "Artist - Playable.ncm"
        dup_locked.write_bytes(b"fake-ncm-dup-content")

        # Seed the proprietary files as previously scanned and marked skipped_no_decryptor.
        locked_id = insert_track(
            self.db_path,
            file_path=locked,
            status="skipped_no_decryptor",
            duration_sec=195.0,
            title="Locked",
            artist="Artist",
            error_message="No decryptor plugin found for format '.ncm'",
            chorus_method="skipped_no_decryptor",
            file_sha256=scanner._sha256_file(locked),
        )
        short_id = insert_track(
            self.db_path,
            file_path=short_locked,
            status="skipped_no_decryptor",
            duration_sec=35.0,
            title="Short",
            artist="Artist",
            error_message="No decryptor plugin found for format '.ncm'",
            file_sha256=scanner._sha256_file(short_locked),
        )
        dup_id = insert_track(
            self.db_path,
            file_path=dup_locked,
            status="skipped_no_decryptor",
            duration_sec=65.0,
            title="Playable",
            artist="Artist",
            error_message="No decryptor plugin found for format '.ncm'",
            file_sha256=scanner._sha256_file(dup_locked),
        )

        # Isolate decryptor discovery to an empty temp directory first.
        decryptors_dir = self.root / "decryptors"
        decryptors_dir.mkdir(parents=True, exist_ok=True)
        self.enterContext(patch.object(audio_decrypt, "DECRYPTORS_DIR", decryptors_dir))
        audio_decrypt.reset_decryptor_cache()
        self.addCleanup(audio_decrypt.reset_decryptor_cache)

        cfg = PipelineConfig(music_dir=self.music, db_path=self.db_path, analyze_audio=True)
        spectra_calls: list[list[tuple[int, Path]]] = []

        def fake_prepare_spectra(db_path: Path, tracks: list[tuple[int, Path]], workers: int) -> dict[str, int]:
            spectra_calls.append(list(tracks))
            return {"spectra_generated": 0, "spectra_failed": 0}

        with (
            patch.object(scanner, "resolve_ffmpeg_exe", return_value="ffmpeg"),
            patch.object(scanner, "prepare_spectra", side_effect=fake_prepare_spectra),
            patch.object(scanner, "scan_missing_chorus", return_value={"total": 0, "done": 0, "failed": 0}),
        ):
            summary_before = scanner.scan_and_deduplicate(cfg)

        # Without a decryptor, locked.ncm stays skipped_no_decryptor and is excluded from spectra.
        playable_row = db.get_track_by_path(self.db_path, playable)
        locked_row = db.get_track_by_path(self.db_path, locked)
        self.assertIsNotNone(playable_row)
        self.assertEqual(locked_row["status"], "skipped_no_decryptor")
        self.assertEqual(locked_row["error_message"], "No decryptor plugin found for format '.ncm'")
        self.assertEqual(summary_before["pending_to_process"], 1)
        self.assertEqual(len(spectra_calls), 1)
        self.assertEqual([tid for tid, _ in spectra_calls[0]], [playable_row["id"]])

        # Now install a mock .ncm decryptor plugin and rescan.
        plugin_file = decryptors_dir / "ncm.py"
        plugin_file.write_text(
            "SUPPORTED_EXTS = ('.ncm',)\n"
            "def decrypt_audio(path):\n"
            "    return {'metadata': {}, 'audio_bytes': b'', 'audio_format': 'mp3'}\n"
            "def read_metadata(path):\n"
            "    return {}\n",
            encoding="utf-8",
        )
        audio_decrypt.reset_decryptor_cache()
        self.assertTrue(audio_decrypt.has_decryptor(".ncm"))

        with (
            patch.object(scanner, "resolve_ffmpeg_exe", return_value="ffmpeg"),
            patch.object(scanner, "prepare_spectra", side_effect=fake_prepare_spectra),
            patch.object(scanner, "scan_missing_chorus", return_value={"total": 0, "done": 0, "failed": 0}),
        ):
            summary_after = scanner.scan_and_deduplicate(cfg)

        recovered = db.get_track_by_path(self.db_path, locked)
        short_row = db.get_track_by_path(self.db_path, short_locked)
        dup_row = db.get_track_by_path(self.db_path, dup_locked)

        # Eligible proprietary track recovers to pending with error_message and chorus_method cleared.
        self.assertEqual(recovered["id"], locked_id)
        self.assertEqual(recovered["status"], "pending")
        self.assertIsNone(recovered["error_message"])
        self.assertIsNone(recovered["chorus_method"])

        # Short and duplicate proprietary tracks do not re-enter the pending pool.
        self.assertEqual(short_row["id"], short_id)
        self.assertEqual(short_row["status"], "skipped_short")
        self.assertEqual(dup_row["id"], dup_id)
        self.assertEqual(dup_row["is_duplicate"], 1)
        self.assertEqual(dup_row["status"], "skipped_duplicate")

        # Recovered track re-enters spectra, pending counts, embeddings, and local analysis.
        self.assertEqual(summary_after["pending_to_process"], 2)
        self.assertEqual(len(spectra_calls), 2)
        self.assertEqual(sorted(tid for tid, _ in spectra_calls[1]), sorted([playable_row["id"], locked_id]))
        self.assertIn(locked_id, [r["id"] for r in embeddings.get_pending_embedding_tracks(self.db_path)])
        self.assertIn(
            locked_id,
            [r["id"] for r in local_analysis.analysis_tracks(self.db_path, chorus=True, force=False, limit=0)],
        )


if __name__ == "__main__":
    unittest.main()
