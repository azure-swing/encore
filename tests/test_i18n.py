"""Offline regression tests for Encore multi-language localization (zh-CN / zh-TW / en / ja / ko / es / fr / de / ru)."""
from __future__ import annotations

import importlib.util
import os
import subprocess
import sys
import tempfile
import unittest
import wave
from pathlib import Path
from unittest.mock import patch

import numpy as np
from fastapi.testclient import TestClient

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
if str(ROOT / "backend") not in sys.path:
    sys.path.insert(0, str(ROOT / "backend"))

import db  # noqa: E402
import embeddings  # noqa: E402
from viewer import control, server as viewer_server  # noqa: E402

_spec = importlib.util.spec_from_file_location("check_i18n", ROOT / "scripts" / "check_i18n.py")
check_i18n = importlib.util.module_from_spec(_spec)
assert _spec and _spec.loader
_spec.loader.exec_module(check_i18n)


def _write_wav(path: Path, seconds: int = 62) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with wave.open(str(path), "wb") as audio:
        audio.setparams((1, 1, 8000, 0, "NONE", ""))
        audio.writeframes(b"\x80" * (8000 * seconds))


def _seed_isolated_db(root: Path) -> Path:
    db_path = root / "index" / "i18n_sample.db"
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
        ]
        conn.executemany(
            "INSERT OR REPLACE INTO taxonomy_questions (question_id, question_type, name, category, desc, meta_json) VALUES (?, ?, ?, ?, ?, '{}')",
            questions,
        )

        tracks = [
            ("Midnight Avenue", "Artist A", "Album 1", "japanese", "1980s", 4.2, 4.1, 0.92, 0.88, [0.9, 0.1, 0.2, 0.1]),
            ("Rain on Keys", "Artist B", "Album 2", "mandarin", "2000s", 2.1, 1.8, 0.95, 0.10, [0.2, 0.9, 0.1, 0.2]),
            ("Neon Coastline", "Artist C", "Album 3", "english", "1980s", 4.0, 3.9, 0.20, 0.91, [0.85, 0.2, 0.3, 0.1]),
            ("Quiet Prelude", "Artist D", "Album 4", "none_wordless", "2010s", 1.7, 2.2, 0.89, 0.05, [0.1, 0.85, 0.2, 0.3]),
        ]
        track_payloads = []
        for idx, (title, artist, album, lang, era, energy, valence, p_piano, p_city, vec) in enumerate(tracks, 1):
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
                    title, artist, album, 62 + idx, f"dedup-{idx}", 108.0 + idx * 5,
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
            track_payloads.append((tid, 108.0 + idx * 5, answers))
        conn.commit()
    finally:
        conn.close()

    for tid, bpm, answers in track_payloads:
        db.save_decision_result(
            db_path, tid, "gemini-decision-2", 0, {"answers": answers}, bpm=bpm, tag_version="1.6",
        )
    return db_path


