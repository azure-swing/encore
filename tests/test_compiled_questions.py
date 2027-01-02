"""Tests for atomic compilation and per-DB/taxonomy isolation of compiled_questions.json."""

from __future__ import annotations

import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

# The CLI modules use imports relative to backend/.
sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
import config
import main
import taxonomy_adapter


def _write_taxonomy(path: Path, question_id: str, name: str) -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps(
            {
                "schema_version": "1.0",
                "noul": [{"id": question_id, "name": name, "desc": f"{name} is present"}],
            },
            ensure_ascii=False,
        ),
        encoding="utf-8",
    )
    return path


class CompiledQuestionsIsolationTests(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.enterContext(
            patch.dict(
                os.environ,
                {
                    "ENCORE_CONFIG_DIR": str(self.root / "config"),
                    "ENCORE_STOP_FILE": "",
                },
            )
        )

    def test_compile_questions_file_writes_atomically_and_leaves_no_temp_files(self):
        tax_path = _write_taxonomy(self.root / "tax.json", "piano", "Piano")
        out_path = self.root / "nested" / "cache" / "compiled_questions.json"

        replace_calls: list[tuple[Path, Path]] = []
        real_replace = os.replace

        def tracked_replace(src, dst):
            src_path = Path(src)
            dst_path = Path(dst)
            self.assertEqual(src_path.parent, out_path.parent)
            self.assertNotEqual(src_path, dst_path)
            self.assertTrue(src_path.is_file())
            # Temp file must already hold complete, valid JSON and be closed before replace.
            parsed = json.loads(src_path.read_text(encoding="utf-8"))
            self.assertIn("piano", parsed["questions"])
            replace_calls.append((src_path, dst_path))
            return real_replace(src, dst)

        with patch.object(taxonomy_adapter.os, "replace", side_effect=tracked_replace):
            returned_path, metas = taxonomy_adapter.compile_questions_file(tax_path, out_path)

        self.assertEqual(returned_path, out_path)
        self.assertIn("piano", metas)
        self.assertEqual(len(replace_calls), 1)
        self.assertEqual(replace_calls[0][1], out_path)

        written = json.loads(out_path.read_text(encoding="utf-8"))
        self.assertEqual(set(written["questions"].keys()), {"piano"})
        # Only the target file should exist in output_path.parent; no temp files left behind.
        self.assertEqual(list(out_path.parent.iterdir()), [out_path])

    def test_compile_questions_file_cleans_up_temp_file_on_failure(self):
        tax_path = _write_taxonomy(self.root / "tax.json", "guitar", "Guitar")
        out_path = self.root / "cache" / "compiled_questions.json"
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text('{"questions":{"existing":true}}', encoding="utf-8")

        with patch.object(taxonomy_adapter.os, "replace", side_effect=OSError("disk error")):
            with self.assertRaises(OSError):
                taxonomy_adapter.compile_questions_file(tax_path, out_path)

        # Previous file contents stay intact and no temporary file remains.
        self.assertEqual(out_path.read_text(encoding="utf-8"), '{"questions":{"existing":true}}')
        self.assertEqual(list(out_path.parent.iterdir()), [out_path])

    def test_distinct_dbs_resolve_distinct_compiled_paths_and_avoid_default_location(self):
        music_dir = self.root / "music"
        music_dir.mkdir(parents=True, exist_ok=True)
        db_a = self.root / "run_a" / "music_tags.db"
        db_b = self.root / "run_b" / "music_tags.db"
        db_c = self.root / "run_a" / "other.db"

        parser = main.build_parser()
        cfg_a = main.build_config(parser.parse_args(["--music-dir", str(music_dir), "--db", str(db_a), "status"]))
        cfg_b = main.build_config(parser.parse_args(["--music-dir", str(music_dir), "--db", str(db_b), "status"]))
        cfg_c = main.build_config(parser.parse_args(["--music-dir", str(music_dir), "--db", str(db_c), "status"]))

        default_compiled = config.DEFAULT_COMPILED_QUESTIONS_PATH.resolve()
        paths = [
            cfg_a.compiled_questions_path.resolve(),
            cfg_b.compiled_questions_path.resolve(),
            cfg_c.compiled_questions_path.resolve(),
        ]
        self.assertEqual(len(set(paths)), 3)
        for path in paths:
            self.assertNotEqual(path, default_compiled)

    def test_distinct_taxonomies_for_same_db_resolve_distinct_compiled_paths(self):
        music_dir = self.root / "music"
        music_dir.mkdir(parents=True, exist_ok=True)
        db_path = self.root / "shared" / "music_tags.db"
        tax_a = _write_taxonomy(self.root / "tax_a.json", "strings", "Strings")
        tax_b = _write_taxonomy(self.root / "tax_b.json", "brass", "Brass")

        parser = main.build_parser()
        cfg_default = main.build_config(
            parser.parse_args(["--music-dir", str(music_dir), "--db", str(db_path), "status"])
        )
        cfg_a = main.build_config(
            parser.parse_args(["--music-dir", str(music_dir), "--db", str(db_path), "--taxonomy", str(tax_a), "status"])
        )
        cfg_b = main.build_config(
            parser.parse_args(["--music-dir", str(music_dir), "--db", str(db_path), "--taxonomy", str(tax_b), "status"])
        )

        paths = {
            cfg_default.compiled_questions_path.resolve(),
            cfg_a.compiled_questions_path.resolve(),
            cfg_b.compiled_questions_path.resolve(),
        }
        self.assertEqual(len(paths), 3)
        self.assertNotIn(config.DEFAULT_COMPILED_QUESTIONS_PATH.resolve(), paths)

    def test_cli_run_with_two_isolated_dbs_does_not_touch_default_compiled_questions(self):
        default_compiled = config.DEFAULT_COMPILED_QUESTIONS_PATH
        existed_before = default_compiled.exists()
        before_bytes = default_compiled.read_bytes() if existed_before else None
        before_mtime_ns = default_compiled.stat().st_mtime_ns if existed_before else None

        music_dir = self.root / "music"
        music_dir.mkdir(parents=True, exist_ok=True)
        db_a = self.root / "isolated" / "a.db"
        db_b = self.root / "isolated" / "b.db"
        tax_a = _write_taxonomy(self.root / "tax_a.json", "synth", "Synth")
        tax_b = _write_taxonomy(self.root / "tax_b.json", "drums", "Drums")

        with patch.object(main, "watch_controller"):
            for db_path, tax_path in ((db_a, tax_a), (db_b, tax_b)):
                argv = [
                    "main.py",
                    "--music-dir",
                    str(music_dir),
                    "--db",
                    str(db_path),
                    "--taxonomy",
                    str(tax_path),
                    "--proxy",
                    "",
                    "run",
                    "--limit",
                    "0",
                ]
                with patch.object(sys, "argv", argv):
                    self.assertEqual(main.main(), 0)

        compiled_a = main.resolve_compiled_questions_path(db_a, tax_a)
        compiled_b = main.resolve_compiled_questions_path(db_b, tax_b)
        self.assertNotEqual(compiled_a, compiled_b)
        self.assertTrue(compiled_a.is_file())
        self.assertTrue(compiled_b.is_file())
        self.assertEqual(set(json.loads(compiled_a.read_text(encoding="utf-8"))["questions"]), {"synth"})
        self.assertEqual(set(json.loads(compiled_b.read_text(encoding="utf-8"))["questions"]), {"drums"})
        self.assertEqual(list(compiled_a.parent.iterdir()), [compiled_a])
        self.assertEqual(list(compiled_b.parent.iterdir()), [compiled_b])

        self.assertEqual(default_compiled.exists(), existed_before)
        if existed_before:
            self.assertEqual(default_compiled.read_bytes(), before_bytes)
            self.assertEqual(default_compiled.stat().st_mtime_ns, before_mtime_ns)

    def test_explicit_pipeline_config_compiled_questions_path_is_honored(self):
        tax_path = _write_taxonomy(self.root / "tax.json", "vocal", "Vocal")
        custom_compiled = self.root / "explicit" / "custom_compiled.json"
        cfg = config.PipelineConfig(
            music_dir=self.root / "music",
            db_path=self.root / "index" / "sample.db",
            taxonomy_path=tax_path,
            compiled_questions_path=custom_compiled,
            proxy_url="",
            analyze_audio=False,
        )
        main._ensure_setup(cfg)
        self.assertTrue(custom_compiled.is_file())
        self.assertEqual(set(json.loads(custom_compiled.read_text(encoding="utf-8"))["questions"]), {"vocal"})


if __name__ == "__main__":
    unittest.main()
