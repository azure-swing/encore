"""In-memory music association, explanation, path-finding, and galaxy engine.

Reads ``music_tags.db`` strictly in read-only mode (``?mode=ro``) so the user's
tagged library is never modified. Combines 3072-dim Gemini audio embeddings with
v1.5 MIR tags (58 scores, 577 visible binary probabilities, 5 visible choices,
and local BPM) using IDF rarity weighting for genuinely surprising explanations.
"""

from __future__ import annotations

from copy import copy
from viewer.i18n import DEFAULT, LANGUAGES, aliases, language, messages, msg

import gzip
import hashlib
import heapq
import json
import math
import random
import re
import sqlite3
import struct
import uuid
from pathlib import Path
from typing import Any

import numpy as np

from config import DEFAULT_TAXONOMY_PATH, MIN_DURATION_SEC
from viewer import projections
from viewer.cache import save_cache
from viewer.facets import FacetIndex
from viewer.similarity import Similarity
from threading import Lock
from catalog import catalogue_rows, load_vectors, raw_cursor, snapshot, tables_in
from metadata import artist_and_title
from taxonomy_adapter import load_and_adapt_taxonomy

IMAGE_MEAN_MODEL = "gemini-embedding-2"
IMAGE_MEAN_PATH = Path(__file__).resolve().parent / "data" / "gemini-embedding-2-image-mean-24.npy"
_UNRESOLVED = object()

# Fields hidden from frontend display by default
HIDDEN_CHOICE_IDS = {"vocal_gender", "vocal_count", "vocal_type"}
HIDDEN_NOUL_IDS = {"voc_choir_backing", "voc_ensemble_unison", "voc_voice_switching"}

GENRE_CATEGORIES = {
    "pop_rock_indie",
    "electronic_dance_internet",
    "jazz_funk_soul_hiphop",
    "classical_score_experimental",
    "folk_country",
    "metal_hardcore",
    "world_regional_dance",
}
TIMBRE_CATEGORIES = {"instruments_timbres", "production_structure", "vocals"}
GENERIC_CATEGORIES = {"macro_genres"}

CHOICE_FIELDS = (
    ("language", "vocal_language"), ("era", "era_sonic_feel"), ("tonality", "tonality_mode"),
    ("meter", "meter_groove"), ("recording", "recording_context"),
)

CATEGORY_LABELS_ZH = {
    "base": "基础声学",
    "mood": "情绪",
    "mood_axis": "情绪轴",
    "mood_tag": "氛围",
    "scene": "场景",
    "macro_genres": "主要流派",
    "pop_rock_indie": "流行摇滚",
    "electronic_dance_internet": "电子",
    "jazz_funk_soul_hiphop": "爵士放克",
    "classical_score_experimental": "古典实验",
    "folk_country": "民谣乡村",
    "metal_hardcore": "金属硬核",
    "world_regional_dance": "世界律动",
    "instruments_timbres": "乐器音色",
    "production_structure": "制作结构",
    "vocals": "唱法质感",
    "choice": "属性",
}

CHOICE_LABELS_ZH: dict[str, str] = {
    "era_sonic_feel": "年代听感",
    "meter_groove": "节拍律动",
    "recording_context": "声场形态",
    "tonality_mode": "主导调性",
    "vocal_language": "演唱语言",
}

CHOICE_VALUE_ZH: dict[str, dict[str, str]] = {
    "vocal_language": {
        "japanese": "日语",
        "english": "英语",
        "mandarin": "国语",
        "cantonese": "粤语",
        "chinese_dialect": "汉语方言",
        "korean": "韩语",
        "french": "法语",
        "spanish": "西语",
        "portuguese": "葡语",
        "italian": "意大利语",
        "latin": "拉丁语",
        "german_nordic": "德语/北欧语",
        "slavic": "俄语/斯拉夫语",
        "arabic_middle_east": "阿拉伯/中东语",
        "south_asian": "印地/南亚语",
        "southeast_asian": "东南亚语",
        "none_wordless": "纯音乐/无词",
        "multilingual_other": "多语混唱",
        "constructed_gibberish": "架空语/拟声",
    },
    "era_sonic_feel": {
        "era_pre_1960s": "1960前复古",
        "era_1960s_1970s": "60–70年代",
        "era_1980s": "80年代",
        "era_1990s": "90年代",
        "era_2000s": "2000s 千禧",
        "era_2010s": "2010s 质感",
        "era_2020s_modern": "2020s 现代",
        "era_timeless_acoustic": "经典原声",
    },
    "meter_groove": {
        "straight_4_4": "4/4 拍",
        "swing_shuffle": "摇摆切分",
        "waltz_3_4": "3/4 华尔兹",
        "compound_6_8": "6/8 复拍",
        "march_2_4": "2/4 进行曲",
        "odd_meter": "奇数拍",
        "beatless": "自由无拍",
        "polymeter_shifting": "变拍/复拍",
    },
    "tonality_mode": {
        "major_bright": "大调明亮",
        "minor_dark": "小调暗色",
        "ambiguous_modulating": "转调/游移",
        "atonal_dissonant": "无调性",
        "percussive_non_pitched": "纯打击乐",
    },
    "recording_context": {
        "studio_polished": "录音棚精制",
        "daw_pure_synthetic": "纯电子制作",
        "live_audience": "现场实录",
        "acoustic_room": "原声空间",
        "lofi_raw_tape": "Lo-Fi 磁带",
        "archival_mono_vintage": "老唱片单声道",
    },
}

def lens_meta():
    return [
        {"id": "hybrid", "label": msg("api.engine.001"), "short": msg("api.engine.002"), "color": "#e5a654", "desc": msg("api.engine.003")},
        {"id": "vector", "label": msg("api.engine.004"), "short": msg("charts.017"), "color": "#6c9bd2", "desc": msg("api.engine.005")},
        {"id": "mood", "label": msg("api.engine.006"), "short": msg("library.045"), "color": "#c97da0", "desc": msg("api.engine.007")},
        {"id": "timbre", "label": msg("api.engine.008"), "short": msg("api.engine.009"), "color": "#6fb39a", "desc": msg("api.engine.010")},
        {"id": "contrast", "label": msg("api.engine.011"), "short": msg("showcase-score.076"), "color": "#d97c6c", "desc": msg("api.engine.012")},
    ]

CLUSTER_PALETTE = [
    "#d47575",  # 0 珊瑚红
    "#5cb3a3",  # 1 海青
    "#688fd4",  # 2 钴蓝
    "#d4935e",  # 3 暖橘
    "#9b78cf",  # 4 鸢尾紫
    "#d484a9",  # 5 蔷薇粉
    "#91bd68",  # 6 苔柠绿
    "#ccb868",  # 7 香槟金
    "#64b3cf",  # 8 天青
    "#60b07b",  # 9 翡翠绿
    "#d4ab88",  # 10 杏桃暖
    "#b4bac7",  # 11 月银
    "#c27cc7",  # 12 兰粉
    "#8e9ad4",  # 13 雾矢车菊
]

MAP_MOOD_PALETTE: dict[str, str] = {
    "mood_empowering": "#e8cb68",
    "mood_bittersweet": "#6a96e0",
    "mood_romantic_sweet": "#ec8cb8",
    "mood_dreamy": "#b084e3",
    "mood_groovy_sexy": "#e89b5c",
    "mood_aggressive": "#e87373",
    "mood_theatrical": "#dce1ec",
    "mood_hypnotic": "#62c5e8",
    "mood_mysterious": "#59c4b0",
    "mood_nostalgic": "#d9b38c",
    "mood_euphoric": "#9fd16b",
    "mood_eerie_creepy": "#d97ee0",
    "__default__": "#4c5261",
}

MAP_LANG_PALETTE: dict[str, str] = {
    "japanese": "#6fb3e8",
    "english": "#e89b5c",
    "none_wordless": "#70c994",
    "mandarin": "#e87373",
    "cantonese": "#a67be8",
    "multilingual_other": "#e6cf6a",
    "korean": "#ec8cb8",
    "__unknown__": "#4c5261",
}

MAP_ERA_ORDER: list[str] = [
    "era_pre_1960s",
    "era_1960s_1970s",
    "era_1980s",
    "era_1990s",
    "era_2000s",
    "era_2010s",
    "era_2020s_modern",
    "era_timeless_acoustic",
]

MAP_ERA_PALETTE: dict[str, str] = {
    "era_pre_1960s": "#c48d5e",
    "era_1960s_1970s": "#e89b5c",
    "era_1980s": "#ec8cb8",
    "era_1990s": "#a67be8",
    "era_2000s": "#6a96e0",
    "era_2010s": "#59c4b0",
    "era_2020s_modern": "#e6cf6a",
    "era_timeless_acoustic": "#d8dce6",
    "__unknown__": "#4c5261",
}

def map_bpm_bands():
    return [
        {"id": "slow", "label": msg("map.048"), "color": "#6a96e0"},
        {"id": "mid_slow", "label": msg("map.049"), "color": "#62c5e8"},
        {"id": "mid", "label": msg("map.050"), "color": "#78c99d"},
        {"id": "fast", "label": msg("map.051"), "color": "#e6cf6a"},
        {"id": "very_fast", "label": msg("map.052"), "color": "#e87b68"},
        {"id": "unknown", "label": msg("map.053"), "color": "#4c5261"},
    ]

# Deprecated static set kept empty for import compatibility.
# Common/uninformative tags are now detected dynamically per database via DF/IDF.
BORING_EXPLAIN_TAGS: frozenset[str] = frozenset()


def seed_int(seed: str | None, salt: str = "", default: int = 42) -> int:
    """Derive a deterministic 64-bit integer seed from a string seed and salt."""
    if seed is None or not str(seed).strip():
        return default
    digest = hashlib.sha256(f"{seed}:{salt}".encode("utf-8")).digest()
    return int.from_bytes(digest[:8], "big")


_DARK_CLUSTER_WORDS = ("神秘", "幽深", "恐怖", "悬疑", "惊悚", "激进", "愤怒", "诡异", "哀伤", "忧郁")
_LIGHT_CLUSTER_WORDS = ("诙谐", "喜剧", "甜蜜", "浪漫", "元气", "萌", "欢快", "俏皮")


def _cluster_words_clash(a: str, b: str) -> bool:
    a_dark = any(k in a for k in _DARK_CLUSTER_WORDS)
    a_light = any(k in a for k in _LIGHT_CLUSTER_WORDS)
    b_dark = any(k in b for k in _DARK_CLUSTER_WORDS)
    b_light = any(k in b for k in _LIGHT_CLUSTER_WORDS)
    return (a_dark and b_light) or (a_light and b_dark)


def _short_zh(name: str) -> str:
    if " / " in name:
        return name.rsplit(" / ", 1)[-1].strip()
    return name.strip()


def _trim_pill(text: str, max_len: int = 10) -> str:
    """Keep concise pill text readable without chopping compound Chinese terms mid-word."""
    s = (text or "").strip()
    if len(s) <= max_len:
        return s
    if "—" in s and len(s) <= 12:
        return s
    cleaned = _clean_cluster_word(s, max_len=max_len)
    return cleaned if len(cleaned) <= max_len else cleaned[: max_len - 1] + "…"


def _clean_cluster_word(text: str, max_len: int = 8) -> str:
    text = text.strip()
    if "与" in text and len(text) > max_len:
        text = text.split("与", 1)[0].strip()
    return text[:max_len]


def _short_en(name: str) -> str:
    if " / " in name:
        return name.split(" / ", 1)[0].strip()
    return ""


def _artist_tokens(artist: str | None) -> set[str]:
    if not artist or artist == "未知艺人":
        return set()
    cleaned = artist.lower().strip()
    parts = re.split(r"[/,&、;；]| feat\.? | ft\.? | with | x |×", cleaned)
    tokens = {p.strip() for p in parts if len(p.strip()) >= 2}
    if not tokens and cleaned:
        tokens.add(cleaned)
    return tokens


def _row_normalize(mat: np.ndarray) -> np.ndarray:
    if mat.ndim != 2 or mat.shape[0] == 0 or mat.shape[1] == 0:
        rows = mat.shape[0] if mat.ndim >= 1 else 0
        return np.zeros((rows, 0), dtype=np.float32)
    norms = np.linalg.norm(mat, axis=1, keepdims=True)
    norms = np.where(norms > 1e-8, norms, 1.0)
    return (mat / norms).astype(np.float32, copy=False)


def _load_default_taxonomy_rows() -> tuple[set[str], list[dict[str, str]]]:
    if not DEFAULT_TAXONOMY_PATH.is_file():
        return set(), []
    try:
        _, metas = load_and_adapt_taxonomy(DEFAULT_TAXONOMY_PATH)
    except Exception:
        return set(), []
    rows = [
        {
            "question_id": m.question_id,
            "question_type": m.question_type,
            "name": m.name,
            "category": m.category,
            "desc": m.desc,
        }
        for m in sorted(metas.values(), key=lambda x: (x.category, x.question_id))
    ]
    return set(metas.keys()), rows