class LocalizationTests(unittest.TestCase):
    def test_i18n_catalogue_and_references(self):
        errors, _ = check_i18n.validate()
        self.assertEqual(errors, [])

    def test_check_i18n_cjk_punctuation_and_js_comment_stripping(self):
        # Strings containing https://, //, or /* must not hide trailing hardcoded CJK punctuation.
        samples_with_bugs = [
            'const url = "https://example.com/a//b"; const suffix = "」。";',
            'const raw = "a // b /* c */"; const sep = "，";',
            'const re = /https?:\\/\\/[^/]+/; const end = "」。";',
            'const re = /[/*]/g; const dot = "。";',
            'const tpl = `https://example.com // keep\n${x /* 中文注释 */}」。`;',
        ]
        for src in samples_with_bugs:
            errors: list[str] = []
            check_i18n._check_js_source(src, "frontend/sample.js", errors)
            self.assertTrue(errors, f"Expected CJK punctuation error for: {src!r}")

        # Benign strings/regexes with https:// or // and real CJK comments must pass cleanly.
        clean_src = "\n".join([
            'const url = "https://example.com/path//segment"; // 中文注释」。',
            'const block = "/* keep */"; /* 多行注释\n * 含标点」。\n */',
            'const re = /https?:\\/\\/[^/]+/; // trailing comment 」。',
            'const html = `<!-- 顺手再翻 --><div>${ok /* 注释 */}</div>`;',
            'const ratio = a / b / c; // 除法后的注释',
        ])
        clean_errors: list[str] = []
        check_i18n._check_js_source(clean_src, "frontend/clean.js", clean_errors)
        self.assertEqual(clean_errors, [])
        self.assertIn("https://example.com/path//segment", check_i18n._strip_js_comments(clean_src))
        self.assertIn("/* keep */", check_i18n._strip_js_comments(clean_src))

        # Nested frontend/**/*.js files must be scanned via rglob("*.js").
        tmp = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        (tmp / "frontend" / "styles").mkdir(parents=True)
        (tmp / "frontend" / "nested").mkdir(parents=True)
        (tmp / "backend" / "viewer").mkdir(parents=True)
        (tmp / "frontend" / "index.html").write_text("<html></html>", encoding="utf-8")
        (tmp / "frontend" / "nested" / "bad.js").write_text(
            'const x = trText("missing.key") + "」。";\n',
            encoding="utf-8",
        )
        with patch.object(check_i18n, "ROOT", tmp):
            cjk_errors: list[str] = []
            ref_errors: list[str] = []
            check_i18n._check_hardcoded_cjk(cjk_errors)
            check_i18n._check_source_references(set(), ref_errors)
        self.assertTrue(any("frontend/nested/bad.js" in err for err in cjk_errors), cjk_errors)
        self.assertTrue(any("frontend/nested/bad.js" in err and "missing.key" in err for err in ref_errors), ref_errors)

    def test_non_cjk_locales_avoid_cjk_punctuation_in_fixed_keys(self):
        non_cjk = ("en", "es", "fr", "de", "ru")
        fixed_keys = (
            ("explore.json", "portrait.008"),
            ("almanac.json", "showcase-score.listSep"),
            ("almanac.json", "showcase-score.sentence"),
            ("shell.json", "selection.startPair"),
        )
        for loc in non_cjk:
            for fname, key in fixed_keys:
                data = check_i18n.json.loads(
                    (ROOT / "frontend" / "locales" / loc / fname).read_text(encoding="utf-8")
                )
                val = data[key]
                self.assertIsNone(
                    check_i18n.CJK_OR_PUNCT_RE.search(val),
                    f"Unexpected CJK/punctuation in {loc}/{fname}[{key!r}]: {val!r}",
                )

    def test_showcase_more_deep_dive_includes_tag_name(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        db_path = _seed_isolated_db(root)
        self.enterContext(patch.dict(os.environ, {
            "ENCORE_CONFIG_DIR": str(root / "config"),
            "ENCORE_STOP_FILE": "",
            "GEMINI_API_KEY": "",
        }))

        prev_db = getattr(viewer_server.app.state, "db_path", None)
        viewer_server.app.state.db_path = db_path
        try:
            with TestClient(viewer_server.app) as client:
                for loc in ("zh-CN", "en", "fr", "de", "es", "ru"):
                    resp = client.get("/api/showcase/more?page=1&seed=test", headers={"X-Encore-Language": loc})
                    self.assertEqual(resp.status_code, 200, f"{loc} /api/showcase/more failed: {resp.text}")
                    cards = resp.json().get("cards") or []
                    gem = next((c for c in cards if c.get("kind") == "gem_spotlight"), None)
                    self.assertIsNotNone(gem, f"Missing gem_spotlight card in {loc}: {cards}")
                    self.assertTrue(isinstance(gem.get("tag_name"), str) and gem["tag_name"].strip(), gem)
                    self.assertIn(gem["tag_name"], gem["kicker"])
        finally:
            if prev_db is None:
                if hasattr(viewer_server.app.state, "db_path"):
                    delattr(viewer_server.app.state, "db_path")
            else:
                viewer_server.app.state.db_path = prev_db

    def test_server_script_runs_standalone(self):
        env = dict(os.environ)
        env.pop("PYTHONPATH", None)
        proc = subprocess.run(
            [sys.executable, str(ROOT / "backend" / "viewer" / "server.py"), "--help"],
            capture_output=True,
            text=True,
            env=env,
            timeout=20,
            check=False,
        )
        self.assertEqual(proc.returncode, 0, proc.stderr)

    def test_api_and_guide_localization_roundtrip(self):
        root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        db_path = _seed_isolated_db(root)
        self.enterContext(patch.dict(os.environ, {
            "ENCORE_CONFIG_DIR": str(root / "config"),
            "ENCORE_STOP_FILE": "",
            "GEMINI_API_KEY": "",
        }))

        prev_db = getattr(viewer_server.app.state, "db_path", None)
        viewer_server.app.state.db_path = db_path
        all_locales = ("zh-CN", "zh-TW", "en", "ja", "ko", "es", "fr", "de", "ru")
        try:
            with TestClient(viewer_server.app) as client:
                # 1. Message catalogues
                for loc in all_locales:
                    res = client.get(f"/api/i18n/{loc}")
                    self.assertEqual(res.status_code, 200)
                    self.assertEqual(res.headers.get("cache-control"), "no-store")
                    self.assertGreater(len(res.json()), 2000)
                self.assertEqual(client.get("/api/i18n/xx").status_code, 404)

                # A second window can change how much audio is sent after the user saw the upload notice.
                settings = control.Preferences(directory=str(root), embed_mode="mean_pool")
                with patch.object(control, "load_settings", return_value=settings), \
                     patch.object(control, "get_api_key_value") as get_key:
                    for loc in all_locales:
                        response = client.post("/api/control/start", headers={"X-Encore-Language": loc},
                                               json={"kind": "embed", "embed_mode": "center"})
                        self.assertEqual(response.status_code, 409)
                        expected = client.get(f"/api/i18n/{loc}").json()["api.control.changedMode"]
                        self.assertEqual(response.json()["detail"], expected)
                    get_key.assert_not_called()

                # 2. Meta & lens localization + cluster canonical_name stability across switches
                metas = {
                    loc: client.get("/api/meta", headers={"X-Encore-Language": loc}).json()
                    for loc in all_locales
                }
                meta_zh = metas["zh-CN"]
                meta_zh_again = client.get("/api/meta", headers={"X-Encore-Language": "zh-CN"}).json()

                self.assertEqual(meta_zh["lenses"][0]["label"], "综合共鸣")
                for loc in all_locales:
                    if loc != "zh-CN":
                        self.assertNotEqual(metas[loc]["lenses"][0]["label"], meta_zh["lenses"][0]["label"])
                    self.assertEqual(
                        [c["canonical_name"] for c in meta_zh["clusters"]],
                        [c["canonical_name"] for c in metas[loc]["clusters"]],
                    )
                self.assertEqual(meta_zh_again["lenses"], meta_zh["lenses"])

                # 3. Facets catalog & cross-language tag search (Piano <-> 钢琴 <-> 피아노 <-> Рояль <-> Konzertflügel)
                cats = {
                    loc: client.get("/api/facets/catalog", headers={"X-Encore-Language": loc}).json()["items"]
                    for loc in all_locales
                }
                base_ids = {i["id"] for i in cats["zh-CN"]}
                for loc in all_locales:
                    self.assertEqual({i["id"] for i in cats[loc]}, base_ids)

                # Cross-language search across multiple scripts
                for query, hdr_loc in (
                    ("Piano", "zh-CN"),
                    ("钢琴", "en"),
                    ("피아노", "en"),
                    ("Рояль", "zh-CN"),
                    ("Konzertflügel", "es"),
                    ("平台鋼琴", "fr"),
                ):
                    sug = client.get(f"/api/facets/suggest?q={query}", headers={"X-Encore-Language": hdr_loc}).json()
                    self.assertTrue(
                        any(item["id"] == "inst_grand_piano" for item in sug["items"]),
                        f"Cross-language query {query!r} in {hdr_loc} missed inst_grand_piano",
                    )

                # Conventional music term preserved: City Pop stays "City Pop" across all locales
                for loc in all_locales:
                    city = next(i for i in cats[loc] if i["id"] == "city_pop")
                    self.assertEqual(city["label"], "City Pop", f"city_pop mismatch in {loc}")

                # 4. Core viewer endpoints & localized CSV export in all locales
                expected_csv_header = {
                    "zh-CN": "标题",
                    "zh-TW": "標題",
                    "en": "Title",
                    "ja": "タイトル",
                    "ko": "제목",
                    "es": "Título",
                    "fr": "Titre",
                    "de": "Titel",
                    "ru": "Название",
                }
                for loc in all_locales:
                    hdrs = {"X-Encore-Language": loc}
                    for url in ("/api/galaxy", "/api/home", "/api/crate", "/api/showcase", "/api/track/1", "/api/roam/1", "/api/bridge?src=1&dst=2"):
                        resp = client.get(url, headers=hdrs)
                        self.assertEqual(resp.status_code, 200, f"{loc} {url} failed: {resp.text}")
                    csv_resp = client.post("/api/export/csv", json={"track_ids": [1, 2]}, headers=hdrs)
                    self.assertEqual(csv_resp.status_code, 200)
                    first_line = csv_resp.text.splitlines()[0]
                    self.assertIn(expected_csv_header[loc], first_line)

                # 5. Offline user guides
                for loc in all_locales:
                    g = client.get(f"/guide?lang={loc}")
                    self.assertEqual(g.status_code, 200)
                    self.assertIn(f'<html lang="{loc}">', g.text)

                # 6. Localized 400 error & invalid-locale fallback to zh-CN
                err_zh = client.get("/api/facets/values?kind=tag&key=__missing__", headers={"X-Encore-Language": "zh-CN"}).json()["detail"]
                for loc in all_locales:
                    if loc == "zh-CN":
                        continue
                    err_loc = client.get("/api/facets/values?kind=tag&key=__missing__", headers={"X-Encore-Language": loc}).json()["detail"]
                    self.assertNotEqual(err_zh, err_loc, f"Error detail identical to zh-CN in {loc}")
                err_bad = client.get("/api/facets/values?kind=tag&key=__missing__", headers={"X-Encore-Language": "xx-XX"}).json()["detail"]
                self.assertEqual(err_bad, err_zh)
        finally:
            if prev_db is None:
                if hasattr(viewer_server.app.state, "db_path"):
                    delattr(viewer_server.app.state, "db_path")
            else:
                viewer_server.app.state.db_path = prev_db


if __name__ == "__main__":
    unittest.main()