class MusicEngine:
    """Loads the tagged library + audio vectors into RAM using O(N·D) feature matrices."""

    def __init__(self, db_path: Path, cache_dir: Path, *, empty: bool = False) -> None:
        self.db_path = db_path
        self.cache_dir = cache_dir
        self.revision: str = uuid.uuid4().hex
        self._projection_lock = Lock()
        self._galaxy_lock = Lock()
        self._galaxy_gzip: bytes | None = None
        self._locale = DEFAULT
        self._views = {}
        self._views_lock = Lock()
        self._proj_feat_lock = Lock()
        self._proj_feat_state: list[np.ndarray | None] = [None]
        self._modality_lock = Lock()
        self._emb_centered_state: list[Any] = [_UNRESOLVED]
        self._load(empty)

    def localized(self) -> MusicEngine:
        """Share the index, projections, confidence cache and scores across UI languages."""
        locale = language.get()
        if locale == self._locale:
            return self
        with self._views_lock:
            if locale not in self._views:
                view = copy(self)
                view._views = {}
                view._locale = locale
                view._galaxy_gzip = None
                view._localize_labels()
                self._views[locale] = view
            return self._views[locale]

    def _localize_labels(self) -> None:
        labels = messages(self._locale)
        names = {"声景": msg("family.soundscape")}
        for attr in ("choice_qs", "score_qs", "noul_qs"):
            translated = []
            for q in getattr(self, attr):
                name = labels.get("tax." + q["id"], q["name"])
                names[q["name"]] = name
                item = dict(q, name=name)
                if "category_zh" in q:
                    item["category_zh"] = labels.get("category." + q["category"], q["category_zh"])
                translated.append(item)
            setattr(self, attr, translated)
        self.common_explain_tag_names = {q["name"] for q in self.noul_qs if q["is_common"]}

        # Translate only the tag fragments originally chosen by _describe_clusters.
        # Preserve the original name as the identity in previously saved smart lists.
        clusters = []
        for c in self.clusters:
            words = {}
            for tag in (c["mood_label"], c["scene_label"], *c["tags"]):
                for short in (_clean_cluster_word(tag, 6), _clean_cluster_word(tag, 8),
                              _clean_cluster_word(tag.split("配乐")[0], 6)):
                    if short:
                        words[short] = names.get(tag, tag)
            base, sep, suffix = c["name"].partition(" #")
            if base == "本地曲库":
                title = msg("family.local")
            elif base.startswith("听感分组 "):
                title = msg("family.group", base.split()[-1])
            else:
                title = " · ".join(words.get(w, w) for w in base.split(" · "))
            clusters.append(dict(c, canonical_name=c["name"], name=title + sep + suffix,
                                 tags=[names.get(t, t) for t in c["tags"]],
                                 mood_label=names.get(c["mood_label"], c["mood_label"]),
                                 scene_label=names.get(c["scene_label"], c["scene_label"])))
        self.clusters = clusters
        self.tracks = [dict(t) for t in self.tracks]
        for t in self.tracks:
            t["cluster_name"] = (clusters[t["cluster_id"]]["name"]
                                 if t["has_tags"] or t["has_embedding"] else msg("family.track"))
            for field, qid in CHOICE_FIELDS:
                t[field + "_zh"] = self.choice_label(qid, t[field])
        self._build_track_summaries()

    def _read_catalogue(self, conn: sqlite3.Connection | None) -> None:
        active_qids, fallback_q_rows = _load_default_taxonomy_rows()
        tables = tables_in(conn)
        track_rows = []
        self.total_db_tracks = self.dup_count = self.short_count = 0
        if "tracks" in tables:
            track_rows, counts = catalogue_rows(conn)
            self.total_db_tracks = counts["total"]
            self.dup_count = counts["duplicates"]
            self.short_count = counts["short"]

        tagged = {r["id"] for r in track_rows if r["status"] == "done"}
        self.embedding_model, self.embed_dim, vectors = "", 0, {}
        if "track_embeddings" in tables:
            self.embedding_model, self.embed_dim, vectors = load_vectors(conn, {r["id"] for r in track_rows})

        q_rows = []
        if "taxonomy_questions" in tables:
            q_rows = conn.execute(
                "SELECT question_id, question_type, name, category, desc FROM taxonomy_questions ORDER BY category, question_id"
            ).fetchall()
        q_rows = q_rows or fallback_q_rows
        has_packs = "track_decision_packs" in tables and "decision_layouts" in tables
        layout_rows: dict[int, tuple[list[str], list[str]]] = {}
        if has_packs and tagged:
            for lid, s_json, n_json in raw_cursor(conn).execute(
                "SELECT layout_id, score_qids_json, noul_qids_json FROM decision_layouts"
            ):
                layout_rows[int(lid)] = (json.loads(s_json), json.loads(n_json))

        # Keep taxonomy entries referenced by any stored decision layout alongside the active taxonomy.
        if active_qids:
            for score_ids, noul_ids in layout_rows.values():
                active_qids.update(score_ids)
                active_qids.update(noul_ids)
            q_rows = [q for q in q_rows if q["question_id"] in active_qids]

        self.tracks: list[dict[str, Any]] = []
        self.id_to_idx: dict[int, int] = {}
        self.artist_tokens: list[set[str]] = []
        self.emb_mat = np.zeros((len(track_rows), self.embed_dim), dtype=np.float32)
        self.has_emb_mask = np.zeros(len(track_rows), dtype=bool)
        self.has_tags = np.zeros(len(track_rows), dtype=bool)
        for idx, r in enumerate(track_rows):
            tid = int(r["id"])
            seg_mode = "none"
            if tid in vectors:
                self.emb_mat[idx], seg_mode = vectors.pop(tid)
                self.has_emb_mask[idx] = True
            self.has_tags[idx] = tid in tagged

            artist, title = artist_and_title(r["file_name"], r["title"] or "", r["artist"] or "")
            title = title or Path(r["file_name"]).stem
            artist = artist or "未知艺人"
            album = (r["album"] or "").strip()
            dur_sec = float(r["duration_sec"] or 0.0)
            raw_chorus = r["chorus_start_sec"]
            chorus_sec = round(float(raw_chorus), 2) if (raw_chorus is not None and dur_sec >= MIN_DURATION_SEC and 0 <= raw_chorus < dur_sec) else None
            preview_sec = round(max(0.0, chorus_sec - 2.0), 2) if chorus_sec is not None else 0.0
            self.tracks.append(
                {
                    "id": tid,
                    "idx": idx,
                    "title": title,
                    "artist": artist,
                    "album": album,
                    "duration_sec": dur_sec,
                    "bpm": round(float(r["bpm"]), 1) if r["bpm"] is not None else None,
                    "chorus_start_sec": chorus_sec,
                    "chorus_method": r["chorus_method"],
                    "preview_start_sec": preview_sec,
                    "ext": r["ext"],
                    "rel_dir": r["rel_dir"],
                    "file_name": r["file_name"],
                    "file_path": r["file_path"],
                    "tag_version": r["tag_version"],
                    "has_tags": tid in tagged,
                    "embed_mode": seg_mode,
                    "has_embedding": bool(self.has_emb_mask[idx]),
                    "has_cover": None,
                }
            )
            self.id_to_idx[tid] = idx
            self.artist_tokens.append(_artist_tokens(artist))

        self.n = len(self.tracks)
        self.tagged_count = int(self.has_tags.sum())
        self.emb_count = int(self.has_emb_mask.sum())

        self.score_qs: list[dict[str, Any]] = []
        self.noul_qs: list[dict[str, Any]] = []
        self.choice_qs: list[dict[str, Any]] = []
        score_id_to_col: dict[str, int] = {}
        noul_id_to_col: dict[str, int] = {}
        # Prefer latest display names from local taxonomy JSON without mutating read-only music_tags.db
        latest_name_by_qid = {r["question_id"]: r["name"] for r in fallback_q_rows}

        for r in q_rows:
            qid = r["question_id"]
            qtype = r["question_type"]
            cat = r["category"]
            disp_raw = latest_name_by_qid.get(qid) or r["name"]
            if qtype == "choice":
                if qid in HIDDEN_CHOICE_IDS:
                    continue
                self.choice_qs.append(
                    {
                        "id": qid,
                        "name": CHOICE_LABELS_ZH.get(qid, _short_zh(disp_raw)),
                        "raw_name": disp_raw,
                        "category": cat,
                    }
                )
            elif qtype == "score":
                col = len(self.score_qs)
                score_id_to_col[qid] = col
                self.score_qs.append(
                    {
                        "id": qid,
                        "col": col,
                        "name": _short_zh(disp_raw),
                        "en": _short_en(disp_raw),
                        "category": cat,
                        "category_zh": CATEGORY_LABELS_ZH.get(cat, cat),
                    }
                )
            elif qtype == "noul":
                if qid in HIDDEN_NOUL_IDS:
                    continue
                col = len(self.noul_qs)
                noul_id_to_col[qid] = col
                self.noul_qs.append(
                    {
                        "id": qid,
                        "col": col,
                        "name": _short_zh(disp_raw),
                        "en": _short_en(disp_raw),
                        "category": cat,
                        "category_zh": CATEGORY_LABELS_ZH.get(cat, cat),
                        "is_generic": cat in GENERIC_CATEGORIES,
                        "is_genre": cat in GENRE_CATEGORIES,
                        "is_timbre": cat in TIMBRE_CATEGORIES,
                    }
                )

        self.score_id_to_col = score_id_to_col
        self.noul_id_to_col = noul_id_to_col
        self.base_cols = [q["col"] for q in self.score_qs if q["category"] == "base"]
        self.mood_axis_cols = [q["col"] for q in self.score_qs if q["category"] == "mood_axis"]
        self.mood_cols = [q["col"] for q in self.score_qs if q["category"] == "mood"]
        self.scene_cols = [q["col"] for q in self.score_qs if q["category"] == "scene"]
        self.mood_tag_cols = [q["col"] for q in self.noul_qs if q["category"] == "mood_tag"]
        self.genre_cols = [q["col"] for q in self.noul_qs if q["is_genre"]]
        self.timbre_cols = [q["col"] for q in self.noul_qs if q["is_timbre"]]

        # 4-6. Load decisions via zero-copy binary packs.
        self.score_mat = np.zeros((self.n, len(self.score_qs)), dtype=np.float32)
        self.noul_mat = np.zeros((self.n, len(self.noul_qs)), dtype=np.float32)
        # A question missing from an older layout is different from an answer of zero.
        self.score_present = np.zeros(self.score_mat.shape, dtype=bool)
        self.noul_present = np.zeros(self.noul_mat.shape, dtype=bool)
        self.choices: list[dict[str, str]] = [{} for _ in range(self.n)]
        choice_df: dict[str, dict[str, int]] = {}

        if has_packs and tagged and layout_rows:
            # Precompute vectorized column index mappings per layout once.
            layout_maps: dict[int, tuple[int, np.ndarray, np.ndarray, bool, int, np.ndarray, np.ndarray, bool]] = {}
            n_scores = len(self.score_qs)
            n_nouls = len(self.noul_qs)
            for lid, (s_qids, n_qids) in layout_rows.items():
                s_pairs = [(i, score_id_to_col[qid]) for i, qid in enumerate(s_qids) if qid in score_id_to_col]
                n_pairs = [(i, noul_id_to_col[qid]) for i, qid in enumerate(n_qids) if qid in noul_id_to_col]
                s_src = np.asarray([p[0] for p in s_pairs], dtype=np.intp)
                s_dst = np.asarray([p[1] for p in s_pairs], dtype=np.intp)
                n_src = np.asarray([p[0] for p in n_pairs], dtype=np.intp)
                n_dst = np.asarray([p[1] for p in n_pairs], dtype=np.intp)
                s_ident = (
                    len(s_qids) == n_scores
                    and s_src.size == n_scores
                    and np.array_equal(s_src, s_dst)
                )
                n_ident = (
                    len(n_qids) == n_nouls
                    and n_src.size == n_nouls
                    and np.array_equal(n_src, n_dst)
                )
                layout_maps[lid] = (len(s_qids), s_src, s_dst, s_ident, len(n_qids), n_src, n_dst, n_ident)

            for tid, lid, choices_raw, scores_blob, nouls_blob in raw_cursor(conn).execute(
                "SELECT track_id, layout_id, choices_json, scores_blob, nouls_blob FROM track_decision_packs"
            ):
                if tid not in tagged:
                    continue
                idx = self.id_to_idx.get(tid)
                lmap = layout_maps.get(lid)
                if idx is None or lmap is None:
                    continue
                s_len, s_src, s_dst, s_ident, n_len, n_src, n_dst, n_ident = lmap
                if isinstance(scores_blob, (bytes, memoryview)) and len(scores_blob) == s_len * 4:
                    s_arr = np.frombuffer(scores_blob, dtype="<f4")
                    if s_ident:
                        finite = np.isfinite(s_arr)
                        self.score_present[idx] = finite
                        self.score_mat[idx] = np.where(finite, s_arr, np.float32(0.0))
                    elif s_src.size:
                        vals = s_arr[s_src]
                        finite = np.isfinite(vals)
                        self.score_present[idx, s_dst] = finite
                        self.score_mat[idx, s_dst] = np.where(finite, vals, np.float32(0.0))
                if isinstance(nouls_blob, (bytes, memoryview)) and len(nouls_blob) == n_len * 4:
                    n_arr = np.frombuffer(nouls_blob, dtype="<f4")
                    if n_ident:
                        finite = np.isfinite(n_arr)
                        self.noul_present[idx] = finite
                        self.noul_mat[idx] = np.where(finite, n_arr, np.float32(0.0))
                    elif n_src.size:
                        vals = n_arr[n_src]
                        finite = np.isfinite(vals)
                        self.noul_present[idx, n_dst] = finite
                        self.noul_mat[idx, n_dst] = np.where(finite, vals, np.float32(0.0))
                if choices_raw:
                    ch_dict = json.loads(choices_raw)
                    for qid, val in ch_dict.items():
                        if qid in HIDDEN_CHOICE_IDS:
                            continue
                        val_s = str(val)
                        self.choices[idx][qid] = val_s
                        counts = choice_df.setdefault(qid, {})
                        counts[val_s] = counts.get(val_s, 0) + 1

        if self.tagged_count and self.score_qs:
            present = self.score_present & self.has_tags[:, None]
            counts = np.count_nonzero(present, axis=0)
            safe_counts = np.where(counts > 0, counts, 1)
            scores_f64 = np.where(present, self.score_mat.astype(np.float64), 0.0)
            col_mean = scores_f64.sum(axis=0) / safe_counts
            diff = np.where(present, scores_f64 - col_mean, 0.0)
            col_std = np.sqrt((diff * diff).sum(axis=0) / safe_counts)
            denom = np.where(col_std > 1e-4, col_std, 1.0)
            self.score_z = np.where(present, diff / denom, 0.0).astype(np.float32)
        else:
            self.score_z = np.zeros_like(self.score_mat)

        # IDF rarity weights & dynamic corpus-specific common-tag detection
        df = np.count_nonzero(self.noul_present & (self.noul_mat >= 0.55), axis=0).astype(np.float32)
        self.noul_idf = np.maximum(0.1, np.log((self.tagged_count + 1.0) / (df + 2.0)) + 0.35).astype(np.float32)
        self.common_explain_tag_ids: set[str] = set()
        self.common_explain_tag_names: set[str] = set()
        for q in self.noul_qs:
            col = q["col"]
            q_df = float(df[col])
            rate = q_df / max(1, self.tagged_count)
            q["df"] = int(q_df)
            q["idf"] = round(float(self.noul_idf[col]), 3)
            is_high_freq = self.tagged_count >= 10 and rate >= 0.45
            is_mid_freq = self.tagged_count >= 10 and rate >= 0.28
            q["is_common"] = bool(q["is_generic"] or is_high_freq)
            if q["is_common"]:
                q["explain_penalty"] = 0.28
                self.common_explain_tag_ids.add(q["id"])
                self.common_explain_tag_names.add(q["name"])
            elif is_mid_freq:
                q["explain_penalty"] = 0.5
            else:
                q["explain_penalty"] = 1.0

        self.choice_df = choice_df
        self.facets = FacetIndex(self, conn)

        # Attach quick choice labels to track objects
        for track, choices in zip(self.tracks, self.choices):
            for key, qid in CHOICE_FIELDS:
                track[key] = choices.get(qid, "")
                track[key + "_zh"] = self.choice_label(qid, track[key])

    def _load(self, empty: bool) -> None:
        if empty:
            self._read_catalogue(None)
        else:
            with snapshot(self.db_path) as conn:
                self._read_catalogue(conn)

        # 7. Build compact O(N·D) normalized feature matrices (avoids 8 dense N×N matrices in RAM)
        mood_score_cols = self.mood_axis_cols or self.mood_cols
        if self.mood_axis_cols and self.mood_cols:
            has_axis = self.score_present[:, self.mood_axis_cols].any(axis=1)
            if bool((self.has_tags & ~has_axis).any()):
                mood_score_cols = list(dict.fromkeys([*self.mood_axis_cols, *self.mood_cols]))
        mood = self.score_z[:, mood_score_cols]
        if self.mood_axis_cols and self.mood_tag_cols:
            mood = np.hstack([mood, self.noul_mat[:, self.mood_tag_cols] * 1.4])
        self._norm_mood = _row_normalize(mood)
        self._norm_scene = _row_normalize(self.score_z[:, self.scene_cols])
        self._norm_base = _row_normalize(self.score_z[:, self.base_cols])

        weighted = self.noul_mat - 0.30
        np.maximum(weighted, 0, out=weighted)
        weighted *= self.noul_idf
        self._norm_genre = _row_normalize(weighted[:, self.genre_cols])
        self._norm_timbre = _row_normalize(weighted[:, self.timbre_cols])
        # Keep only the normalized tag projection when vectors do not cover the library.
        if self.emb_count < self.n and (self.tagged_count or self.emb_count):
            weighted *= 0.35
            tag_features = np.hstack([self.score_z, weighted])
            self._tag_projection = (_row_normalize(tag_features) if tag_features.shape[1]
                                    else np.ones((self.n, 2), dtype=np.float32))
            del tag_features
        del weighted

        self._build_groove_features()
        self.similarity = Similarity(
            self.tracks, self.has_tags, self.has_emb_mask, self.emb_mat,
            self._norm_mood, self._norm_timbre, self._norm_genre,
        )

        # Global centroid & outlier score over embedded tracks
        if self.emb_count:
            vectors = self.emb_mat if self.emb_count == self.n else self.emb_mat[self.has_emb_mask]
            self._audio_mean = vectors.mean(axis=0)
            del vectors
            norm = float(np.linalg.norm(self._audio_mean))
            centroid = self._audio_mean / norm if norm > 1e-8 else self._audio_mean
            self.outlier_scores = 1.0 - self.emb_mat @ centroid
            self.outlier_scores[~self.has_emb_mask] = 0.0
        else:
            self.outlier_scores = np.zeros(self.n, dtype=np.float32)

        # Optional cross-modal double-centering centroids (falls back to raw cosine if absent)
        self._load_modality_centroids()

        # 8. Build/load galaxy map & song families
        self._build_or_load_galaxy()

        # 9. Build compact k-NN adjacency list & top-3 hover constellation neighbors
        self._build_knn_graph()

        # 10. Precompute top moods/scenes/tags for each track (super fast cards & search)
        self._build_track_summaries()

    def _build_groove_features(self) -> None:
        # NaN excludes missing tempo from every numeric range, including a zero lower bound.
        self._bpms = np.array([t["bpm"] for t in self.tracks], dtype=np.float64)
        bpms = self._bpms.astype(np.float32)
        self._valid_bpm = bpms > 20.0
        self._log_bpm = np.where(self._valid_bpm, np.log2(np.maximum(bpms, 1.0)), 0.0).astype(np.float32)
        g_ids = ["danceability_groove", "energy_intensity", "arrangement_density", "electronic_ratio"]
        g_cols = [self.score_id_to_col[gid] for gid in g_ids if gid in self.score_id_to_col]
        self._norm_groove = _row_normalize(self.score_z[:, g_cols])
        self._meters = np.array([t["meter"] for t in self.tracks])

    # ------------------------------------------------------------------
    # Fast O(N·D) Row & O(D) Pair Similarity Primitives
    # ------------------------------------------------------------------
    def is_common_tag(self, q_or_name: dict[str, Any] | str) -> bool:
        """Return True if a tag is dynamically flagged as generic/ubiquitous in this DB."""
        if isinstance(q_or_name, dict):
            return bool(
                q_or_name.get("is_common")
                or q_or_name.get("is_generic")
                or q_or_name.get("id") in self.common_explain_tag_ids
                or q_or_name.get("name") in self.common_explain_tag_names
            )
        return q_or_name in self.common_explain_tag_names or q_or_name in self.common_explain_tag_ids

    def _vec_sim_row(self, i: int) -> np.ndarray:
        if self.n == 0 or self.embed_dim == 0 or not self.has_emb_mask[i]:
            return np.zeros(self.n, dtype=np.float32)
        return self.emb_mat @ self.emb_mat[i]

    def _vec_sim_pair(self, i: int, j: int) -> float:
        if self.embed_dim == 0 or not (self.has_emb_mask[i] and self.has_emb_mask[j]):
            return 0.0
        return float(np.dot(self.emb_mat[i], self.emb_mat[j]))

    def _mood_sim_row(self, i: int) -> np.ndarray:
        if self._norm_mood.shape[1] == 0:
            return self._vec_sim_row(i)
        return self._norm_mood @ self._norm_mood[i]

    def _mood_sim_pair(self, i: int, j: int) -> float:
        if self._norm_mood.shape[1] == 0:
            return self._vec_sim_pair(i, j)
        return float(np.dot(self._norm_mood[i], self._norm_mood[j]))

    def _scene_sim_row(self, i: int) -> np.ndarray:
        return self._norm_scene @ self._norm_scene[i]

    def _base_sim_row(self, i: int) -> np.ndarray:
        return self._norm_base @ self._norm_base[i]

    def _genre_sim_row(self, i: int) -> np.ndarray:
        return self._norm_genre @ self._norm_genre[i]

    def _genre_sim_pair(self, i: int, j: int) -> float:
        return float(np.dot(self._norm_genre[i], self._norm_genre[j]))

    def _timbre_sim_row(self, i: int) -> np.ndarray:
        return self._norm_timbre @ self._norm_timbre[i]

    def _timbre_sim_pair(self, i: int, j: int) -> float:
        return float(np.dot(self._norm_timbre[i], self._norm_timbre[j]))

    def _groove_sim_row(self, i: int) -> np.ndarray:
        if self.n == 0:
            return np.zeros(0, dtype=np.float32)
        if self._valid_bpm[i]:
            li = float(self._log_bpm[i])
            d1 = np.abs(self._log_bpm - li)
            d2 = np.abs((self._log_bpm + 1.0) - li)
            d3 = np.abs(self._log_bpm - (li + 1.0))
            dmin = np.minimum(d1, np.minimum(d2, d3))
            bpm_sim = np.where(self._valid_bpm, np.exp(-dmin * 7.5), 0.45)
        else:
            bpm_sim = np.full(self.n, 0.45, dtype=np.float32)
        g_sim = self._norm_groove @ self._norm_groove[i]
        meter_same = (self._meters == self._meters[i]).astype(np.float32)
        return (0.58 * bpm_sim + 0.34 * g_sim + 0.08 * meter_same).astype(np.float32)

    def _groove_sim_pair(self, i: int, j: int) -> float:
        if self._valid_bpm[i] and self._valid_bpm[j]:
            li, lj = float(self._log_bpm[i]), float(self._log_bpm[j])
            dmin = min(abs(li - lj), abs(li + 1.0 - lj), abs(li - (lj + 1.0)))
            bpm_sim = math.exp(-dmin * 7.5)
        else:
            bpm_sim = 0.45
        g_sim = float(np.dot(self._norm_groove[i], self._norm_groove[j]))
        meter_same = 1.0 if self._meters[i] == self._meters[j] else 0.0
        return float(0.58 * bpm_sim + 0.34 * g_sim + 0.08 * meter_same)

    def _hybrid_sim_row(self, i: int) -> np.ndarray:
        return self.similarity.block(i, i + 1)[0][0]

    def _hybrid_sim_pair(self, i: int, j: int) -> float:
        return self.similarity.pair(i, j)

    def _projection_feature_matrix(self) -> np.ndarray:
        if self.n == 0 or not (self.tagged_count or self.emb_count):
            return np.zeros((self.n, 0), dtype=np.float32)
        if self.embed_dim > 0 and self.emb_count == self.n:
            return self.emb_mat
        if not self.emb_count:
            return self._tag_projection
        cached = self._proj_feat_state[0]
        if cached is not None:
            return cached
        with self._proj_feat_lock:
            cached = self._proj_feat_state[0]
            if cached is None:
                cached = _row_normalize(np.hstack([self.emb_mat * 0.75, self._tag_projection * 0.65]))
                self._proj_feat_state[0] = cached
            return cached

    def _build_or_load_galaxy(self) -> None:
        self._proj_cache: dict[str, dict[str, Any]] = {}
        features = self._projection_feature_matrix()
        if self.tagged_count or self.emb_count:
            result = projections.layout("tsne", features, self.tracks, self.cache_dir, startup=True)
        else:
            result = projections.local_layout(self.tracks)
        self.map_method = result["method"]
        self.coords = coords = result["coords_2d"]
        self.coords_3d = coords_3d = result["coords_3d"]
        cluster_ids = result["labels"]
        self.cluster_ids = np.asarray(cluster_ids, dtype=np.intp)
        self.clusters = self._describe_clusters(cluster_ids, coords, coords_3d, features)
        for idx, t in enumerate(self.tracks):
            t["x"] = coords[idx][0]
            t["y"] = coords[idx][1]
            t["x3"] = coords_3d[idx][0]
            t["y3"] = coords_3d[idx][1]
            t["z3"] = coords_3d[idx][2]
            t["cluster_id"] = cluster_ids[idx]
            # A location on the map alone is not a sound classification.
            family = self.clusters[cluster_ids[idx]] if t["has_tags"] or t["has_embedding"] else None
            t["cluster_name"] = family["name"] if family else "本地曲目"
            t["cluster_color"] = family["color"] if family else "#929bb0"
            t["outlier_score"] = round(float(self.outlier_scores[idx]), 4)

    def _describe_clusters(
        self,
        cluster_ids: list[int],
        coords: list[list[float]],
        coords_3d: list[list[float]],
        feat_for_rep: np.ndarray,
    ) -> list[dict[str, Any]]:
        k = max(cluster_ids) + 1 if cluster_ids else 0
        xy = np.array(coords, dtype=np.float32)
        xyz = np.array(coords_3d, dtype=np.float32)

        global_noul_mean = self.noul_mat.mean(axis=0) if (self.n > 0 and self.noul_mat.shape[1] > 0) else np.zeros(self.noul_mat.shape[1], dtype=np.float32)
        used_words: set[str] = set()
        clusters: list[dict[str, Any]] = []

        for cid in range(k):
            mask = self.cluster_ids == cid
            members = np.where(mask)[0]
            count = int(mask.sum())
            if count == 0:
                continue
            cx, cy = float(xy[mask, 0].mean()), float(xy[mask, 1].mean())
            cx3, cy3, cz3 = float(xyz[mask, 0].mean()), float(xyz[mask, 1].mean()), float(xyz[mask, 2].mean())

            # Top distinctive mood/scene score (v1.6 mood_tag noul preferred, fallback to legacy mood_cols)
            top_mood_q = None
            if self.mood_tag_cols:
                mtag_lift = self.noul_mat[mask][:, self.mood_tag_cols].mean(axis=0) - global_noul_mean[self.mood_tag_cols]
                if float(np.max(mtag_lift)) > 0.04:
                    top_mood_q = self.noul_qs[self.mood_tag_cols[int(np.argmax(mtag_lift))]]
            elif self.mood_cols:
                mood_lift = self.score_z[mask][:, self.mood_cols].mean(axis=0)
                top_mood_idx = int(np.argmax(mood_lift))
                top_mood_q = self.score_qs[self.mood_cols[top_mood_idx]]
            if self.scene_cols:
                scene_lift = self.score_z[mask][:, self.scene_cols].mean(axis=0)
                top_scene_idx = int(np.argmax(scene_lift))
                top_scene_q = self.score_qs[self.scene_cols[top_scene_idx]]
            else:
                top_scene_q = {"name": "声景"}
            if top_mood_q is None:
                top_mood_q = top_scene_q

            # Top distinctive genre/instrument/vocal tag (exclude mood_tag so we never duplicate first_word)
            style_tags: list[str] = []
            if len(self.noul_qs) > 0:
                diff = self.noul_mat[mask].mean(axis=0) - global_noul_mean
                weighted_diff = diff * np.array(
                    [q["explain_penalty"] * min(2.2, q["idf"]) for q in self.noul_qs], dtype=np.float32
                )
                order = np.argsort(-weighted_diff)
                for col in order:
                    q = self.noul_qs[int(col)]
                    if q["is_generic"] or q.get("category") == "mood_tag":
                        continue
                    if self.noul_mat[mask, int(col)].mean() < 0.20:
                        continue
                    if q["name"] not in style_tags:
                        style_tags.append(q["name"])
                    if len(style_tags) >= 5:
                        break

            # Craft unique, coherent 2-part family name (prevent duplicates & mood/scene clashes)
            first_word = _clean_cluster_word(top_mood_q["name"], 6)
            scene_word = _clean_cluster_word(top_scene_q["name"].split("配乐")[0], 6)
            if first_word in used_words and scene_word and scene_word not in used_words:
                first_word = scene_word

            candidates = [_clean_cluster_word(t, 8) for t in style_tags]
            if not candidates:
                candidates.append(_clean_cluster_word(top_scene_q["name"], 8))

            second_word = ""
            for cand in candidates:
                if not cand or cand == first_word or cand in first_word or first_word in cand:
                    continue
                if _cluster_words_clash(first_word, cand):
                    continue
                if f"{first_word} · {cand}" not in used_words:
                    second_word = cand
                    break

            if not second_word:
                # Fallback: pick scene if compatible, else flip to style_tags[0] + style_tags[1]
                sc_full = _clean_cluster_word(top_scene_q["name"], 8)
                if sc_full and sc_full != first_word and not _cluster_words_clash(first_word, sc_full):
                    second_word = sc_full
                elif len(candidates) >= 2:
                    first_word, second_word = candidates[0], candidates[1]
                elif candidates and candidates[0] != first_word and _cluster_words_clash(first_word, candidates[0]):
                    first_word = candidates[0]
                    second_word = ""

            fam_name = f"{first_word} · {second_word}" if second_word else first_word
            if not self.has_tags[mask].any():
                fam_name = f"听感分组 {cid + 1:02d}" if self.has_emb_mask[mask].any() else "本地曲库"
                top_mood_q = top_scene_q = {"name": ""}
            if fam_name in used_words:
                fam_name = f"{fam_name} #{cid + 1}"
            used_words.add(fam_name)
            used_words.add(first_word)

            # Pick representative songs closest to cluster center in feature space
            sub_emb = feat_for_rep[members]
            if sub_emb.shape[1] > 0:
                c_vec = sub_emb.mean(axis=0)
                c_norm = float(np.linalg.norm(c_vec))
                if c_norm > 1e-8:
                    c_vec /= c_norm
                dists = sub_emb @ c_vec
                rep_local = np.argsort(-dists)[:4]
            else:
                rep_local = np.arange(min(4, len(members)))
            rep_ids = [self.tracks[int(members[i])]["id"] for i in rep_local]

            # Keep map population separate from actual sound-family membership.
            sound_count = int(np.count_nonzero(self.has_tags[mask] | self.has_emb_mask[mask]))
            energies = [e for i in members if (e := self._display_score(int(i), "energy_intensity")) is not None]
            valences = [v for i in members if (v := self._display_valence(int(i))) is not None]
            avg_energy = round(sum(energies) / len(energies), 2) if energies else None
            avg_valence = round(sum(valences) / len(valences), 2) if valences else None
            bpms = [self.tracks[int(i)]["bpm"] for i in members if self.tracks[int(i)]["bpm"]]
            avg_bpm = round(sum(bpms) / len(bpms), 1) if bpms else None

            clusters.append(
                {
                    "id": cid,
                    "name": fam_name,
                    "canonical_name": fam_name,
                    "color": CLUSTER_PALETTE[cid % len(CLUSTER_PALETTE)],
                    "count": count,
                    "sound_count": sound_count,
                    "cx": round(cx, 4),
                    "cy": round(cy, 4),
                    "cx3": round(cx3, 4),
                    "cy3": round(cy3, 4),
                    "cz3": round(cz3, 4),
                    "mood_label": top_mood_q["name"],
                    "scene_label": top_scene_q["name"],
                    "tags": style_tags,
                    "avg_energy": avg_energy,
                    "avg_valence": avg_valence,
                    "avg_bpm": avg_bpm,
                    "rep_ids": rep_ids,
                }
            )
        return clusters

    _KNN_CACHE_KEEP = 3
    _KNN_ALGO_SIGNATURE = b"knn:v1:k=18,kv=6,vec=0.46,tag_div=0.54,dur=0.08"

    def _knn_cache_path(self) -> Path:
        digest = hashlib.blake2b(digest_size=12)
        digest.update(self._KNN_ALGO_SIGNATURE)
        digest.update(struct.pack("<I", self.n))
        digest.update(np.asarray([t["id"] for t in self.tracks], dtype="<i8"))
        digest.update(np.ascontiguousarray(self.has_tags, dtype=np.uint8))
        digest.update(np.ascontiguousarray(self.has_emb_mask, dtype=np.uint8))
        feat_weights = [float(w) for w, _ in self.similarity.features]
        digest.update(struct.pack(f"<I{len(feat_weights)}f", len(feat_weights), *feat_weights))
        for arr in (self.emb_mat, self._norm_mood, self._norm_timbre, self._norm_genre, self.similarity.duration):
            contig = np.ascontiguousarray(arr, dtype="<f4")
            digest.update(struct.pack(f"<I{contig.ndim}I", contig.ndim, *contig.shape))
            digest.update(contig)
        digest.update(struct.pack("<I", len(self.similarity.fields)))
        for codes, weight, _ in self.similarity.fields:
            contig = np.ascontiguousarray(codes, dtype="<i4")
            digest.update(struct.pack(f"<fI{contig.ndim}I", float(weight), contig.ndim, *contig.shape))
            digest.update(contig)
        return self.cache_dir / f"knn_v1_{digest.hexdigest()}.bin"

    def _try_load_knn_cache(self, path: Path) -> bool:
        try:
            raw = path.read_bytes()
        except OSError:
            return False
        if len(raw) < 20 or raw[:8] != b"EKNN1\x00\x00\x00":
            return False
        n, total_edges, top3_w = struct.unpack_from("<III", raw, 8)
        if n != self.n or top3_w != 3:
            return False
        expected = 20 + n + n * top3_w * 4 + n * 2 + total_edges * 8
        if len(raw) != expected:
            return False
        off = 20
        top3_lens = np.frombuffer(raw, dtype=np.uint8, count=n, offset=off)
        off += n
        top3_ids = np.frombuffer(raw, dtype="<i4", count=n * top3_w, offset=off).reshape(n, top3_w)
        off += n * top3_w * 4
        counts = np.frombuffer(raw, dtype="<u2", count=n, offset=off)
        off += n * 2
        if int(counts.sum()) != total_edges or (top3_lens > top3_w).any():
            return False
        dst = np.frombuffer(raw, dtype="<i4", count=total_edges, offset=off)
        off += total_edges * 4
        scores = np.frombuffer(raw, dtype="<f4", count=total_edges, offset=off)
        if total_edges and ((dst < 0).any() or (dst >= n).any() or not np.isfinite(scores).all()):
            return False
        self.vec_top3 = [
            [int(x) for x in top3_ids[i, : int(top3_lens[i])]]
            for i in range(n)
        ]
        knn: list[list[tuple[int, float]]] = []
        pos = 0
        for c in counts:
            cnt = int(c)
            knn.append([(int(dst[j]), float(scores[j])) for j in range(pos, pos + cnt)])
            pos += cnt
        self.knn = knn
        return True

    def _prune_knn_caches(self, keep_path: Path, max_files: int = _KNN_CACHE_KEEP) -> None:
        try:
            candidates = []
            for p in keep_path.parent.glob("knn_v1_*.bin"):
                if p == keep_path:
                    continue
                try:
                    mtime = p.stat().st_mtime_ns
                except OSError:
                    continue
                candidates.append((mtime, p))
            candidates.sort(key=lambda item: item[0], reverse=True)
            keep_others = max(0, max_files - 1)
            for _, stale in candidates[keep_others:]:
                try:
                    stale.unlink(missing_ok=True)
                except OSError:
                    pass
        except OSError:
            pass

    def _save_knn_cache(self, path: Path) -> None:
        n = self.n
        top3_w = 3
        top3_lens = np.zeros(n, dtype=np.uint8)
        top3_ids = np.zeros((n, top3_w), dtype="<i4")
        counts = np.zeros(n, dtype="<u2")
        for i in range(n):
            t3 = self.vec_top3[i][:top3_w]
            top3_lens[i] = len(t3)
            if t3:
                top3_ids[i, : len(t3)] = t3
            counts[i] = len(self.knn[i])
        total_edges = int(counts.sum())
        dst = np.empty(total_edges, dtype="<i4")
        scores = np.empty(total_edges, dtype="<f4")
        pos = 0
        for links in self.knn:
            for j, sc in links:
                dst[pos] = j
                scores[pos] = sc
                pos += 1
        blob = b"".join(
            (
                b"EKNN1\x00\x00\x00",
                struct.pack("<III", n, total_edges, top3_w),
                top3_lens.tobytes(),
                top3_ids.tobytes(),
                counts.tobytes(),
                dst.tobytes(),
                scores.tobytes(),
            )
        )
        save_cache(path, blob)
        if path.exists():
            self._prune_knn_caches(path, max_files=self._KNN_CACHE_KEEP)

    def _build_knn_graph(self) -> None:
        self.knn: list[list[tuple[int, float]]] = [[] for _ in range(self.n)]
        self.vec_top3: list[list[int]] = [[] for _ in range(self.n)]
        if self.n <= 1:
            return
        k = min(18, self.n - 1)
        if not self.tagged_count and not self.emb_count:
            # Keep the purely local first scan O(N log N), even for a large collection.
            order = sorted(range(self.n), key=lambda i: tuple(self.tracks[i][f] for f in ("artist", "album", "title")))
            for pos, i in enumerate(order):
                candidates = (order[(pos + step) % self.n] for step in range(-k // 2, k + 1))
                links = [(j, self.similarity.pair(i, j)) for j in set(candidates) if j != i]
                self.knn[i] = sorted(links, key=lambda x: -x[1])[:k]
                self.vec_top3[i] = [self.tracks[j]["id"] for j, _ in self.knn[i][:3]]
            return
        cache_path = self._knn_cache_path()
        if self._try_load_knn_cache(cache_path):
            return
        kv = min(6, self.n - 1)
        batch = max(1, min(128, 1_000_000 // self.n))
        for start in range(0, self.n, batch):
            scores, sound = self.similarity.block(start, min(self.n, start + batch))
            for i, (row, vrow) in enumerate(zip(scores, sound), start):
                row[i] = vrow[i] = -np.inf
                top = np.argpartition(-row, k - 1)[:k]
                vtop = np.argpartition(-vrow, kv - 1)[:kv]
                self.vec_top3[i] = [self.tracks[j]["id"] for j in vtop[np.argsort(-vrow[vtop])][:3]]
                self.knn[i] = [
                    (int(j), float(max(0, min(1, row[j])))) for j in sorted(set(top) | set(vtop))
                ]
        self._save_knn_cache(cache_path)

    def _build_track_summaries(self) -> None:
        self.top_moods: list[list[dict[str, Any]]] = []
        self.top_scenes: list[list[dict[str, Any]]] = []
        self.top_tags: list[list[dict[str, Any]]] = []
        self.search_blobs: list[str] = []

        for i in range(self.n):
            # Top moods: prefer v1.6 mood_tag noul (>= 0.70, sorted by prob_true), fallback to legacy v1.5 score
            moods: list[dict[str, Any]] = []
            if self.mood_tag_cols and float(self.noul_mat[i, self.mood_tag_cols].max()) > 0.0:
                t_items = [
                    {
                        "id": self.noul_qs[c]["id"],
                        "name": self.noul_qs[c]["name"],
                        "score": round(float(self.noul_mat[i, c]), 2),
                        "prob": round(float(self.noul_mat[i, c]), 2),
                    }
                    for c in self.mood_tag_cols
                    if float(self.noul_mat[i, c]) >= 0.70
                ]
                t_items.sort(key=lambda x: -x["prob"])
                moods = t_items[:3]
            elif self.mood_cols:
                m_vals = self.score_mat[i, self.mood_cols]
                m_order = np.argsort(-m_vals)[:4]
                moods = [
                    {
                        "id": self.score_qs[self.mood_cols[int(o)]]["id"],
                        "name": self.score_qs[self.mood_cols[int(o)]]["name"],
                        "score": round(float(m_vals[int(o)]), 2),
                    }
                    for o in m_order
                    if m_vals[int(o)] >= 2.0
                ]
            self.top_moods.append(moods)

            # Top scenes
            s_vals = self.score_mat[i, self.scene_cols]
            s_order = np.argsort(-s_vals)[:4]
            scenes = [
                {
                    "id": self.score_qs[self.scene_cols[int(o)]]["id"],
                    "name": self.score_qs[self.scene_cols[int(o)]]["name"],
                    "score": round(float(s_vals[int(o)]), 2),
                }
                for o in s_order
                if s_vals[int(o)] >= 1.5
            ]
            self.top_scenes.append(scenes)

            # Top distinctive positive tags (exclude generic mega-genres if better exist)
            p_vals = self.noul_mat[i]
            scored_tags = []
            for col in np.flatnonzero(p_vals >= 0.58):
                q = self.noul_qs[col]
                p = float(p_vals[col])
                weight = p * (0.55 + 0.45 * min(2.4, q["idf"] / 2.2)) * q["explain_penalty"]
                scored_tags.append((weight, p, q))
            scored_tags.sort(key=lambda x: -x[0])
            tags = [
                {
                    "id": q["id"],
                    "name": q["name"],
                    "category": q["category_zh"],
                    "prob": round(p, 2),
                    "idf": q["idf"],
                }
                for _, p, q in scored_tags[:10]
            ]
            self.top_tags.append(tags)

            t = self.tracks[i]
            blob_parts = [
                t["title"], t["artist"], t["album"], t["language_zh"], t["era_zh"], t["cluster_name"],
                " ".join(x["name"] for x in moods),
                " ".join(x["name"] for x in scenes),
                " ".join(x["name"] for x in tags),
            ]
            blob_parts.extend(aliases("tax." + x["id"]) for x in (*moods, *scenes, *tags))
            blob_parts.extend(aliases(f"option.{qid}.{t[field]}") for field, qid in CHOICE_FIELDS if t[field])
            self.search_blobs.append(" ".join(blob_parts).lower())

    # ------------------------------------------------------------------
    # Public Helpers
    # ------------------------------------------------------------------
    def choice_label(self, qid: str, val: str) -> str:
        fallback = CHOICE_VALUE_ZH.get(qid, {}).get(val, val)
        if self._locale == DEFAULT or not val:
            return fallback
        return messages(self._locale).get(f"option.{qid}.{val}", fallback)

    def is_same_artist(self, i: int, j: int) -> bool:
        ti, tj = self.artist_tokens[i], self.artist_tokens[j]
        return not ti.isdisjoint(tj)

    def brief_track(self, idx: int) -> dict[str, Any]:
        t = self.tracks[idx]
        e_col = self.score_id_to_col.get("energy_intensity")
        v_col = self.score_id_to_col.get("emotional_valence")
        return {
            "id": t["id"],
            "title": t["title"],
            "artist": t["artist"],
            "album": t["album"],
            "duration_sec": t["duration_sec"],
            "has_tags": t["has_tags"],
            "has_embedding": t["has_embedding"],
            "bpm": t["bpm"],
            "chorus_start_sec": t["chorus_start_sec"],
            "preview_start_sec": t["preview_start_sec"],
            "language_zh": t["language_zh"],
            "era_zh": t["era_zh"],
            "tonality_zh": t["tonality_zh"],
            "meter_zh": t["meter_zh"],
            "cluster_id": t["cluster_id"],
            "cluster_name": t["cluster_name"],
            "cluster_color": t["cluster_color"],
            "energy": round(float(self.score_mat[idx, e_col]), 2) if e_col is not None else 0.0,
            "valence": round(float(self.score_mat[idx, v_col]), 2) if v_col is not None else 0.0,
            "top_moods": self.top_moods[idx][:3],
            "top_scenes": self.top_scenes[idx][:2],
            "top_tags": self.top_tags[idx][:4],
            "cover_url": f"/api/cover/{t['id']}",
            "audio_url": f"/api/audio/{t['id']}",
        }

    def full_profile(self, track_id: int) -> dict[str, Any] | None:
        idx = self.id_to_idx.get(track_id)
        if idx is None:
            return None
        t = self.tracks[idx]
        base = [
            {"id": self.score_qs[c]["id"], "name": self.score_qs[c]["name"], "score": round(float(self.score_mat[idx, c]), 2)}
            for c in self.base_cols if self.score_present[idx, c]
        ]
        # Build 5 bipolar emotion axes: prefer native v1.6 mood_axis (0-5, 2.5 neutral), fallback to v1.5
        native_axis_defs = [
            ("axis_valence", msg("library.001"), msg("library.002"), "#5d87c9", "#f0b454"),
            ("axis_tension", msg("library.003"), msg("library.004"), "#56aca6", "#e46b5c"),
            ("axis_warmth", msg("library.005"), msg("library.006"), "#6a9fd0", "#e38c95"),
            ("axis_scale", msg("library.007"), msg("library.008"), "#7c8599", "#b781cc"),
            ("axis_tone", msg("library.009"), msg("library.010"), "#7289ad", "#e59f58"),
        ]
        has_native_axes = any(
            qid in self.score_id_to_col and self.score_present[idx, self.score_id_to_col[qid]]
            for qid, *_ in native_axis_defs
        )
        if has_native_axes:
            mood_axes = []
            for qid, left_lbl, right_lbl, left_col, right_col in native_axis_defs:
                col = self.score_id_to_col.get(qid)
                if col is None or not self.score_present[idx, col]:
                    continue
                val = float(self.score_mat[idx, col])
                pos = max(0.04, min(0.96, val / 5.0))
                mood_axes.append(
                    {
                        "id": qid,
                        "left": left_lbl,
                        "right": right_lbl,
                        "pos": round(pos, 3),
                        "value": round(val, 2),
                        "left_color": left_col,
                        "right_color": right_col,
                    }
                )
        else:
            def _avg_score(qids: list[str]) -> float:
                vals = [float(self.score_mat[idx, self.score_id_to_col[qid]]) for qid in qids if qid in self.score_id_to_col]
                return sum(vals) / len(vals) if vals else 2.5

            def _axis(left_lbl: str, right_lbl: str, left_ids: list[str], right_ids: list[str], left_col: str, right_col: str, gain: float = 0.85) -> dict[str, Any]:
                lv = _avg_score(left_ids)
                rv = _avg_score(right_ids)
                diff = (rv - lv) * gain
                pos = 1.0 / (1.0 + math.exp(-diff))
                return {
                    "left": left_lbl,
                    "right": right_lbl,
                    "pos": round(max(0.05, min(0.95, pos)), 3),
                    "left_val": round(lv, 1),
                    "right_val": round(rv, 1),
                    "left_color": left_col,
                    "right_color": right_col,
                }

            mood_axes = [
                _axis(msg("library.001"), msg("library.002"), ["mood_melancholic", "mood_dark_brooding"], ["mood_happy_sunny", "mood_euphoric"], "#5d87c9", "#f0b454", 0.9),
                _axis(msg("library.003"), msg("library.004"), ["mood_chill_lazy", "mood_cozy_healing"], ["mood_tense_suspense", "mood_aggressive"], "#56aca6", "#e46b5c", 0.85),
                _axis(msg("library.005"), msg("library.006"), ["mood_lonely", "mood_mysterious"], ["mood_cozy_healing", "mood_romantic_sweet"], "#6a9fd0", "#e38c95", 0.9),
                _axis(msg("library.007"), msg("library.008"), ["mood_lonely", "mood_cozy_healing"], ["mood_epic_heroic", "mood_empowering"], "#7c8599", "#b781cc", 0.85),
                _axis(msg("library.009"), msg("library.010"), ["mood_sacred_solemn", "mood_dramatic"], ["mood_playful_quirky", "mood_groovy_sexy"], "#7289ad", "#e59f58", 0.85),
            ]

        mood_tags = sorted(
            [
                {
                    "id": self.noul_qs[c]["id"],
                    "name": self.noul_qs[c]["name"],
                    "prob": round(float(self.noul_mat[idx, c]), 2),
                }
                for c in self.mood_tag_cols
                if float(self.noul_mat[idx, c]) >= 0.70
            ],
            key=lambda x: -x["prob"],
        )[:3]

        moods = sorted(
            [
                {"id": self.score_qs[c]["id"], "name": self.score_qs[c]["name"], "score": round(float(self.score_mat[idx, c]), 2)}
                for c in self.mood_cols
            ],
            key=lambda x: -x["score"],
        )[:10] if self.mood_cols else []
        scenes = sorted(
            [
                {"id": self.score_qs[c]["id"], "name": self.score_qs[c]["name"], "score": round(float(self.score_mat[idx, c]), 2)}
                for c in self.scene_cols
            ],
            key=lambda x: -x["score"],
        )[:8]

        def top_noul(predicate, limit=8):
            items = []
            for q in self.noul_qs:
                if not predicate(q):
                    continue
                p = float(self.noul_mat[idx, q["col"]])
                if p >= 0.50:
                    items.append(
                        {
                            "id": q["id"],
                            "name": q["name"],
                            "category": q["category_zh"],
                            "prob": round(p, 2),
                            "idf": q["idf"],
                        }
                    )
            items.sort(key=lambda x: (-x["prob"], -x["idf"]))
            return items[:limit]

        choices = [
            {
                "id": cq["id"],
                "name": cq["name"],
                "value": self.choices[idx].get(cq["id"], ""),
                "label": self.choice_label(cq["id"], self.choices[idx].get(cq["id"], "")),
            }
            for cq in self.choice_qs
            if self.choices[idx].get(cq["id"])
        ]

        return {
            **self.brief_track(idx),
            "ext": t["ext"],
            "rel_dir": t["rel_dir"],
            "embed_mode": t["embed_mode"],
            "tag_version": t["tag_version"],
            "outlier_score": t["outlier_score"],
            "choices": choices,
            "base_scores": base if t["has_tags"] else [],
            "mood_axes": mood_axes if t["has_tags"] else [],
            "mood_tags": mood_tags,
            "mood_scores": moods if t["has_tags"] else [],
            "scene_scores": scenes if t["has_tags"] else [],
            "genres": top_noul(lambda q: q["is_genre"] and not q["is_generic"], 10),
            "instruments": top_noul(lambda q: q["category"] == "instruments_timbres", 12),
            "vocals": top_noul(lambda q: q["category"] == "vocals", 6),
            "production": top_noul(lambda q: q["category"] == "production_structure", 6),
        }

    # ------------------------------------------------------------------
    # Explainable Association Engine
    # ------------------------------------------------------------------
    def explain_pair(self, i: int, j: int, lens: str = "hybrid", contrast_type: str | None = None) -> dict[str, Any]:
        """Build human-readable, rarity-weighted reasons why tracks i and j connect."""
        ti, tj = self.tracks[i], self.tracks[j]
        if not (self.has_tags[i] and self.has_tags[j]):
            sound = bool(self.has_emb_mask[i] and self.has_emb_mask[j])
            reason = msg("inspector.005") if sound else self.similarity.local_reason(i, j)
            return {
                "basis": "vector" if sound else "local",
                "short_reason": reason,
                "summary": msg("api.engine.013") if sound else msg("api.engine.014", reason),
                "contrast_type": None, "shared": [], "diffs": [], "comparison": [],
                "metrics": {"vector": round(self._vec_sim_pair(i, j), 3)} if sound else {},
            }
        shared: list[dict[str, Any]] = []
        diffs: list[dict[str, Any]] = []

        # 1. Shared rare noul tags (genres, instruments, production, vocal styles)
        p_min = np.minimum(self.noul_mat[i], self.noul_mat[j])
        tag_candidates = []
        for col in np.flatnonzero(p_min >= np.float32(0.56)):
            q = self.noul_qs[col]
            pm = float(p_min[col])
            if q["is_generic"]:
                continue
            rarity = q["idf"]
            score = pm * (rarity ** 1.25) * q["explain_penalty"]
            if lens == "timbre" and q["is_timbre"]:
                score *= 1.65
            elif lens == "hybrid" and q["category"] == "instruments_timbres":
                score *= 1.25
            tag_candidates.append((score, pm, q))
        tag_candidates.sort(key=lambda x: -x[0])

        seen_names: set[str] = set()
        for _, pm, q in tag_candidates:
            if q["name"] in seen_names:
                continue
            seen_names.add(q["name"])
            is_rare = q["df"] <= self.n * 0.14
            shared.append(
                {
                    "kind": "tag",
                    "id": q["id"],
                    "label": q["name"],
                    "category": q["category_zh"],
                    "rare": is_rare,
                    "strength": round(pm, 2),
                    "df": q["df"],
                }
            )
            if len(shared) >= 6:
                break

        # 2. Shared standout scores (prefer evocative mood/scene over dry base metrics)
        score_candidates = []
        for q in self.score_qs:
            col = q["col"]
            if not (self.score_present[i, col] and self.score_present[j, col]):
                continue
            a = float(self.score_mat[i, col])
            b = float(self.score_mat[j, col])
            mn = min(a, b)
            gap = abs(a - b)
            if mn < 2.2 or gap > 1.15:
                continue
            # Reward mutually unusual highs!
            z_both = min(float(self.score_z[i, col]), float(self.score_z[j, col]))
            if z_both < 0.55 and mn < 3.0:
                continue
            w = (z_both + 0.6) * (1.2 - gap * 0.4)
            if q["category"] in ("mood", "mood_axis"):
                w *= 1.35
            elif q["category"] == "scene":
                w *= 1.18
            elif q["id"] in ("melodic_prominence", "vocal_prominence", "arrangement_density"):
                w *= 0.65
            if ((lens == "mood" and q["category"] in ("mood", "mood_axis", "scene"))
                    or (lens == "groove" and q["id"] in ("danceability_groove", "energy_intensity"))):
                w *= 1.55
            score_candidates.append((w, a, b, q))
        score_candidates.sort(key=lambda x: -x[0])

        for _, a, b, q in score_candidates[:4]:
            lbl = q["name"]
            axis_pole = ""
            if q["category"] == "mood_axis" and "—" in lbl:
                left_p, right_p = [x.strip() for x in lbl.split("—", 1)]
                axis_pole = right_p if (a + b) * 0.5 >= 2.5 else left_p
                lbl = msg("api.crate.012", axis_pole)
            shared.append(
                {
                    "kind": "score",
                    "id": q["id"],
                    "label": lbl,
                    "axis_pole": axis_pole,
                    "category": q["category_zh"],
                    "rare": min(float(self.score_z[i, q["col"]]), float(self.score_z[j, q["col"]])) > 1.35,
                    "val_a": round(a, 1),
                    "val_b": round(b, 1),
                }
            )

        # 3. BPM resonance (same tempo or half/double time)
        bpm_note = ""
        if ti["bpm"] and tj["bpm"]:
            ratio = ti["bpm"] / tj["bpm"]
            if 0.93 <= ratio <= 1.07:
                bpm_note = f"{ti['bpm']:.0f} ≈ {tj['bpm']:.0f} BPM"
                shared.append(
                    {
                        "kind": "bpm",
                        "id": "bpm",
                        "label": bpm_note,
                        "category": msg("library.020"),
                        "rare": False,
                        "val_a": ti["bpm"],
                        "val_b": tj["bpm"],
                    }
                )
            elif 0.47 <= ratio <= 0.53 or 1.88 <= ratio <= 2.12:
                bpm_note = msg("api.engine.015", format(ti['bpm'], '.0f'), format(tj['bpm'], '.0f'))
                shared.append(
                    {
                        "kind": "bpm",
                        "id": "bpm_half",
                        "label": bpm_note,
                        "category": msg("library.020"),
                        "rare": True,
                        "val_a": ti["bpm"],
                        "val_b": tj["bpm"],
                    }
                )

        # 4. Rare shared choices (skip boring defaults like 4/4, studio, japanese)
        for qid in ("meter_groove", "era_sonic_feel", "recording_context", "tonality_mode", "vocal_language"):
            va = self.choices[i].get(qid)
            vb = self.choices[j].get(qid)
            if not va or va != vb:
                continue
            freq = self.choice_df.get(qid, {}).get(va, self.n) / self.n
            if freq <= 0.25 or (lens == "groove" and qid == "meter_groove"):
                lbl = self.choice_label(qid, va)
                shared.append(
                    {
                        "kind": "choice",
                        "id": qid,
                        "label": lbl,
                        "category": messages(self._locale).get("tax." + qid, msg("category.choice")),
                        "rare": freq <= 0.12,
                    }
                )

        # 5. Meaningful differences (for richness + Contrast lens!)
        diff_candidates = []
        for q in self.score_qs:
            col = q["col"]
            if not (self.score_present[i, col] and self.score_present[j, col]):
                continue
            a = float(self.score_mat[i, col])
            b = float(self.score_mat[j, col])
            gap = abs(a - b)
            if gap >= 1.25:
                diff_candidates.append((gap, a, b, q))
        diff_candidates.sort(key=lambda x: -x[0])
        for _gap, a, b, q in diff_candidates[:3]:
            direction = msg("api.engine.016") if b > a else msg("api.engine.017")
            diffs.append(
                {
                    "kind": "score_diff",
                    "id": q["id"],
                    "label": q["name"],
                    "val_a": round(a, 1),
                    "val_b": round(b, 1),
                    "hint": msg("api.engine.018", direction),
                }
            )

        # 6. Build short_reason (for graph edge label) & conversational summary
        top_tag_names = [s["label"] for s in shared if s["kind"] == "tag"][:2]
        top_score_items = [s for s in shared if s["kind"] == "score"]
        top_choice_names = [s["label"] for s in shared if s["kind"] == "choice"][:1]

        if lens == "contrast":
            if contrast_type == "same_mood_diff_genre":
                short_reason = msg("api.crate.036") + (f" · {_trim_pill(top_score_items[0]['label'], 8)}" if top_score_items else "")
            else:
                short_reason = msg("api.crate.037") + (f" · {_trim_pill(diffs[0]['label'], 8)}" if diffs else "")
        elif lens == "groove" and bpm_note:
            short_reason = bpm_note
        elif lens == "mood" and top_score_items:
            short_reason = " · ".join(_trim_pill(x["label"], 8) for x in top_score_items[:2])
        elif lens == "timbre" and top_tag_names:
            short_reason = " · ".join(_trim_pill(x, 10) for x in top_tag_names[:2])
        elif top_score_items and top_tag_names:
            short_reason = f"{_trim_pill(top_score_items[0]['label'], 8)} · {_trim_pill(top_tag_names[0], 10)}"
        elif top_tag_names:
            short_reason = " · ".join(_trim_pill(x, 10) for x in top_tag_names[:2])
        elif top_score_items:
            short_reason = " · ".join(_trim_pill(x["label"], 8) for x in top_score_items[:2])
        elif bpm_note:
            short_reason = bpm_note
        elif top_choice_names:
            short_reason = msg("api.engine.019", top_choice_names[0])
        elif self.embed_dim > 0 and self.has_emb_mask[i] and self.has_emb_mask[j]:
            short_reason = msg("api.engine.020", int(self._vec_sim_pair(i, j) * 100))
        else:
            short_reason = msg("api.engine.021", int(max(0.0, self._hybrid_sim_pair(i, j)) * 100))

        # Conversational summary sentence
        parts = []
        if lens == "contrast" and contrast_type == "same_mood_diff_genre":
            parts.append(msg("api.engine.022"))
        elif lens == "contrast" and contrast_type == "same_genre_diff_mood":
            parts.append(msg("api.engine.023"))

        clean_tags = [s["label"] for s in shared if s["kind"] == "tag" and not self.is_common_tag(s["label"])][:2]
        if clean_tags:
            rare_mark = msg("api.engine.024") if any(s["rare"] and s.get("category") in (msg("sound-filters.012"), msg("sound-filters.013"), msg("sound-filters.011")) for s in shared if s["kind"] == "tag" and s["label"] in clean_tags) else ""
            parts.append(msg("api.engine.025", rare_mark, '」「'.join(clean_tags)))
        if top_score_items:
            s0 = top_score_items[0]
            if s0.get("axis_pole"):
                parts.append(msg("api.engine.026", s0['axis_pole']))
            else:
                parts.append(msg("api.engine.027", s0['label']))
        if bpm_note and (lens == "groove" or not clean_tags):
            parts.append(msg("api.engine.028", bpm_note))
        if top_choice_names:
            parts.append(msg("api.engine.029", top_choice_names[0]))

        if parts:
            summary = "，".join(parts) + "。"
        elif self.embed_dim > 0 and self.has_emb_mask[i] and self.has_emb_mask[j]:
            summary = msg("api.engine.030", int(self._vec_sim_pair(i, j) * 100))
        else:
            summary = msg("api.engine.031")
        if diffs and lens != "groove":
            d0 = diffs[0]
            if lens == "contrast" and contrast_type == "same_genre_diff_mood":
                summary += msg("api.engine.032", d0['label'], d0['val_a'], d0['val_b'])
            else:
                summary += msg("api.engine.033", d0['label'])

        # Mini comparison bars (top 5 differentiating + shared base/mood dims)
        comp_ids = ["energy_intensity", "emotional_valence", "danceability_groove", "electronic_ratio", "melodic_prominence"]
        comparison = []
        for cid in comp_ids:
            col = self.score_id_to_col.get(cid)
            if col is None or not (self.score_present[i, col] and self.score_present[j, col]):
                continue
            comparison.append(
                {
                    "id": cid,
                    "label": self.score_qs[col]["name"],
                    "a": round(float(self.score_mat[i, col]), 2),
                    "b": round(float(self.score_mat[j, col]), 2),
                }
            )

        return {
            "basis": "hybrid" if self.has_emb_mask[i] and self.has_emb_mask[j] else "tags",
            "short_reason": short_reason,
            "summary": summary,
            "contrast_type": contrast_type,
            "shared": shared[:7],
            "diffs": diffs[:3],
            "comparison": comparison,
            "metrics": {
                "vector": round(self._vec_sim_pair(i, j), 3),
                "mood": round(self._mood_sim_pair(i, j), 3),
                "timbre": round(self._timbre_sim_pair(i, j), 3),
                "genre": round(self._genre_sim_pair(i, j), 3),
                "groove": round(self._groove_sim_pair(i, j), 3),
            },
        }

    # ------------------------------------------------------------------
    # Roam Neighbors
    # ------------------------------------------------------------------
    def get_neighbors(
        self,
        track_id: int,
        lens: str = "hybrid",
        exclude_same_artist: bool = True,
        limit: int = 8,
        exclude_ids: set[int] | None = None,
        feedback_map: dict[tuple[int, int], int] | None = None,
        allowed_ids: set[int] | None = None,
    ) -> dict[str, Any] | None:
        i = self.id_to_idx.get(track_id)
        if i is None:
            return None
        exclude_ids = exclude_ids or set()
        feedback_map = feedback_map or {}

        # Compute only the selected lens. The block already includes pairwise
        # fallbacks for a missing vector or an untagged center.
        tag_lens = self.has_tags[i] and lens in {"mood", "timbre", "groove", "contrast"}
        same_mood = None
        vec_row = None
        if lens == "vector" and self.emb_count == self.n:
            vec_row = self._vec_sim_row(i)
            scores = vec_row.copy()
        elif not tag_lens:
            hybrid, sound = self.similarity.block(i, i + 1)
            vec_row = sound[0]
            scores = vec_row.copy() if lens == "vector" else hybrid[0]
        elif lens == "mood":
            scores = 0.76 * self._mood_sim_row(i) + 0.24 * self._scene_sim_row(i)
        elif lens == "groove":
            scores = self._groove_sim_row(i)
        elif lens == "timbre":
            vec_row = self._vec_sim_row(i)
            scores = 0.68 * self._timbre_sim_row(i) + 0.20 * self._base_sim_row(i) + 0.12 * vec_row
        else:
            vec_row = self._vec_sim_row(i)
            mood_row = self._mood_sim_row(i)
            timbre_row = self._timbre_sim_row(i)
            genre_row = self._genre_sim_row(i)
            v_col = self.score_id_to_col.get("emotional_valence")
            e_col = self.score_id_to_col.get("energy_intensity")
            same_mood_diff_genre = (
                (0.55 * mood_row + 0.45 * vec_row)
                - 0.72 * genre_row
                - 0.22 * timbre_row
            )
            val_diff = (
                np.where(self.score_present[:, v_col], np.abs(self.score_mat[:, v_col] - self.score_mat[i, v_col]) / 4.0, 0.0)
                if v_col is not None and self.score_present[i, v_col]
                else 0.0
            )
            ene_diff = (
                np.where(self.score_present[:, e_col], np.abs(self.score_mat[:, e_col] - self.score_mat[i, e_col]) / 4.0, 0.0)
                if e_col is not None and self.score_present[i, e_col]
                else 0.0
            )
            same_genre_diff_mood = (
                0.70 * genre_row + 0.30 * timbre_row + 0.45 * (val_diff + ene_diff) - 0.55 * mood_row
            )
            scores = np.maximum(same_mood_diff_genre, same_genre_diff_mood)
            same_mood = same_mood_diff_genre >= same_genre_diff_mood

        if tag_lens and self.tagged_count < self.n:
            missing = ~self.has_tags
            if lens == "contrast":
                scores[missing] = -999.0
                if same_mood is not None:
                    same_mood[missing] = False
            else:
                scores[missing] = self._hybrid_sim_row(i)[missing]
        scores[i] = -999.0
        for tid in exclude_ids:
            j = self.id_to_idx.get(tid)
            if j is not None:
                scores[j] = -999.0
        if allowed_ids is not None:
            scores[~self._id_mask(allowed_ids)] = -999.0

        # Apply artist de-biasing and sparse feedback without a pair lookup for every song.
        for j, artists in enumerate(self.artist_tokens):
            if not self.artist_tokens[i].isdisjoint(artists):
                if exclude_same_artist:
                    scores[j] = -999.0
                else:
                    scores[j] -= 0.06
        for (a, b), verdict in feedback_map.items():
            if track_id not in (a, b):
                continue
            j = self.id_to_idx.get(b if track_id == a else a)
            if j is not None and scores[j] > -900.0:
                if verdict == -1:
                    scores[j] -= 1.5
                elif verdict == 1:
                    scores[j] += 0.10

        valid_candidates = int((scores >= -0.9).sum())
        order = np.argsort(-scores)
        neighbors = []
        seen_artists: dict[str, int] = {}
        for j_np in order:
            j = int(j_np)
            if scores[j] < -0.9:
                break
            art_key = self.tracks[j]["artist"].lower()
            # Gently diversify artists so 8 neighbors don't come from 1 artist
            if seen_artists.get(art_key, 0) >= 2 and valid_candidates > limit * 2:
                continue
            seen_artists[art_key] = seen_artists.get(art_key, 0) + 1

            ctype = None
            if same_mood is not None:
                ctype = "same_mood_diff_genre" if same_mood[j] else "same_genre_diff_mood"
            exp = self.explain_pair(i, j, lens=lens, contrast_type=ctype)
            tid = self.tracks[j]["id"]
            pair = (track_id, tid) if track_id <= tid else (tid, track_id)
            if self.has_emb_mask[i] and self.has_emb_mask[j]:
                aff_sim = float(vec_row[j]) if vec_row is not None else self._vec_sim_pair(i, j)
            else:
                aff_sim = self._hybrid_sim_pair(i, j)
            neighbors.append(
                {
                    "track": self.brief_track(j),
                    "score": round(float(max(0.0, min(1.0, scores[j]))), 3),
                    "affinity": int(round(max(0.0, min(1.0, aff_sim)) * 100)),
                    "same_artist": self.is_same_artist(i, j),
                    "feedback": feedback_map.get(pair, 0),
                    "explain": exp,
                }
            )
            if len(neighbors) >= limit:
                break

        return {
            "center": self.full_profile(track_id),
            "lens": lens,
            "exclude_same_artist": exclude_same_artist,
            "neighbors": neighbors,
        }

    # ------------------------------------------------------------------
    # Bridge / Shortest Path Finder (A -> ? -> ? -> B)
    # ------------------------------------------------------------------
    _BRIDGE_SCOPED_DENSE_LIMIT = 500
    _BRIDGE_SCOPED_K = 14
    _BRIDGE_LAZY_MAX_CALLS = 64
    _BRIDGE_FRONTIER_WIDTH = 4
    _BRIDGE_FRONTIER_ROUNDS = 6
    _BRIDGE_LAZY_PER_ROUND = 16

    @staticmethod
    def _top_k_scoped_neighbors(
        pool_arr: np.ndarray,
        scores: np.ndarray,
        k: int,
        exclude_idx: int | None = None,
    ) -> list[tuple[int, float]]:
        """Return up to k (track_idx, similarity) pairs sorted by descending score."""
        if len(pool_arr) == 0 or k <= 0:
            return []
        keep = np.isfinite(scores)
        if exclude_idx is not None:
            keep &= pool_arr != exclude_idx
        if not keep.all():
            pool_arr = pool_arr[keep]
            scores = scores[keep]
        m = len(pool_arr)
        if m == 0:
            return []
        take = min(k, m)
        if m <= take:
            chosen = np.arange(m, dtype=np.intp)
        else:
            chosen = np.argpartition(-scores, take - 1)[:take]
        order = sorted((int(c) for c in chosen), key=lambda c: (-float(scores[c]), int(pool_arr[c])))
        return [(int(pool_arr[c]), float(scores[c])) for c in order]

    def find_bridge(
        self,
        src_id: int,
        dst_id: int,
        avoid_same_artist: bool = True,
        alt_seed: int = 0,
        allowed_ids: set[int] | None = None,
    ) -> dict[str, Any] | None:
        s = self.id_to_idx.get(src_id)
        t = self.id_to_idx.get(dst_id)
        if s is None or t is None or s == t:
            return None

        allowed_idxs: set[int] | None = None
        if allowed_ids is not None:
            allowed_idxs = {self.id_to_idx[tid] for tid in allowed_ids if tid in self.id_to_idx}
            allowed_idxs.add(s)
            allowed_idxs.add(t)

        # Build a dense kNN only for small subsets so playlists stay connected without
        # triggering O(|S|*N*D + |S|^2 log |S|) work on large scoped libraries.
        scoped_knn: dict[int, list[tuple[int, float]]] | None = None
        filter_idxs: set[int] | None = None
        k_sub = self._BRIDGE_SCOPED_K
        if allowed_idxs is not None:
            k_sub = min(self._BRIDGE_SCOPED_K, max(1, len(allowed_idxs) - 1))
            if len(allowed_idxs) <= self._BRIDGE_SCOPED_DENSE_LIMIT:
                sub_arr = np.fromiter(allowed_idxs, dtype=np.intp, count=len(allowed_idxs))
                sub_arr.sort()
                scoped_knn = {}
                for u_np in sub_arr:
                    u = int(u_np)
                    hrow = np.asarray(self._hybrid_sim_row(u), dtype=np.float32)
                    scoped_knn[u] = self._top_k_scoped_neighbors(sub_arr, hrow[sub_arr], k_sub, exclude_idx=u)
            elif len(allowed_idxs) < self.n:
                filter_idxs = allowed_idxs

        extra_adj: dict[int, dict[int, float]] = {}
        row_cache: dict[int, np.ndarray] = {}
        expanded_full: set[int] = set()
        sim_calls = 0
        lazy_sub_arr: np.ndarray | None = None

        def add_extra_edge(u: int, v: int, sim: float) -> None:
            if u == v or v == s:
                return
            adj = extra_adj.setdefault(u, {})
            prev_sim = adj.get(v)
            if prev_sim is None or sim > prev_sim:
                adj[v] = sim

        def get_row_sub(u: int) -> np.ndarray | None:
            nonlocal sim_calls
            cached = row_cache.get(u)
            if cached is not None:
                return cached
            if sim_calls >= self._BRIDGE_LAZY_MAX_CALLS or lazy_sub_arr is None:
                return None
            sim_calls += 1
            hrow = np.asarray(self._hybrid_sim_row(u), dtype=np.float32)
            row_sub = hrow[lazy_sub_arr]
            row_cache[u] = row_sub
            return row_sub

        def expand_node_full(u: int) -> bool:
            if u in expanded_full or lazy_sub_arr is None:
                return False
            was_cached = u in row_cache
            row_sub = get_row_sub(u)
            if row_sub is None:
                return False
            for v, sim in self._top_k_scoped_neighbors(lazy_sub_arr, row_sub, k_sub, exclude_idx=u):
                add_extra_edge(u, v, sim)
            expanded_full.add(u)
            return not was_cached

        def run_dijkstra(
            penalize: set[int],
            lazy_budget: int = 0,
        ) -> tuple[list[int] | None, dict[int, float]]:
            pq: list[tuple[float, int]] = [(0.0, s)]
            dist = {s: 0.0}
            prev: dict[int, int] = {}

            def relax(u: int, d: float, v: int, sim: float) -> None:
                if v == s:
                    return
                cost = (1.0 - max(0.05, sim)) ** 2 + 0.09
                if avoid_same_artist and self.is_same_artist(u, v) and v != t:
                    cost += 0.25
                if v in penalize and v != t:
                    cost += 0.65
                nd = d + cost
                if nd < dist.get(v, 1e9):
                    dist[v] = nd
                    prev[v] = u
                    heapq.heappush(pq, (nd, v))

            while pq:
                d, u = heapq.heappop(pq)
                if d > dist.get(u, 1e9):
                    continue
                if u == t:
                    path = [t]
                    cur = t
                    while cur in prev:
                        cur = prev[cur]
                        path.append(cur)
                    path.reverse()
                    return path, dist
                if scoped_knn is not None:
                    for v, sim in scoped_knn[u]:
                        relax(u, d, v, sim)
                    continue

                allowed_knn_count = 0
                for v, sim in self.knn[u]:
                    if filter_idxs is not None and v not in filter_idxs:
                        continue
                    allowed_knn_count += 1
                    relax(u, d, v, sim)

                if lazy_budget > 0 and allowed_knn_count < k_sub and u not in expanded_full:
                    if expand_node_full(u):
                        lazy_budget -= 1

                if extra_adj:
                    extra = extra_adj.get(u)
                    if extra:
                        for v, sim in extra.items():
                            relax(u, d, v, sim)

            return None, dist

        path, dist_map = run_dijkstra(set())

        if not path and allowed_idxs is not None and scoped_knn is None:
            lazy_sub_arr = np.fromiter(allowed_idxs, dtype=np.intp, count=len(allowed_idxs))
            lazy_sub_arr.sort()
            row_t_sub = get_row_sub(t)
            if row_t_sub is not None:
                # Reverse edges into t let paths entering t's neighborhood reach t directly.
                for v, sim in self._top_k_scoped_neighbors(lazy_sub_arr, row_t_sub, k_sub, exclude_idx=t):
                    add_extra_edge(v, t, sim)

                bridged_out: set[int] = set()
                for _ in range(self._BRIDGE_FRONTIER_ROUNDS):
                    candidates = [
                        u
                        for u in dist_map
                        if u not in bridged_out and (sim_calls < self._BRIDGE_LAZY_MAX_CALLS or u in row_cache)
                    ]
                    if not candidates:
                        break
                    cand_arr = np.asarray(candidates, dtype=np.intp)
                    cand_pos = np.searchsorted(lazy_sub_arr, cand_arr)
                    t_sims = row_t_sub[cand_pos]
                    top_m = min(max(self._BRIDGE_FRONTIER_WIDTH * 4, 16), len(cand_arr))
                    if len(cand_arr) <= top_m:
                        picked = np.arange(len(cand_arr), dtype=np.intp)
                    else:
                        picked = np.argpartition(-t_sims, top_m - 1)[:top_m]
                    picked_order = sorted(
                        (int(p) for p in picked),
                        key=lambda p: (-float(t_sims[p]), dist_map[int(cand_arr[p])], int(cand_arr[p])),
                    )[: self._BRIDGE_FRONTIER_WIDTH]

                    reach_arr = np.fromiter(dist_map.keys(), dtype=np.intp, count=len(dist_map))
                    reach_pos = np.searchsorted(lazy_sub_arr, reach_arr)
                    outside_mask = np.ones(len(lazy_sub_arr), dtype=bool)
                    outside_mask[reach_pos] = False
                    outside_pos = np.flatnonzero(outside_mask)
                    outside_arr = lazy_sub_arr[outside_pos]

                    progressed = False
                    for p in picked_order:
                        u = int(cand_arr[p])
                        row_u_sub = get_row_sub(u)
                        if row_u_sub is None:
                            continue
                        bridged_out.add(u)
                        progressed = True
                        if u not in expanded_full:
                            for v, sim in self._top_k_scoped_neighbors(lazy_sub_arr, row_u_sub, k_sub, exclude_idx=u):
                                add_extra_edge(u, v, sim)
                            expanded_full.add(u)
                        if len(outside_arr) > 0:
                            for v, sim in self._top_k_scoped_neighbors(
                                outside_arr, row_u_sub[outside_pos], k_sub, exclude_idx=u
                            ):
                                add_extra_edge(u, v, sim)

                    path, dist_map = run_dijkstra(set(), lazy_budget=self._BRIDGE_LAZY_PER_ROUND)
                    if path or not progressed:
                        break

                if not path and dist_map:
                    reach_arr = np.fromiter(dist_map.keys(), dtype=np.intp, count=len(dist_map))
                    reach_pos = np.searchsorted(lazy_sub_arr, reach_arr)
                    t_sims = row_t_sub[reach_pos]
                    finite_idx = np.flatnonzero(np.isfinite(t_sims))
                    if len(finite_idx) > 0:
                        best_local = max(
                            (int(i) for i in finite_idx),
                            key=lambda i: (float(t_sims[i]), -dist_map[int(reach_arr[i])], -int(reach_arr[i])),
                        )
                        best_u = int(reach_arr[best_local])
                        add_extra_edge(best_u, t, float(t_sims[best_local]))
                        path, dist_map = run_dijkstra(set())

        if not path:
            return None

        if alt_seed > 0 and len(path) > 2:
            penalize: set[int] = set()
            for step in range(alt_seed):
                mid = path[1:-1]
                if not mid:
                    break
                penalize.add(mid[step % len(mid)])
                alt, _ = run_dijkstra(penalize)
                if alt:
                    path = alt

        steps = []
        hops = []
        for idx in path:
            steps.append(self.brief_track(idx))
        for k in range(len(path) - 1):
            a, b = path[k], path[k + 1]
            hops.append(
                {
                    "from_id": self.tracks[a]["id"],
                    "to_id": self.tracks[b]["id"],
                    "similarity": round(self._hybrid_sim_pair(a, b), 3),
                    "explain": self.explain_pair(a, b, lens="hybrid"),
                }
            )
        return {
            "src": self.brief_track(s),
            "dst": self.brief_track(t),
            "hop_count": len(hops),
            "steps": steps,
            "hops": hops,
            "direct_similarity": round(self._hybrid_sim_pair(s, t), 3),
        }

    def random_distant_pair(self, allowed_ids: set[int] | None = None) -> tuple[int, int] | None:
        if self.n < 2:
            return None
        rng = random.Random()
        pool_idxs = (
            [self.id_to_idx[tid] for tid in allowed_ids if tid in self.id_to_idx]
            if allowed_ids is not None
            else list(range(self.n))
        )
        if len(pool_idxs) < 2:
            pool_idxs = list(range(self.n))
        i = rng.choice(pool_idxs)
        # Pick a track from the bottom 25% similarity quartile with a different cluster
        sims = self._hybrid_sim_row(i)
        cands = [
            j for j in pool_idxs
            if j != i and self.tracks[j]["cluster_id"] != self.tracks[i]["cluster_id"] and not self.is_same_artist(i, j)
        ]
        if not cands:
            cands = [j for j in pool_idxs if j != i]
        cands.sort(key=lambda j: float(sims[j]))
        pool = cands[: max(1, min(20, len(cands) // 4 or 1))]
        j = rng.choice(pool) if pool else pool_idxs[0]
        return self.tracks[i]["id"], self.tracks[j]["id"]

    # ------------------------------------------------------------------
    # Galaxy Map Payload
    # ------------------------------------------------------------------
    def _display_score(self, idx: int, qid: str) -> float | None:
        """A missing question and an actual score of zero are distinct on the axes."""
        col = self.score_id_to_col.get(qid)
        if col is None or not self.score_present[idx, col]:
            return None
        return round(float(self.score_mat[idx, col]), 2)

    def _display_valence(self, idx: int) -> float | None:
        native = self._display_score(idx, "axis_valence")
        return native if native is not None else self._display_score(idx, "emotional_valence")

    def galaxy_gzip(self) -> bytes:
        """One immutable copy per index. A catalogue reload replaces the engine."""
        with self._galaxy_lock:
            if self._galaxy_gzip is None:
                raw = json.dumps(self.get_galaxy_payload(), ensure_ascii=False, allow_nan=False,
                                 separators=(",", ":")).encode("utf-8")
                self._galaxy_gzip = gzip.compress(raw, compresslevel=2, mtime=0)
            return self._galaxy_gzip

    def get_galaxy_payload(self) -> dict[str, Any]:
        other_axes = ("axis_tension", "axis_warmth", "axis_scale", "axis_tone")
        points = []
        for idx, t in enumerate(self.tracks):
            top3 = self.vec_top3[idx] if idx < len(self.vec_top3) else []
            points.append(
                {
                    "id": t["id"],
                    "x": t["x"],
                    "y": t["y"],
                    "x3": t.get("x3", t["x"]),
                    "y3": t.get("y3", t["y"]),
                    "z3": t.get("z3", 0.0),
                    "c": t["cluster_id"],
                    "title": t["title"],
                    "artist": t["artist"],
                    "album": t["album"],
                    "duration_sec": t["duration_sec"],
                    "has_tags": t["has_tags"],
                    "has_embedding": t["has_embedding"],
                    "bpm": t["bpm"],
                    "chorus_start_sec": t["chorus_start_sec"],
                    "preview_start_sec": t["preview_start_sec"],
                    "lang_id": t["language"],
                    "lang": t["language_zh"],
                    "era_id": t["era"],
                    "era": t["era_zh"],
                    "energy": self._display_score(idx, "energy_intensity"),
                    "valence": self._display_score(idx, "emotional_valence"),
                    "electronic": self._display_score(idx, "electronic_ratio"),
                    "mood_id": self.top_moods[idx][0]["id"] if self.top_moods[idx] else "",
                    "mood": self.top_moods[idx][0]["name"] if self.top_moods[idx] else "",
                    "mood_tags": [
                        {"id": m["id"], "name": m["name"], "prob": m.get("prob", m.get("score", 0))}
                        for m in self.top_moods[idx][:3]
                    ],
                    "mood_axes": [
                        self._display_valence(idx),
                        *(self._display_score(idx, qid) for qid in other_axes),
                    ],
                    "nn": top3,
                }
            )
        return {
            "points": points,
            "projection": self.map_method,
            "clusters": self.clusters,
            "palettes": {
                "mood": MAP_MOOD_PALETTE,
                "lang": MAP_LANG_PALETTE,
                "era": MAP_ERA_PALETTE,
                "era_order": MAP_ERA_ORDER,
                "bpm_bands": map_bpm_bands(),
            },
        }

    # ------------------------------------------------------------------
    # Alternative 2D / 3D Projections (cached lazily per method)
    # ------------------------------------------------------------------
    PROJECTION_METHODS = projections.METHODS

    def get_projection(self, method: str) -> dict[str, Any]:
        method = (method or "tsne").strip().lower()
        if method not in self.PROJECTION_METHODS:
            raise ValueError(f"Unsupported projection method: {method}")
        if method == self.map_method or self.map_method == "local":
            return {
                "method": self.map_method, "coords_2d": self.coords, "coords_3d": self.coords_3d,
                "clusters": [{k: c[k] for k in ("id", "cx", "cy", "cx3", "cy3", "cz3")} for c in self.clusters],
            }
        with self._projection_lock:
            if method not in self._proj_cache:
                result = projections.layout(method, self._projection_feature_matrix(), self.tracks, self.cache_dir)
                result.pop("labels")
                xy, xyz = np.asarray(result["coords_2d"]), np.asarray(result["coords_3d"])
                centers = []
                for cluster in self.clusters:
                    mask = self.cluster_ids == cluster["id"]
                    values = [*xy[mask].mean(axis=0), *xyz[mask].mean(axis=0)]
                    centers.append({"id": cluster["id"], **dict(zip(
                        ("cx", "cy", "cx3", "cy3", "cz3"), [round(float(v), 4) for v in values]
                    ))})
                self._proj_cache[method] = {**result, "clusters": centers}
            return self._proj_cache[method]

    def get_portrait(self) -> dict[str, Any]:
        bins = list(range(60, 210, 10))
        if not self.tagged_count:
            return {
                "stats": {
                    "tagged_count": 0,
                    "total_db_tracks": self.total_db_tracks,
                    "dup_count": self.dup_count,
                    "short_count": self.short_count,
                    "embed_dim": self.embed_dim,
                    "bpm_count": 0,
                    "artist_count": 0,
                    "cluster_count": 0,
                },
                "extremes": [],
                "languages": [],
                "eras": [],
                "bpm_hist": [{"label": f"{b}", "min": b, "max": b + 10, "count": 0} for b in bins],
                "signature_instruments": [],
                "ev_points": [],
                "clusters": [],
            }

        def extreme_item(label: str, desc: str, idx: int, badge: str, color: str):
            return {
                "label": label,
                "desc": desc,
                "badge": badge,
                "color": color,
                "track": self.brief_track(idx),
            }

        extremes = []
        vc = self.score_id_to_col.get("axis_valence")
        if vc is not None and self.score_present[:, vc].any():
            valid = self.score_present[:, vc]
            v_vals = self.score_mat[:, vc]
            low_idx = int(np.argmin(np.where(valid, v_vals, np.inf)))
            high_idx = int(np.argmax(np.where(valid, v_vals, -np.inf)))
            extremes.append(extreme_item(msg("api.engine.034"), msg("api.engine.035"), low_idx, f"{float(v_vals[low_idx]):.2f} / 5", "#6c9bd2"))
            extremes.append(extreme_item(msg("api.engine.036"), msg("api.engine.037"), high_idx, f"{float(v_vals[high_idx]):.2f} / 5", "#e5a654"))
            tc = self.score_id_to_col.get("axis_tension")
            if tc is not None and self.score_present[:, tc].any():
                best = int(np.argmax(np.where(self.score_present[:, tc], self.score_mat[:, tc], -np.inf)))
                extremes.append(extreme_item(msg("api.showcase.026"), msg("api.engine.038"), best, f"{float(self.score_mat[best, tc]):.2f} / 5", "#d97c6c"))
            sc = self.score_id_to_col.get("axis_scale")
            if sc is not None and self.score_present[:, sc].any():
                best = int(np.argmax(np.where(self.score_present[:, sc], self.score_mat[:, sc], -np.inf)))
                extremes.append(extreme_item(msg("api.showcase.017"), msg("api.engine.039"), best, f"{float(self.score_mat[best, sc]):.2f} / 5", "#9c8ec7"))
            th = self.noul_id_to_col.get("mood_theatrical")
            if th is not None:
                th_valid = self.has_tags & self.noul_present[:, th]
                if th_valid.any() and float(self.noul_mat[th_valid, th].max()) > 0.0:
                    best = int(np.argmax(np.where(th_valid, self.noul_mat[:, th], -np.inf)))
                    extremes.append(extreme_item(msg("api.engine.040"), msg("api.engine.041"), best, f"{int(round(float(self.noul_mat[best, th])*100))}%", "#c97da0"))
            sl = self.score_id_to_col.get("scene_sleep_relax")
            if sl is not None and self.score_present[:, sl].any():
                best = int(np.argmax(np.where(self.score_present[:, sl], self.score_mat[:, sl], -np.inf)))
                extremes.append(extreme_item(msg("api.engine.042"), msg("api.engine.043"), best, f"{float(self.score_mat[best, sl]):.2f} / 5", "#6fb39a"))
        else:
            for qid, label, desc, color in [
                ("mood_melancholic", msg("api.engine.044"), msg("api.engine.045"), "#6c9bd2"),
                ("mood_happy_sunny", msg("api.engine.046"), msg("api.engine.047"), "#e5a654"),
                ("energy_intensity", msg("api.engine.048"), msg("api.engine.049"), "#d97c6c"),
                ("scene_sleep_relax", msg("api.engine.042"), msg("api.engine.043"), "#6fb39a"),
                ("vintage_texture", msg("api.engine.050"), msg("api.engine.051"), "#b88a68"),
                ("mood_dramatic", msg("api.engine.052"), msg("api.engine.053"), "#c97da0"),
            ]:
                col = self.score_id_to_col.get(qid)
                if col is not None and self.score_present[:, col].any():
                    valid_col = self.has_tags & self.score_present[:, col]
                    if valid_col.any():
                        best = int(np.argmax(np.where(valid_col, self.score_mat[:, col], -np.inf)))
                        val = float(self.score_mat[best, col])
                        extremes.append(extreme_item(label, desc, best, f"{val:.2f} / 5", color))

        # Outlier (furthest from library vector centroid)
        if self.emb_count >= 2:
            out_idx = int(np.argmax(np.where(self.has_emb_mask, self.outlier_scores, -np.inf)))
            extremes.append(extreme_item(msg("api.engine.054"), msg("api.engine.055"), out_idx, msg("api.engine.056"), "#9c8ec7"))

        # Fastest / Slowest BPM
        bpm_pairs = [(t["bpm"], idx) for idx, t in enumerate(self.tracks) if t["bpm"] and 45 <= t["bpm"] <= 230]
        if bpm_pairs:
            bpm_pairs.sort()
            slow_bpm, slow_idx = bpm_pairs[0]
            fast_bpm, fast_idx = bpm_pairs[-1]
            extremes.append(extreme_item(msg("api.engine.057"), msg("api.engine.058"), slow_idx, f"{slow_bpm:.0f} BPM", "#5ca8b3"))
            extremes.append(extreme_item(msg("showcase-score.069"), msg("api.engine.059"), fast_idx, f"{fast_bpm:.0f} BPM", "#d8b35e"))

        # Language & Era distributions (tagged tracks only so untagged entries do not skew as "未知")
        lang_counts: dict[str, int] = {}
        era_counts: dict[str, int] = {}
        for t in self.tracks:
            if not t["has_tags"]:
                continue
            lzh = t["language_zh"] or msg("map.056")
            lang_counts[lzh] = lang_counts.get(lzh, 0) + 1
            ezh = t["era_zh"] or msg("map.056")
            era_counts[ezh] = era_counts.get(ezh, 0) + 1

        languages = [
            {"label": k, "count": v}
            for k, v in sorted(lang_counts.items(), key=lambda x: -x[1])[:8]
        ]
        eras = [
            {"label": k, "count": v}
            for k, v in sorted(era_counts.items(), key=lambda x: -x[1])
        ]

        # BPM histogram (50 to 210 step 10)
        bins = list(range(60, 210, 10))
        bpm_hist = []
        for b in bins:
            cnt = sum(1 for t in self.tracks if t["bpm"] and b <= t["bpm"] < b + 10)
            bpm_hist.append({"label": f"{b}", "min": b, "max": b + 10, "count": cnt})

        # Signature rare instruments (df between 8 and 180)
        inst_items = [
            {"id": q["id"], "name": q["name"], "count": q["df"], "idf": q["idf"]}
            for q in self.noul_qs
            if q["category"] == "instruments_timbres" and 8 <= q["df"] <= 280
        ]
        inst_items.sort(key=lambda x: -x["count"])

        # Use the same axes as the library compass, including older decision layouts.
        ev_points = []
        for i, t in enumerate(self.tracks):
            v = self._display_valence(i)
            e = self._display_score(i, "energy_intensity")
            if v is None or e is None:
                continue
            ev_points.append({
                "id": t["id"], "title": t["title"], "artist": t["artist"],
                "v": v, "e": e, "c": t["cluster_color"],
            })

        return {
            "stats": {
                "tagged_count": self.tagged_count,
                "total_db_tracks": self.total_db_tracks,
                "dup_count": self.dup_count,
                "short_count": self.short_count,
                "embed_dim": self.embed_dim,
                "bpm_count": sum(1 for t in self.tracks if t["bpm"]),
                "artist_count": len({t["artist"] for t in self.tracks}),
                "cluster_count": len(self.clusters),
            },
            "extremes": extremes,
            "languages": languages,
            "eras": eras,
            "bpm_hist": bpm_hist,
            "signature_instruments": inst_items[:18],
            "ev_points": ev_points,
            "clusters": self.clusters,
        }

    def get_scene_quiz(self) -> dict[str, Any]:
        if not self.tagged_count or not self.scene_cols:
            return {
                "track": None,
                "answer_id": "",
                "answer_name": "",
                "answer_score": 0.0,
                "options": [],
                "top_scenes": [],
            }
        rng = random.Random()
        s_mat = self.score_mat[:, self.scene_cols]
        candidates = []
        for i in range(self.n):
            row = s_mat[i]
            mx = float(row.max())
            if mx >= 3.0:
                candidates.append(i)
        idx = rng.choice(candidates or np.flatnonzero(self.has_tags).tolist())
        row = s_mat[idx]
        order = np.argsort(-row)
        correct_local = int(order[0])
        correct_q = self.score_qs[self.scene_cols[correct_local]]

        # Pick up to 3 distractors from lower half
        split_at = min(6, max(1, len(order) - 3))
        low_pool = [int(o) for o in order[split_at:] if int(o) != correct_local]
        rng.shuffle(low_pool)
        opts_local = [correct_local] + low_pool[:3]
        rng.shuffle(opts_local)
        options = [
            {
                "id": self.score_qs[self.scene_cols[o]]["id"],
                "name": self.score_qs[self.scene_cols[o]]["name"],
                "score": round(float(row[o]), 2),
                "is_correct": o == correct_local,
            }
            for o in opts_local
        ]
        return {
            "track": self.brief_track(idx),
            "answer_id": correct_q["id"],
            "answer_name": correct_q["name"],
            "answer_score": round(float(row[correct_local]), 2),
            "options": options,
            "top_scenes": self.top_scenes[idx][:4],
        }

    # ------------------------------------------------------------------
    # Search & Curiosity Query Engine
    # ------------------------------------------------------------------
    def _id_mask(self, ids: set[int] | None) -> np.ndarray:
        if ids is None:
            return np.ones(self.n, dtype=bool)
        mask = np.zeros(self.n, dtype=bool)
        mask[[self.id_to_idx[tid] for tid in ids if tid in self.id_to_idx]] = True
        return mask

    def search_tracks(self, q: str, limit: int = 20, allowed_ids: set[int] | None = None) -> list[dict[str, Any]]:
        q = q.strip().lower()
        tokens = [tok for tok in q.split() if tok]
        hits = []
        for i, t in enumerate(self.tracks):
            if allowed_ids is not None and t["id"] not in allowed_ids:
                continue
            title_l = t["title"].lower()
            artist_l = t["artist"].lower()
            album_l = t["album"].lower()
            blob = self.search_blobs[i]
            score = 0.0
            ok = True
            for tok in tokens:
                if tok in title_l:
                    score += 10.0 + (3.0 if title_l.startswith(tok) else 0.0)
                elif tok in artist_l:
                    score += 7.0
                elif tok in album_l:
                    score += 3.0
                elif tok in blob:
                    score += 1.5
                else:
                    ok = False
                    break
            if ok:
                hits.append((score, i))
        hits.sort(key=lambda x: -x[0])
        return [self.brief_track(i) for _, i in hits[:limit]]

    def search_local(self, text: str, limit: int, allowed_ids: set[int] | None = None) -> list[dict]:
        """Literal matches first, then explicit words from the local Decisions taxonomy."""
        text = text.casefold().strip()
        direct = self.search_tracks(text, limit=limit, allowed_ids=allowed_ids)
        if not self.tagged_count or len(direct) == limit:
            return direct

        def matches(question: dict) -> bool:
            # Split bilingual labels at their own punctuation, never invent intent.
            words = re.split(r"[\s/、·（）()，,｜|]+", question["name"].casefold())
            return any(len(w) >= 2 and w in text for w in [*words, question["en"].casefold()]) or any(
                name and name.casefold() in text for name in
                (messages(lang).get("tax." + question["id"]) for lang in LANGUAGES)
            )

        facets = []
        for q in self.noul_qs:
            if matches(q):
                facets.append((q["name"], self.noul_mat[:, q["col"]]))
        for q in self.score_qs:
            if q["category"] == "scene" and matches(q):
                facets.append((q["name"], self.score_mat[:, q["col"]] / 5))
        if not facets:
            return direct
        weights = np.column_stack([values for _, values in facets])
        weights[weights < 0.55] = 0
        totals = weights.sum(axis=1)
        seen = {t["id"] for t in direct}
        for i in np.argsort(-totals):
            if not totals[i] or len(direct) >= limit:
                break
            tid = self.tracks[i]["id"]
            if tid in seen or (allowed_ids is not None and tid not in allowed_ids):
                continue
            reasons = [facets[j][0] for j in np.argsort(-weights[i]) if weights[i, j] > 0]
            direct.append({**self.brief_track(int(i)), "hit_reasons": reasons[:3]})
        return direct

    def suggest_facets(self, q: str, limit: int = 16) -> list[dict[str, Any]]:
        q = q.strip().lower()
        out: list[dict[str, Any]] = []

        # Quick natural-word aliases
        if not q or any(k in q for k in ("慢", "缓", "bpm", "快", "速", "slow", "fast", "遅", "速い")):
            if not q or "慢" in q or "缓" in q or "slow" in q or "遅" in q:
                out.append({"type": "bpm", "id": "bpm_slow", "label": msg("api.engine.060"), "max": 95})
            if not q or "快" in q or "速" in q or "fast" in q:
                out.append({"type": "bpm", "id": "bpm_fast", "label": msg("api.engine.061"), "min": 140})

        # Scores (mood, scene, base)
        for sq in self.score_qs:
            if not q or q in sq["name"].lower() or q in sq["en"].lower() or q in sq["category_zh"].lower() or q in aliases("tax." + sq["id"]):
                out.append(
                    {
                        "type": "score",
                        "id": sq["id"],
                        "label": sq["name"],
                        "category": sq["category_zh"],
                        "min": 3.0,
                        "max": 5.0,
                    }
                )
                if len(out) >= limit * 2:
                    break

        # Choices (language, era, meter, tonality)
        for cq_id, mapping in CHOICE_VALUE_ZH.items():
            c_name = messages(self._locale).get("tax." + cq_id, cq_id)
            for val, zh in mapping.items():
                if not q or q in aliases(f"option.{cq_id}.{val}") or q in val.lower() or q in c_name.lower():
                    cnt = self.choice_df.get(cq_id, {}).get(val, 0)
                    if cnt == 0:
                        continue
                    out.append(
                        {
                            "type": "choice",
                            "id": f"{cq_id}:{val}",
                            "choice_id": cq_id,
                            "value": val,
                            "label": self.choice_label(cq_id, val),
                            "category": c_name,
                            "count": cnt,
                        }
                    )

        # Noul tags (genres, instruments, vocals, production)
        noul_hits = []
        for nq in self.noul_qs:
            if nq["df"] == 0:
                continue
            if not q or q in nq["name"].lower() or q in nq["en"].lower() or q in nq["category_zh"].lower() or q in aliases("tax." + nq["id"]):
                noul_hits.append(nq)
        noul_hits.sort(key=lambda x: -x["df"])
        for nq in noul_hits[:limit]:
            out.append(
                {
                    "type": "tag",
                    "id": nq["id"],
                    "label": nq["name"],
                    "category": nq["category_zh"],
                    "count": nq["df"],
                    "mode": "strong",  # strong (>=0.65) | loose (>=0.48)
                }
            )
        return out[:limit]

    @staticmethod
    def _coerce_float(val: Any, default: float) -> float:
        if val is None or isinstance(val, bool):
            return default
        try:
            num = float(val)
        except (TypeError, ValueError):
            return default
        return num if math.isfinite(num) else default

    @staticmethod
    def _coerce_int(val: Any, default: int) -> int:
        if val is None or isinstance(val, bool):
            return default
        try:
            return int(val)
        except (TypeError, ValueError):
            return default

    def _condition_mask(self, c: dict[str, Any]) -> np.ndarray:
        kind = c.get("type")
        if kind == "score":
            qid = c.get("id")
            col = self.score_id_to_col.get(qid) if isinstance(qid, str) else None
            if col is None:
                return np.zeros(self.n, dtype=bool)
            values = self.score_mat[:, col]
            lo = self._coerce_float(c.get("min"), 0.0)
            hi = self._coerce_float(c.get("max"), 5.0)
            return self.has_tags & self.score_present[:, col] & (values >= lo) & (values <= hi)
        if kind == "tag":
            qid = c.get("id")
            col = self.noul_id_to_col.get(qid) if isinstance(qid, str) else None
            if col is None:
                return np.zeros(self.n, dtype=bool)
            values = self.noul_mat[:, col]
            negate = bool(c.get("negate"))
            mode = c.get("mode")
            if negate:
                default_cutoff = 0.35
            elif mode == "strong":
                default_cutoff = 0.65
            elif mode in ("loose", "present"):
                default_cutoff = 0.48
            else:
                default_cutoff = 0.50
            threshold = self._coerce_float(c.get("cutoff"), default_cutoff)
            return (
                self.has_tags
                & self.noul_present[:, col]
                & ((values < threshold) if negate else (values >= threshold))
            )
        if kind == "choice":
            key, value = c.get("choice_id", ""), c.get("value", "")
            if not isinstance(key, str):
                return np.zeros(self.n, dtype=bool)
            return self.has_tags & np.fromiter((ch.get(key) == value for ch in self.choices), bool, self.n)
        if kind == "bpm":
            lo = self._coerce_float(c.get("min"), 0.0)
            hi = self._coerce_float(c.get("max"), 999.0)
            return (self._bpms >= lo) & (self._bpms <= hi)
        if kind == "cluster":
            cid = self._coerce_int(c.get("cluster_id"), -1)
            return (self.has_tags | self.has_emb_mask) & (self.cluster_ids == cid)
        if kind == "favorite":
            raw_ids = c.get("track_ids")
            if not isinstance(raw_ids, (list, tuple, set)):
                return np.zeros(self.n, dtype=bool)
            fav_ids: set[int] = set()
            for tid in raw_ids:
                if isinstance(tid, bool):
                    continue
                if isinstance(tid, int):
                    fav_ids.add(tid)
                else:
                    try:
                        fav_ids.add(int(tid))
                    except (TypeError, ValueError):
                        continue
            return self._id_mask(fav_ids)
        return np.ones(self.n, dtype=bool)

    def query_tracks(
        self,
        conditions: list[dict[str, Any]],
        text: str = "",
        sort: str = "match",
        limit: int = 80,
        allowed_ids: set[int] | None = None,
    ) -> dict[str, Any]:
        """Filter tracks by smart chips + free text, with 0-result rescue & split hints."""

        scope = self._id_mask(allowed_ids)
        tokens = text.lower().split()
        if tokens:
            scope &= np.fromiter((all(tok in blob for tok in tokens) for blob in self.search_blobs), bool, self.n)

        if limit == 0:
            # Count-only requests never need sorted cards, rescue hints or split suggestions.
            for c in conditions:
                scope &= self._condition_mask(c)
            return {"total": int(np.count_nonzero(scope)), "items": [], "rescues": [], "split_hint": None}

        # A track can be rescued by dropping one rule iff it failed exactly that rule.
        # Keep two linear arrays instead of re-running the whole query for each omission.
        failures = np.zeros(self.n, dtype=np.int32)
        last_miss = np.zeros(self.n, dtype=np.int32)
        for k, c in enumerate(conditions):
            missed = ~self._condition_mask(c)
            failures += missed
            last_miss[missed] = k
        idxs = np.flatnonzero(scope & (failures == 0))
        total = len(idxs)
        if not total:
            counts = np.bincount(last_miss[scope & (failures == 1)], minlength=len(conditions))
            rescues = [
                {"drop_index": k, "label": c.get("label", c.get("id")), "would_match": int(counts[k])}
                for k, c in enumerate(conditions) if counts[k]
            ]
            rescues.sort(key=lambda x: -x["would_match"])
            return {"total": 0, "items": [], "rescues": rescues[:3], "split_hint": None}

        if sort == "bpm_asc":
            ranked = sorted(idxs, key=lambda i: (self.tracks[i]["bpm"] is None, self.tracks[i]["bpm"] or 999))
        elif sort == "bpm_desc":
            ranked = sorted(idxs, key=lambda i: -(self.tracks[i]["bpm"] or 0))
        elif sort in {"energy", "valence"}:
            key = "energy_intensity" if sort == "energy" else "emotional_valence"
            col = self.score_id_to_col.get(key)
            if col is not None:
                vals = np.where(self.score_present[idxs, col], self.score_mat[idxs, col], -np.inf)
                ranked = idxs[np.argsort(-vals, kind="stable")]
            else:
                ranked = idxs
        else:
            score_ids = [c.get("id", "") for c in conditions if c.get("type") == "score"]
            tag_ids = [c.get("id", "") for c in conditions if c.get("type") == "tag" and not c.get("negate")]
            if not score_ids and not tag_ids:
                score_ids = ["melodic_prominence"]
            relevance = np.zeros(total, dtype=np.float64)
            for key in score_ids:
                if isinstance(key, str) and key in self.score_id_to_col:
                    col = self.score_id_to_col[key]
                    relevance += np.where(self.score_present[idxs, col], self.score_mat[idxs, col], 0.0)
            for key in tag_ids:
                if isinstance(key, str) and key in self.noul_id_to_col:
                    col = self.noul_id_to_col[key]
                    relevance += np.where(
                        self.noul_present[idxs, col],
                        self.noul_mat[idxs, col].astype(np.float64) * 2.5,
                        0.0,
                    )
            ranked = idxs[np.argsort(-relevance, kind="stable")]

        items = []
        for i_np in ranked[:limit]:
            i = int(i_np)
            hit_reasons = []
            for c in conditions:
                if c.get("type") == "score":
                    qid = c.get("id")
                    col = self.score_id_to_col.get(qid) if isinstance(qid, str) else None
                    if col is not None:
                        hit_reasons.append(f"{self.score_qs[col]['name']} {self.score_mat[i, col]:.1f}")
                elif c.get("type") == "tag" and not c.get("negate"):
                    qid = c.get("id")
                    col = self.noul_id_to_col.get(qid) if isinstance(qid, str) else None
                    if col is not None:
                        hit_reasons.append(self.noul_qs[col]["name"])
                elif c.get("type") == "choice":
                    hit_reasons.append(c.get("label", ""))
            items.append({**self.brief_track(i), "hit_reasons": hit_reasons[:4]})

        # Too-many-results split suggestion (highest variance base/mood_axis/mood dim)
        split_hint = None
        if total >= 80 and self.has_tags[idxs].sum() >= 80:
            check_cols = self.base_cols + (self.mood_axis_cols if self.mood_axis_cols else self.mood_cols)
            if check_cols:
                sub = self.score_mat[idxs[self.has_tags[idxs]]][:, check_cols]
                stds = sub.std(axis=0)
                best_local = int(np.argmax(stds))
                q = self.score_qs[check_cols[best_local]]
                split_hint = {
                    "id": q["id"],
                    "label": q["name"],
                    "category": q["category_zh"],
                    "std": round(float(stds[best_local]), 2),
                    "median": round(float(np.median(sub[:, best_local])), 2),
                }

        return {
            "total": total,
            "items": items,
            "rescues": [],
            "split_hint": split_hint,
        }

    # ------------------------------------------------------------------
    # Artist & Album Pages
    # ------------------------------------------------------------------
    def _split_display_artists(self, artist: str) -> list[str]:
        parts = re.split(r"[/,、;；]| feat\.? | ft\.? | with ", artist, flags=re.IGNORECASE)
        out = [p.strip() for p in parts if p.strip()]
        return out or [artist.strip()]

    def get_artist_page(self, artist_name: str) -> dict[str, Any] | None:
        target = artist_name.strip().lower()
        if not target:
            return None
        members = [
            i for i, t in enumerate(self.tracks)
            if t["artist"].lower() == target
            or target in {p.lower() for p in self._split_display_artists(t["artist"])}
            or target in self.artist_tokens[i]
        ]
        if not members:
            return None

        display_name = artist_name.strip()
        # Use exact capitalization from tracks when available
        for i in members:
            for p in self._split_display_artists(self.tracks[i]["artist"]):
                if p.lower() == target:
                    display_name = p
                    break

        tracks_brief = [self.brief_track(i) for i in members]
        total_dur = sum(self.tracks[i]["duration_sec"] for i in members)
        bpms = [self.tracks[i]["bpm"] for i in members if self.tracks[i]["bpm"]]
        avg_bpm = round(sum(bpms) / len(bpms), 1) if bpms else None

        # Group by album
        album_map: dict[str, list[dict[str, Any]]] = {}
        for tb in tracks_brief:
            alb = tb["album"] or msg("api.engine.062")
            album_map.setdefault(alb, []).append(tb)
        albums = [
            {
                "name": alb,
                "count": len(items),
                "cover_url": items[0]["cover_url"],
                "era_zh": items[0]["era_zh"],
                "tracks": items,
            }
            for alb, items in sorted(album_map.items(), key=lambda x: (-len(x[1]), x[0]))
        ]

        # Aggregated mood / scene / base / tags profile (tagged tracks only)
        tagged_members = [i for i in members if self.has_tags[i]]
        if tagged_members and self.mood_tag_cols and float(self.noul_mat[tagged_members][:, self.mood_tag_cols].max()) > 0.0:
            mt_avg = self.noul_mat[tagged_members][:, self.mood_tag_cols].mean(axis=0)
            mt_order = np.argsort(-mt_avg)[:6]
            top_moods = [
                {
                    "id": self.noul_qs[self.mood_tag_cols[int(o)]]["id"],
                    "name": self.noul_qs[self.mood_tag_cols[int(o)]]["name"],
                    "score": round(float(mt_avg[int(o)]), 2),
                }
                for o in mt_order
                if float(mt_avg[int(o)]) >= 0.30
            ]
        elif tagged_members and self.mood_cols:
            mood_avg = self.score_mat[tagged_members][:, self.mood_cols].mean(axis=0)
            m_order = np.argsort(-mood_avg)[:6]
            top_moods = [
                {
                    "id": self.score_qs[self.mood_cols[int(o)]]["id"],
                    "name": self.score_qs[self.mood_cols[int(o)]]["name"],
                    "score": round(float(mood_avg[int(o)]), 2),
                }
                for o in m_order
            ]
        else:
            top_moods = []

        if tagged_members and self.scene_cols:
            scene_avg = self.score_mat[tagged_members][:, self.scene_cols].mean(axis=0)
            s_order = np.argsort(-scene_avg)[:5]
            top_scenes = [
                {
                    "id": self.score_qs[self.scene_cols[int(o)]]["id"],
                    "name": self.score_qs[self.scene_cols[int(o)]]["name"],
                    "score": round(float(scene_avg[int(o)]), 2),
                }
                for o in s_order
            ]
        else:
            top_scenes = []

        top_tags = []
        if tagged_members and self.noul_qs:
            noul_mean = self.noul_mat[tagged_members].mean(axis=0)
            tag_scored = []
            for q in self.noul_qs:
                if q["is_generic"]:
                    continue
                val = float(noul_mean[q["col"]])
                if val < 0.38:
                    continue
                tag_scored.append((val * q["explain_penalty"] * min(2.0, q["idf"] / 2.0), val, q))
            tag_scored.sort(key=lambda x: -x[0])
            top_tags = [
                {"id": q["id"], "name": q["name"], "category": q["category_zh"], "score": round(val, 2)}
                for _, val, q in tag_scored[:12]
            ]

        # Cluster distribution
        fam_counts: dict[int, int] = {}
        for i in members:
            if not (self.has_tags[i] or self.has_emb_mask[i]):
                continue
            cid = self.tracks[i]["cluster_id"]
            fam_counts[cid] = fam_counts.get(cid, 0) + 1
        families = [
            {**self.clusters[cid], "artist_track_count": cnt}
            for cid, cnt in sorted(fam_counts.items(), key=lambda x: -x[1])[:4]
        ]

        # Similar artists in embedding / feature space!
        feat_space = self._projection_feature_matrix()
        sim_artists = []
        if feat_space.shape[1] > 0:
            a_vec = feat_space[members].mean(axis=0)
            an = float(np.linalg.norm(a_vec))
            if an > 1e-8:
                a_vec = a_vec / an
                other_groups: dict[str, list[int]] = {}
                member_set = set(members)
                for i, t in enumerate(self.tracks):
                    if i in member_set:
                        continue
                    primary = self._split_display_artists(t["artist"])[0]
                    if primary.lower() == target:
                        continue
                    other_groups.setdefault(primary, []).append(i)

                for oname, idxs in other_groups.items():
                    ov = feat_space[idxs].mean(axis=0)
                    ovn = float(np.linalg.norm(ov))
                    if ovn < 1e-8:
                        continue
                    sim = float(np.dot(a_vec, ov / ovn))
                    sim_artists.append(
                        {
                            "name": oname,
                            "count": len(idxs),
                            "similarity": round(sim, 3),
                            "cover_url": f"/api/cover/{self.tracks[idxs[0]]['id']}",
                        }
                    )
                sim_artists.sort(key=lambda x: -x["similarity"])

        return {
            "name": display_name,
            "track_count": len(members),
            "album_count": len(albums),
            "total_duration_sec": round(total_dur, 1),
            "avg_bpm": avg_bpm,
            "accent_color": families[0]["color"] if families else "#e5a654",
            "cover_urls": [t["cover_url"] for t in tracks_brief[:4]],
            "top_moods": top_moods,
            "top_scenes": top_scenes,
            "top_tags": top_tags,
            "families": families,
            "albums": albums,
            "tracks": tracks_brief,
            "similar_artists": sim_artists[:8],
        }

    def get_album_page(self, album_name: str, artist_hint: str = "") -> dict[str, Any] | None:
        target = album_name.strip().lower()
        if not target:
            return None
        members = [i for i, t in enumerate(self.tracks) if (t["album"] or "").strip().lower() == target]
        if artist_hint.strip():
            ah = artist_hint.strip().lower()
            narrowed = [i for i in members if ah in self.tracks[i]["artist"].lower()]
            if narrowed:
                members = narrowed
        if not members:
            return None
        tracks_brief = [self.brief_track(i) for i in members]
        artists = []
        seen_a = set()
        for t in tracks_brief:
            for p in self._split_display_artists(t["artist"]):
                if p.lower() not in seen_a:
                    seen_a.add(p.lower())
                    artists.append(p)
        tagged_members = [i for i in members if self.has_tags[i]]
        if tagged_members and self.mood_tag_cols and float(self.noul_mat[tagged_members][:, self.mood_tag_cols].max()) > 0.0:
            mt_avg = self.noul_mat[tagged_members][:, self.mood_tag_cols].mean(axis=0)
            mt_order = np.argsort(-mt_avg)[:4]
            alb_moods = [
                {"name": self.noul_qs[self.mood_tag_cols[int(o)]]["name"], "score": round(float(mt_avg[int(o)]), 2)}
                for o in mt_order
                if float(mt_avg[int(o)]) >= 0.35
            ]
        elif tagged_members and self.mood_cols:
            mood_avg = self.score_mat[tagged_members][:, self.mood_cols].mean(axis=0)
            m_order = np.argsort(-mood_avg)[:4]
            alb_moods = [
                {"name": self.score_qs[self.mood_cols[int(o)]]["name"], "score": round(float(mood_avg[int(o)]), 2)}
                for o in m_order
            ]
        else:
            alb_moods = []
        return {
            "name": self.tracks[members[0]]["album"] or album_name,
            "artists": artists[:6],
            "primary_artist": artists[0] if artists else "",
            "track_count": len(members),
            "total_duration_sec": round(sum(self.tracks[i]["duration_sec"] for i in members), 1),
            "era_zh": tracks_brief[0]["era_zh"],
            "cover_url": tracks_brief[0]["cover_url"],
            "accent_color": tracks_brief[0]["cluster_color"],
            "top_moods": alb_moods,
            "tracks": tracks_brief,
        }

    @property
    def emb_centered(self) -> np.ndarray | None:
        val = self._emb_centered_state[0]
        return None if val is _UNRESOLVED else val

    @emb_centered.setter
    def emb_centered(self, value: np.ndarray | None) -> None:
        with self._modality_lock:
            self._emb_centered_state[0] = _UNRESOLVED if value is None else value

    def _load_modality_centroids(self) -> None:
        """Use a fixed reference for images and the current library for audio."""
        self.emb_centered = None
        self.image_mean: np.ndarray | None = None
        if self.emb_count < 2 or self.embed_dim != 3072 or self.embedding_model != IMAGE_MEAN_MODEL:
            return
        try:
            mean = np.load(IMAGE_MEAN_PATH, allow_pickle=False)
        except (OSError, ValueError, EOFError):
            return
        if not isinstance(mean, np.ndarray) or mean.shape != (self.embed_dim,) or mean.dtype != np.float32:
            return
        if not 0 < np.linalg.norm(mean) <= 1.00001:
            return
        # Subtract the actual mean of the 24 vectors, not its unit direction.
        mean.setflags(write=False)
        self.image_mean = mean

    def _resolve_modality_centroid(self, mode: str) -> np.ndarray | None:
        if mode != "image" or self.image_mean is None or self.emb_count < 2:
            return None
        val = self._emb_centered_state[0]
        if val is _UNRESOLVED:
            with self._modality_lock:
                val = self._emb_centered_state[0]
                if val is _UNRESOLVED:
                    sub = self.emb_mat[self.has_emb_mask]
                    sub -= self._audio_mean
                    norms = np.linalg.norm(sub, axis=1, keepdims=True)
                    if np.any(norms < 1e-8):
                        val = None
                    else:
                        sub /= norms
                        if self.emb_count == self.n:
                            val = sub
                        else:
                            centered = np.zeros_like(self.emb_mat)
                            centered[self.has_emb_mask] = sub
                            val = centered
                    self._emb_centered_state[0] = val
        return self.image_mean if val is not None else None

    def has_modality_centroid(self, mode: str = "text", query: np.ndarray | None = None) -> bool:
        mu = self._resolve_modality_centroid(mode)
        if mu is None or query is None:
            return mu is not None
        return bool(np.linalg.norm(query / max(np.linalg.norm(query), 1e-8) - mu) > 1e-8)

    def embedding_scores(
        self,
        query_vec: np.ndarray,
        allowed_ids: set[int] | None = None,
        mode: str = "text",
    ) -> tuple[np.ndarray, int]:
        """Cosines for the entire scope so local filters can run before any top-k cut."""
        if self.n == 0 or self.embed_dim == 0 or self.emb_count == 0:
            raise ValueError(msg("api.engine.063"))
        q = np.asarray(query_vec, dtype=np.float32).reshape(-1)
        if q.shape[0] != self.embed_dim:
            raise ValueError(f"Query vector dim {q.shape[0]} != library dim {self.embed_dim}")
        norm = float(np.linalg.norm(q))
        if not math.isfinite(norm) or norm <= 1e-8:
            raise ValueError("Query vector norm is zero")
        q = q / norm

        matrix = self.emb_mat
        mu_q = self._resolve_modality_centroid(mode)
        centered = self.emb_centered
        if mu_q is not None and centered is not None:
            qc = q - mu_q
            qc_norm = float(np.linalg.norm(qc))
            if qc_norm > 1e-8:
                matrix, q = centered, qc / qc_norm

        sims = matrix @ q
        np.clip(sims, -1, 1, out=sims)
        valid = self.has_emb_mask
        if allowed_ids is not None:
            valid = valid & self._id_mask(allowed_ids)
        sims[~valid] = -999.0
        return sims, int(np.count_nonzero(valid))

    def search_by_embedding(
        self,
        query_vec: np.ndarray,
        limit: int = 30,
        allowed_ids: set[int] | None = None,
        mode: str = "text",
    ) -> list[dict[str, Any]]:
        """Rank tracks by cosine similarity (double-centered when modality centroids exist)."""
        sims, pool_n = self.embedding_scores(query_vec, allowed_ids, mode)
        if pool_n == 0:
            return []
        k = max(1, min(int(limit), pool_n))
        top_idx = np.argpartition(-sims, k - 1)[:k]
        top_idx = top_idx[np.argsort(-sims[top_idx])]

        top_s = float(sims[int(top_idx[0])])
        bot_s = float(sims[int(top_idx[-1])])
        span = max(top_s - bot_s, 1e-4)

        items: list[dict[str, Any]] = []
        for rank, idx_np in enumerate(top_idx, start=1):
            idx = int(idx_np)
            s = float(sims[idx])
            item = self.brief_track(idx)
            item["similarity"] = round(s, 4)
            item["rel_score"] = round(max(0.08, min(1.0, (s - bot_s) / span)), 3) if k > 1 else 1.0
            item["rank"] = rank
            item["hit_reasons"] = [m["name"] for m in self.top_moods[idx][:2]]
            items.append(item)
        return items

    def get_catalog_meta(self) -> dict[str, Any]:
        meta_moods = (
            [{"id": self.noul_qs[c]["id"], "label": self.noul_qs[c]["name"]} for c in self.mood_tag_cols]
            if self.mood_tag_cols
            else [{"id": self.score_qs[c]["id"], "label": self.score_qs[c]["name"]} for c in self.mood_cols]
        )
        return {
            "lenses": lens_meta(),
            "clusters": self.clusters,
            "top_scenes": [
                {"id": self.score_qs[c]["id"], "label": self.score_qs[c]["name"]}
                for c in self.scene_cols
            ],
            "top_moods": meta_moods,
            "stats": {
                "tagged_count": self.tagged_count,
                "track_count": self.n,
                "embedded_count": self.emb_count,
                "embedding_model": self.embedding_model,
                "map_method": self.map_method,
                "hybrid_count": int((self.has_tags & self.has_emb_mask).sum()),
                "embed_dim": self.embed_dim,
                "dup_count": self.dup_count,
                "short_count": self.short_count,
            },
        }
