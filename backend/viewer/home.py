"""Editorial homepage curation engine for Encore.

Builds the three-layer discovery homepage strictly from the read-only in-memory
``MusicEngine`` and optional locally curated sound-feature JSON files (matching
``docs/skills/encore-sound-feature/assets/feature.template.json``):

1. Sound Feature (声音特写): one small, audible detail linking 2-4 tracks from
   the user's own collection, backed by an exact replayable ``/api/query`` payload.
2. Casual Shelf (随手翻翻): an unhurried, interleaved random handful of records
   avoiding consecutive artist or album repeats.
3. Collection Glance (曲库一瞥): macro insights about language spread, cross-
   language sonic overlap, collection outliers, and cross-family sound threads,
   paired with highlight coordinates for an embedded miniature galaxy map.
"""

from __future__ import annotations

from viewer.i18n import msg

import json
import random
from datetime import date
from pathlib import Path
from typing import Any

import numpy as np

from viewer.engine import MusicEngine, seed_int

SOUND_CATEGORIES = {"instruments_timbres", "vocals", "production_structure"}

def _compute_generic_sound_ids(eng: MusicEngine, pool_arr: np.ndarray) -> set[str]:
    """Dynamically detect overly ubiquitous sound tags in the active library scope."""
    generic = set(getattr(eng, "common_explain_tag_ids", ()))
    n_scope = int(pool_arr.size)
    if n_scope < 20 or eng.noul_mat.shape[1] == 0:
        return generic
    for q in eng.noul_qs:
        if q["category"] not in SOUND_CATEGORIES:
            continue
        hits = int((eng.noul_mat[pool_arr, q["col"]] >= 0.65).sum())
        if hits / n_scope >= 0.32:
            generic.add(q["id"])
    return generic

# Listener-friendly copy catalog keyed by v1.6 question_id.
# Rules (matching docs/skills/encore-sound-feature/SKILL.md):
# - Plain, vivid listener language instead of raw taxonomy labels.
# - One concrete listening cue per feature.
# - Respect compound tags (never claim a single instrument when a tag pairs two).
# - Never invent timestamps, song sections, or personal listening history.
_FEATURE_COPY: dict[str, tuple[str, str]] = {
    "inst_chiptune_wave": (
        "api.home.001",
        "api.home.002",
    ),
    "inst_music_box": (
        "api.home.003",
        "api.home.004",
    ),
    "inst_brass_section": (
        "api.home.005",
        "api.home.006",
    ),
    "inst_distortion_wall": (
        "api.home.007",
        "api.home.008",
    ),
    "prod_dry_intimate": (
        "api.home.009",
        "api.home.010",
    ),
    "inst_claps_snaps": (
        "api.home.011",
        "api.home.012",
    ),
    "prod_quiet_loud": (
        "api.home.013",
        "api.home.014",
    ),
    "harm_blues_jazz_chroma": (
        "api.home.015",
        "api.home.016",
    ),
    "inst_marimba": (
        "api.home.017",
        "api.home.018",
    ),
    "inst_rhodes_ep": (
        "api.home.019",
        "api.home.020",
    ),
    "prod_sidechain": (
        "api.home.021",
        "api.home.022",
    ),
    "voc_breathy_whisper": (
        "api.home.023",
        "api.home.024",
    ),
    "voc_falsetto": (
        "api.home.025",
        "api.home.026",
    ),
    "inst_trumpet": (
        "api.home.027",
        "api.home.028",
    ),
    "inst_tr808": (
        "api.home.029",
        "api.home.030",
    ),
    "inst_pluck_synth": (
        "api.home.031",
        "api.home.032",
    ),
    "prod_sparse_minimal": (
        "api.home.033",
        "api.home.034",
    ),
    "prod_unplugged": (
        "api.home.035",
        "api.home.036",
    ),
    "prod_glitch_stutter": (
        "api.home.037",
        "api.home.038",
    ),
    "inst_suona": (
        "api.home.039",
        "api.home.040",
    ),
    "inst_felt_piano": (
        "api.home.041",
        "api.home.042",
    ),
    "inst_strings_swell": (
        "api.home.043",
        "api.home.044",
    ),
    "inst_grand_piano": (
        "api.home.045",
        "api.home.046",
    ),
    "inst_acoustic_guitar": (
        "api.home.047",
        "api.home.048",
    ),
    "inst_clean_eguitar": (
        "api.home.049",
        "api.home.050",
    ),
    "inst_analog_pad": (
        "api.home.051",
        "api.home.052",
    ),
    "struct_instrumental_solo": (
        "api.home.053",
        "api.home.054",
    ),
    "inst_timpani": (
        "api.home.055",
        "api.home.056",
    ),
    "inst_oboe_bassoon": (
        "api.home.057",
        "api.home.058",
    ),
    "harm_modal_ethnic": (
        "api.home.059",
        "api.home.060",
    ),
    "inst_sub_bass": (
        "api.home.061",
        "api.home.062",
    ),
    "voc_autotune": (
        "api.home.063",
        "api.home.064",
    ),
    "voc_pitch_shifted": (
        "api.home.065",
        "api.home.066",
    ),
    "struct_crescendo": (
        "api.home.067",
        "api.home.068",
    ),
    "inst_double_kick": (
        "api.home.069",
        "api.home.070",
    ),
    "inst_saxophone": (
        "api.home.071",
        "api.home.072",
    ),
    "inst_violin_solo": (
        "api.home.073",
        "api.home.074",
    ),
    "inst_cello_solo": (
        "api.home.075",
        "api.home.076",
    ),
    "inst_pizzicato": (
        "api.home.077",
        "api.home.078",
    ),
    "inst_harpsichord": (
        "api.home.079",
        "api.home.080",
    ),
    "inst_accordion": (
        "api.home.081",
        "api.home.082",
    ),
    "inst_flute": (
        "api.home.083",
        "api.home.084",
    ),
    "inst_harmonica": (
        "api.home.085",
        "api.home.086",
    ),
    "inst_slap_bass": (
        "api.home.087",
        "api.home.088",
    ),
    "inst_synth_arp": (
        "api.home.089",
        "api.home.090",
    ),
    "inst_supersaw": (
        "api.home.091",
        "api.home.092",
    ),
    "inst_guzheng": (
        "api.home.093",
        "api.home.094",
    ),
    "inst_shamisen": (
        "api.home.095",
        "api.home.096",
    ),
    "inst_erhu": (
        "api.home.097",
        "api.home.098",
    ),
    "inst_dizi_xiao": (
        "api.home.099",
        "api.home.100",
    ),
    "prod_lofi_crackle": (
        "api.home.101",
        "api.home.102",
    ),
    "prod_gated_reverb": (
        "api.home.103",
        "api.home.104",
    ),
    "prod_raw_demo": (
        "api.home.105",
        "api.home.106",
    ),
    "struct_buildup_drop": (
        "api.home.107",
        "api.home.108",
    ),
    "struct_loop_based": (
        "api.home.109",
        "api.home.110",
    ),
    "struct_key_change": (
        "api.home.111",
        "api.home.112",
    ),
    "voc_rap": (
        "api.home.113",
        "api.home.114",
    ),
    "voc_melodic_rap": (
        "api.home.115",
        "api.home.116",
    ),
    "voc_melisma": (
        "api.home.117",
        "api.home.118",
    ),
    "voc_ethereal_choir": (
        "api.home.119",
        "api.home.120",
    ),
    "inst_pipe_organ": (
        "api.home.121",
        "api.home.122",
    ),
    "inst_vibraphone": (
        "api.home.123",
        "api.home.124",
    ),
    "inst_brush_drums": (
        "api.home.125",
        "api.home.126",
    ),
    "inst_nylon_guitar": (
        "api.home.127",
        "api.home.128",
    ),
}

_LANGUAGE_PALETTE = ("#4c7fd1", "#d4844a", "#4fa387", "#9a72c9")


def _primary_artist(artist: str) -> str:
    raw = (artist or "").strip()
    if not raw:
        return ""
    for sep in ("/", ",", "、", ";", "；", " feat.", " ft."):
        if sep in raw:
            raw = raw.split(sep, 1)[0].strip()
    return raw.casefold()


def _track_with_user(
    eng: MusicEngine,
    idx: int,
    notes_map: dict[int, dict[str, Any]],
) -> dict[str, Any]:
    brief = eng.brief_track(idx)
    note = notes_map.get(int(brief["id"])) or {
        "favorite": False,
        "important": False,
        "note": "",
        "updated_at": None,
    }
    brief["user"] = dict(note)
    return brief


def _pick_diverse_tracks(
    eng: MusicEngine,
    indices: list[int],
    limit: int = 4,
    avoid_lead_ids: set[int] | None = None,
) -> list[int]:
    """Select up to ``limit`` tracks: strongest first, then prefer new artists & families."""
    if not indices:
        return []
    avoid_lead_ids = avoid_lead_ids or set()
    ordered = list(indices)

    # Pick lead track (prefer one not already used as another feature's lead)
    lead = next((i for i in ordered if eng.tracks[i]["id"] not in avoid_lead_ids), ordered[0])
    selected = [lead]
    seen_titles = {eng.tracks[lead]["title"].strip().casefold()}
    seen_artists = {_primary_artist(eng.tracks[lead]["artist"])}
    seen_fams = {eng.tracks[lead]["cluster_id"]}

    while len(selected) < limit:
        best_idx = None
        best_key: tuple[int, int, int] | None = None
        for rank, idx in enumerate(ordered):
            if idx in selected:
                continue
            title_k = eng.tracks[idx]["title"].strip().casefold()
            if title_k in seen_titles:
                continue
            art_k = _primary_artist(eng.tracks[idx]["artist"])
            fam_k = eng.tracks[idx]["cluster_id"]
            key = (
                1 if art_k not in seen_artists else 0,
                1 if fam_k not in seen_fams else 0,
                -rank,
            )
            if best_key is None or key > best_key:
                best_key = key
                best_idx = idx
        if best_idx is None:
            break
        selected.append(best_idx)
        seen_titles.add(eng.tracks[best_idx]["title"].strip().casefold())
        seen_artists.add(_primary_artist(eng.tracks[best_idx]["artist"]))
        seen_fams.add(eng.tracks[best_idx]["cluster_id"])
    return selected


def _enrich_conditions(eng: MusicEngine, conditions: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Ensure every query condition has a clean display ``label`` for QueryView chips."""
    enriched: list[dict[str, Any]] = []
    for cond in conditions:
        if not isinstance(cond, dict):
            continue
        item = dict(cond)
        if not item.get("label"):
            ctype = item.get("type")
            cid = str(item.get("id") or "")
            if ctype == "tag" and cid in eng.noul_id_to_col:
                item["label"] = eng.noul_qs[eng.noul_id_to_col[cid]]["name"]
            elif ctype == "score" and cid in eng.score_id_to_col:
                item["label"] = eng.score_qs[eng.score_id_to_col[cid]]["name"]
            elif ctype == "choice":
                item["label"] = eng.choice_label(str(item.get("choice_id") or ""), str(item.get("value") or ""))
            elif ctype == "cluster":
                cl_id = item.get("cluster_id")
                cl = next((c for c in eng.clusters if c["id"] == cl_id), None)
                if cl:
                    item["label"] = cl["name"]
        enriched.append(item)
    return enriched


def _load_curated_features(
    eng: MusicEngine,
    *,
    features_path: Path | None,
    playlist_id: int | None,
    allowed_ids: set[int] | None,
    notes_map: dict[int, dict[str, Any]],
) -> list[dict[str, Any]]:
    """Load and live-verify optional local Skill-generated JSON features."""
    if not features_path or not features_path.is_file():
        return []
    try:
        raw = json.loads(features_path.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return []

    if isinstance(raw, dict):
        entries = raw.get("features") if isinstance(raw.get("features"), list) else [raw]
    elif isinstance(raw, list):
        entries = raw
    else:
        return []

    verified: list[dict[str, Any]] = []
    for entry in entries:
        if not isinstance(entry, dict):
            continue
        title = str(entry.get("title") or "").strip()
        cue = str(entry.get("listening_cue") or "").strip()
        query_raw = entry.get("query")
        if not title or not cue or not isinstance(query_raw, dict):
            continue

        entry_pl = query_raw.get("playlist_id")
        if playlist_id is None and entry_pl is not None:
            continue
        if playlist_id is not None and entry_pl != playlist_id:
            continue

        conds = _enrich_conditions(eng, list(query_raw.get("conditions") or []))
        if not conds:
            continue

        res = eng.query_tracks(conds, limit=400, allowed_ids=allowed_ids)
        total = int(res["total"])
        if total < 2:
            continue
        matched_ids = {int(it["id"]) for it in res["items"]}

        raw_tids = entry.get("track_ids") or []
        valid_ids: list[int] = []
        seen: set[int] = set()
        for tid in raw_tids:
            try:
                tid_int = int(tid)
            except (TypeError, ValueError):
                continue
            if tid_int in seen or tid_int not in eng.id_to_idx:
                continue
            # If the full result set fit inside the 400 cap, verify membership strictly
            if total <= 400 and tid_int not in matched_ids:
                continue
            seen.add(tid_int)
            valid_ids.append(tid_int)
            if len(valid_ids) >= 4:
                break

        if len(valid_ids) < 2:
            continue

        tag_id = ""
        label = str(entry.get("label") or "").strip()
        for c in conds:
            if c.get("type") == "tag":
                tag_id = str(c.get("id") or "")
                if not label:
                    label = str(c.get("label") or "")
                break
        if not label:
            label = str(conds[0].get("label") or msg("discovery.018"))

        tracks = [_track_with_user(eng, eng.id_to_idx[tid], notes_map) for tid in valid_ids]
        verified.append(
            {
                "source": "curated",
                "title": title,
                "listening_cue": cue,
                "label": label,
                "tag_id": tag_id,
                "total": total,
                "track_ids": valid_ids,
                "tracks": tracks,
                "query": {
                    "playlist_id": playlist_id,
                    "conditions": conds,
                },
            }
        )
    return verified


def _build_catalog_features(
    eng: MusicEngine,
    pool: list[int],
    *,
    playlist_id: int | None,
    notes_map: dict[int, dict[str, Any]],
    day_seed: str,
    exclude_tag_ids: set[str],
    limit: int = 6,
) -> list[dict[str, Any]]:
    """Mine genuine, diverse sound features directly from the active scope."""
    if len(pool) < 2 or eng.noul_mat.shape[1] == 0:
        return []

    pool_arr = np.asarray(pool, dtype=np.int64)
    n_scope = len(pool)
    candidates: list[tuple[float, dict[str, Any], list[int]]] = []

    generic_sound_ids = _compute_generic_sound_ids(eng, pool_arr)
    for q in eng.noul_qs:
        if q["category"] not in SOUND_CATEGORIES:
            continue
        qid = q["id"]
        if qid in exclude_tag_ids:
            continue
        col = q["col"]
        probs = eng.noul_mat[pool_arr, col]
        strong_local = np.where(probs >= 0.65)[0]
        cnt = int(strong_local.size)
        if cnt < 2:
            continue
        # Sort strongest matches first
        strong_local = strong_local[np.argsort(-probs[strong_local])]
        matched_idxs = [int(pool_arr[int(k)]) for k in strong_local]

        artists = {_primary_artist(eng.tracks[i]["artist"]) for i in matched_idxs}
        fams = {eng.tracks[i]["cluster_id"] for i in matched_idxs}
        titles = {eng.tracks[i]["title"].strip().casefold() for i in matched_idxs}
        if len(titles) < 2:
            continue

        ratio = cnt / max(1, n_scope)
        has_copy = qid in _FEATURE_COPY
        is_generic = qid in generic_sound_ids

        # Prefer evocative, moderately selective sounds spanning many artists & families
        # Sweet spot: neither 2-song fluke nor >40% ubiquity
        selectivity = 1.0
        if ratio > 0.42:
            selectivity = 0.25
        elif ratio > 0.26 or (cnt < 5 and n_scope >= 40):
            selectivity = 0.55

        score = (
            (len(fams) * 2.2 + min(len(artists), 60) * 0.28 + min(cnt, 120) * 0.04)
            * selectivity
            * (2.1 if has_copy else 0.72)
            * (0.18 if is_generic else 1.0)
        )
        candidates.append((score, q, matched_idxs))

    if not candidates:
        return []

    candidates.sort(key=lambda x: -x[0])
    # Take a top editorial pool and rotate daily so opening Encore each day feels fresh
    top_pool = candidates[: min(18, len(candidates))]
    if len(top_pool) > 1:
        rot = seed_int(day_seed, salt=f"feature_rot:{playlist_id}") % len(top_pool)
        top_pool = top_pool[rot:] + top_pool[:rot]

    features: list[dict[str, Any]] = []
    used_lead_ids: set[int] = set()
    used_cats: list[str] = []

    # First pass tries to rotate categories/sound families cleanly; second pass fills up to limit
    for strict_cat in (True, False):
        for _, q, matched_idxs in top_pool:
            if len(features) >= limit:
                break
            qid = q["id"]
            if any(f["tag_id"] == qid for f in features):
                continue
            if strict_cat and used_cats and used_cats[-1] == q["category"] and len(top_pool) > limit:
                continue

            picked = _pick_diverse_tracks(eng, matched_idxs, limit=4, avoid_lead_ids=used_lead_ids)
            if len(picked) < 2:
                continue
            used_lead_ids.add(eng.tracks[picked[0]]["id"])
            used_cats.append(q["category"])

            label = q["name"]
            if qid in _FEATURE_COPY:
                title, cue = map(msg, _FEATURE_COPY[qid])
            else:
                title = msg("api.home.129", label)
                cue = msg("api.home.130", label)

            tracks = [_track_with_user(eng, i, notes_map) for i in picked]
            features.append(
                {
                    "source": "catalog",
                    "title": title,
                    "listening_cue": cue,
                    "label": label,
                    "tag_id": qid,
                    "total": len(matched_idxs),
                    "track_ids": [t["id"] for t in tracks],
                    "tracks": tracks,
                    "query": {
                        "playlist_id": playlist_id,
                        "conditions": [
                            {"type": "tag", "id": qid, "label": label, "mode": "strong"}
                        ],
                    },
                }
            )
    return features


def _build_casual_shelf(
    eng: MusicEngine,
    pool: list[int],
    *,
    notes_map: dict[int, dict[str, Any]],
    seed: str,
    count: int = 10,
    avoid_ids: set[int] | None = None,
) -> list[dict[str, Any]]:
    """Pull a relaxed handful of records from the shelf without consecutive artist/album repeats."""
    if not pool:
        return []
    avoid_ids = avoid_ids or set()
    rng = random.Random(seed_int(seed, salt="casual_shelf"))

    # Prefer tracks outside the active hero feature when pool is comfortably larger
    working = [i for i in pool if eng.tracks[i]["id"] not in avoid_ids]
    if len(working) < min(count, len(pool)):
        working = list(pool)

    # Interleave across sound families for visual & musical variety
    by_fam: dict[int, list[int]] = {}
    for i in working:
        by_fam.setdefault(eng.tracks[i]["cluster_id"], []).append(i)
    for lst in by_fam.values():
        rng.shuffle(lst)

    fam_keys = list(by_fam.keys())
    rng.shuffle(fam_keys)
    stream: list[int] = []
    while fam_keys:
        next_keys: list[int] = []
        for fk in fam_keys:
            if by_fam[fk]:
                stream.append(by_fam[fk].pop())
            if by_fam[fk]:
                next_keys.append(fk)
        if len(next_keys) > 1:
            rng.shuffle(next_keys)
        fam_keys = next_keys

    chosen: list[int] = []
    seen_artists: set[str] = set()
    seen_albums: set[str] = set()
    seen_titles: set[str] = set()

    # Pass 1: strictly unique artist, album, and title
    for i in stream:
        if len(chosen) >= count:
            break
        t = eng.tracks[i]
        art = _primary_artist(t["artist"])
        alb = (t["album"] or "").strip().casefold()
        tit = t["title"].strip().casefold()
        if tit in seen_titles:
            continue
        if art and art in seen_artists:
            continue
        if alb and alb in seen_albums:
            continue
        chosen.append(i)
        if art:
            seen_artists.add(art)
        if alb:
            seen_albums.add(alb)
        seen_titles.add(tit)

    # Pass 2 (for small/single-artist libraries): avoid consecutive same artist or album
    if len(chosen) < min(count, len(working)):
        chosen_set = set(chosen)
        remaining = [i for i in stream if i not in chosen_set]
        while len(chosen) < min(count, len(working)) and remaining:
            last_art = _primary_artist(eng.tracks[chosen[-1]]["artist"]) if chosen else ""
            last_alb = (eng.tracks[chosen[-1]]["album"] or "").strip().casefold() if chosen else ""
            pick_pos = next(
                (
                    pos
                    for pos, i in enumerate(remaining)
                    if _primary_artist(eng.tracks[i]["artist"]) != last_art
                    and (not last_alb or (eng.tracks[i]["album"] or "").strip().casefold() != last_alb)
                ),
                0,
            )
            chosen.append(remaining.pop(pick_pos))

    return [_track_with_user(eng, i, notes_map) for i in chosen]


def _pair_short_cue(eng: MusicEngine, ia: int, ib: int) -> str:
    exp = eng.explain_pair(ia, ib, lens="vector")
    shared_tags = [
        s["label"]
        for s in (exp.get("shared") or [])
        if s.get("kind") == "tag" and s.get("category") in (msg("sound-filters.012"), msg("sound-filters.013"), msg("sound-filters.011"))
    ]
    if not shared_tags:
        shared_tags = [s["label"] for s in (exp.get("shared") or []) if s.get("kind") == "tag"]
    if shared_tags:
        return msg("api.home.131") + "、".join(shared_tags[:2])
    short = str(exp.get("short_reason") or "").strip()
    return short or msg("api.home.132")


def _build_collection_insights(
    eng: MusicEngine,
    pool: list[int],
    *,
    playlist_id: int | None,
    notes_map: dict[int, dict[str, Any]],
    day_seed: str,
    lead_feature_tag_id: str = "",
) -> list[dict[str, Any]]:
    """Compute up to 4 macro insights backed by real galaxy coordinates and tracks."""
    if len(pool) < 6:
        return []

    insights: list[dict[str, Any]] = []
    pool_arr = np.asarray(pool, dtype=np.int64)
    cluster_by_id = {c["id"]: c for c in eng.clusters}
    feat_space = eng._projection_feature_matrix()

    # 1. Dominant Language Spread (e.g. "你的 N 首主力语种歌曲，散落在多种不同的声音里")
    lang_groups: dict[str, list[int]] = {}
    lang_labels: dict[str, str] = {}
    for i in pool:
        lid = (eng.tracks[i].get("language") or "").strip()
        lzh = (eng.tracks[i]["language_zh"] or "").strip()
        if not lid or not lzh or lid == "none_wordless" or lzh in (msg("map.056"), msg("option.vocal_language.none_wordless")):
            continue
        lang_groups.setdefault(lid, []).append(i)
        lang_labels[lid] = lzh

    ordered_langs = sorted(lang_groups.items(), key=lambda x: -len(x[1]))
    if ordered_langs:
        dom_lang_id, dom_idxs = ordered_langs[0]
        dom_lang = lang_labels[dom_lang_id]
        fam_buckets: dict[int, list[int]] = {}
        for i in dom_idxs:
            fam_buckets.setdefault(eng.tracks[i]["cluster_id"], []).append(i)
        ranked_fams = sorted(fam_buckets.items(), key=lambda x: -len(x[1]))
        if len(dom_idxs) >= 8 and len(ranked_fams) >= 3:
            # Pick 4 contrasting sound families (largest + spread across the rest)
            picked_fams = ranked_fams[:2] + [ranked_fams[len(ranked_fams) // 2], ranked_fams[-1]]
            dedup_fams: list[tuple[int, list[int]]] = []
            for cid, members in picked_fams:
                if all(c != cid for c, _ in dedup_fams):
                    dedup_fams.append((cid, members))
            for cid, members in ranked_fams:
                if len(dedup_fams) >= 4:
                    break
                if all(c != cid for c, _ in dedup_fams):
                    dedup_fams.append((cid, members))

            rep_tracks: list[dict[str, Any]] = []
            used_arts: set[str] = set()
            legend: list[dict[str, str]] = []
            for cid, members in dedup_fams[:4]:
                cmeta = cluster_by_id.get(cid, {"name": msg("api.home.133", cid), "color": "#5b8bd9"})
                legend.append({"label": cmeta["name"], "color": cmeta["color"]})
                # Pick member closest to cluster center (or diverse artist)
                chosen = members[0]
                if feat_space.shape[1] > 0 and len(members) > 1:
                    sub = feat_space[members]
                    cv = sub.mean(axis=0)
                    cn = float(np.linalg.norm(cv))
                    if cn > 1e-8:
                        order = np.argsort(-(sub @ (cv / cn)))
                        for k in order:
                            cand = members[int(k)]
                            if _primary_artist(eng.tracks[cand]["artist"]) not in used_arts:
                                chosen = cand
                                break
                used_arts.add(_primary_artist(eng.tracks[chosen]["artist"]))
                tr = _track_with_user(eng, chosen, notes_map)
                tr["insight_note"] = cmeta["name"]
                rep_tracks.append(tr)

            first_fam = cluster_by_id.get(dedup_fams[0][0], {}).get("name", "")
            last_fam = cluster_by_id.get(dedup_fams[-1][0], {}).get("name", "")
            insights.append(
                {
                    "kind": "lang_spread",
                    "eyebrow": msg("api.home.134"),
                    "title": msg("api.home.135", len(dom_idxs), dom_lang, len(ranked_fams)),
                    "summary": (
                        msg("api.home.136", first_fam, len(dedup_fams[0][1]), last_fam)
                    ),
                    "tracks": rep_tracks,
                    "pairs": [],
                    "map": {
                        "mode": "family",
                        "highlight_ids": [eng.tracks[i]["id"] for i in dom_idxs],
                        "secondary_ids": [],
                        "pin_ids": [t["id"] for t in rep_tracks],
                        "legend": legend,
                    },
                    "action": {
                        "kind": "map",
                        "label": msg("api.home.137"),
                        "color_mode": "lang",
                        "filter_group": dom_lang_id,
                        "focus_id": None,
                        "query": None,
                    },
                }
            )

    # 2. Cross-Language Sonic Overlap (top 2 vocal languages)
    if len(ordered_langs) >= 2 and feat_space.shape[1] > 0:
        (lang_a_id, idxs_a), (lang_b_id, idxs_b) = ordered_langs[0], ordered_langs[1]
        lang_a, lang_b = lang_labels[lang_a_id], lang_labels[lang_b_id]
        if len(idxs_a) >= 4 and len(idxs_b) >= 4:
            # Cap comparison matrix cleanly if a single language is gigantic
            sub_a = idxs_a[:900]
            sub_b = idxs_b[:600]
            mat_a = feat_space[sub_a]
            mat_b = feat_space[sub_b]
            sim_mat = mat_a @ mat_b.T
            top_k = min(60, sim_mat.size)
            flat_top = np.argpartition(-sim_mat.ravel(), top_k - 1)[:top_k]
            flat_top = flat_top[np.argsort(-sim_mat.ravel()[flat_top])]

            pairs: list[dict[str, Any]] = []
            used_pair_tracks: set[int] = set()
            used_pair_tokens: set[str] = set()
            for flat_idx in flat_top:
                pa, pb = divmod(int(flat_idx), len(sub_b))
                ia, ib = sub_a[pa], sub_b[pb]
                if ia in used_pair_tracks or ib in used_pair_tracks:
                    continue
                if eng.is_same_artist(ia, ib):
                    continue
                tok_a = eng.artist_tokens[ia] or {_primary_artist(eng.tracks[ia]["artist"])}
                tok_b = eng.artist_tokens[ib] or {_primary_artist(eng.tracks[ib]["artist"])}
                if (tok_a & used_pair_tokens) or (tok_b & used_pair_tokens):
                    continue
                used_pair_tracks.add(ia)
                used_pair_tracks.add(ib)
                used_pair_tokens |= tok_a | tok_b
                pairs.append(
                    {
                        "track_a": _track_with_user(eng, ia, notes_map),
                        "track_b": _track_with_user(eng, ib, notes_map),
                        "cue": _pair_short_cue(eng, ia, ib),
                    }
                )
                if len(pairs) >= 3:
                    break

            if pairs:
                pin_ids = [tid for p in pairs for tid in (p["track_a"]["id"], p["track_b"]["id"])]
                insights.append(
                    {
                        "kind": "lang_overlap",
                        "eyebrow": msg("api.home.138"),
                        "title": msg("api.home.139", lang_a, lang_b),
                        "summary": (
                            msg("api.home.140", len(idxs_a), lang_a, len(idxs_b), lang_b)
                        ),
                        "tracks": [],
                        "pairs": pairs,
                        "map": {
                            "mode": "dual",
                            "highlight_ids": [eng.tracks[i]["id"] for i in idxs_a],
                            "secondary_ids": [eng.tracks[i]["id"] for i in idxs_b],
                            "pin_ids": pin_ids,
                            "legend": [
                                {"label": f"{lang_a} ({len(idxs_a)})", "color": _LANGUAGE_PALETTE[0]},
                                {"label": f"{lang_b} ({len(idxs_b)})", "color": _LANGUAGE_PALETTE[1]},
                            ],
                        },
                        "action": {
                            "kind": "map",
                            "label": msg("api.home.141"),
                            "color_mode": "lang",
                            "filter_group": None,
                            "focus_id": None,
                            "query": None,
                        },
                    }
                )

    # 3. Collection Outliers (furthest from the scope's acoustic center)
    if len(pool) >= 10 and feat_space.shape[1] > 0:
        sub_f = feat_space[pool_arr]
        centroid = sub_f.mean(axis=0)
        cnorm = float(np.linalg.norm(centroid))
        if cnorm > 1e-8:
            centroid = centroid / cnorm
            sims = sub_f @ centroid
            out_order = np.argsort(sims)  # lowest cosine similarity = furthest outlier
            core_order = np.argsort(-sims)

            picked_out: list[int] = []
            seen_arts: set[str] = set()
            seen_titles: set[str] = set()
            for k in out_order:
                idx = int(pool_arr[int(k)])
                art = _primary_artist(eng.tracks[idx]["artist"])
                tit = eng.tracks[idx]["title"].strip().casefold()
                if tit in seen_titles or (art and art in seen_arts and len(pool) > 20):
                    continue
                picked_out.append(idx)
                seen_titles.add(tit)
                if art:
                    seen_arts.add(art)
                if len(picked_out) >= 4:
                    break

            if len(picked_out) >= 2:
                out_tracks = []
                for idx in picked_out:
                    tr = _track_with_user(eng, idx, notes_map)
                    tr["insight_note"] = eng.tracks[idx]["cluster_name"]
                    out_tracks.append(tr)
                halo_ids = [eng.tracks[int(pool_arr[int(k)])]["id"] for k in out_order[: min(14, len(pool))]]
                core_ids = [eng.tracks[int(pool_arr[int(k)])]["id"] for k in core_order[: min(24, len(pool))]]
                insights.append(
                    {
                        "kind": "outliers",
                        "eyebrow": msg("api.home.142"),
                        "title": msg("api.home.143"),
                        "summary": msg("api.home.144"),
                        "tracks": out_tracks,
                        "pairs": [],
                        "map": {
                            "mode": "outliers",
                            "highlight_ids": halo_ids,
                            "secondary_ids": core_ids,
                            "pin_ids": [t["id"] for t in out_tracks],
                            "legend": [
                                {"label": msg("api.home.145"), "color": "#d44c47"},
                                {"label": msg("api.home.146"), "color": "#355bc0"},
                            ],
                        },
                        "action": {
                            "kind": "map",
                            "label": msg("api.home.147"),
                            "color_mode": "cluster",
                            "filter_group": None,
                            "focus_id": out_tracks[0]["id"],
                            "query": None,
                        },
                    }
                )

    # 4. Cross-Family Sound Bridge (which instrument/timbre crosses the most styles)
    if eng.noul_mat.shape[1] > 0 and len(eng.clusters) >= 3:
        generic_sound_ids = _compute_generic_sound_ids(eng, pool_arr)
        best_bridge: tuple[float, dict[str, Any], list[int], int] | None = None
        for q in eng.noul_qs:
            if q["category"] != "instruments_timbres":
                continue
            qid = q["id"]
            if qid in generic_sound_ids or qid == lead_feature_tag_id:
                continue
            probs = eng.noul_mat[pool_arr, q["col"]]
            strong_local = np.where(probs >= 0.65)[0]
            cnt = int(strong_local.size)
            if cnt < 6 or cnt > max(12, int(len(pool) * 0.35)):
                continue
            strong_local = strong_local[np.argsort(-probs[strong_local])]
            matched_idxs = [int(pool_arr[int(k)]) for k in strong_local]
            n_fams = len({eng.tracks[i]["cluster_id"] for i in matched_idxs})
            if n_fams < 3:
                continue
            n_arts = len({_primary_artist(eng.tracks[i]["artist"]) for i in matched_idxs})
            # Prefer specific, surprising textures over very common staples when crossing similar family counts
            rarity_bonus = 6.0 if cnt <= max(16, int(len(pool) * 0.14)) else (2.5 if cnt <= int(len(pool) * 0.22) else 0.0)
            score = n_fams * 4.0 + min(n_arts, 60) * 0.16 + rarity_bonus + (2.0 if qid in _FEATURE_COPY else 0.0)
            if best_bridge is None or score > best_bridge[0]:
                best_bridge = (score, q, matched_idxs, n_fams)

        if best_bridge is not None:
            _, q, matched_idxs, n_fams = best_bridge
            # Pick 4 tracks from 4 distinct sound families
            picked_fams_tracks: list[int] = []
            used_fams: set[int] = set()
            used_arts: set[str] = set()
            for idx in matched_idxs:
                cid = eng.tracks[idx]["cluster_id"]
                art = _primary_artist(eng.tracks[idx]["artist"])
                if cid in used_fams or (art and art in used_arts):
                    continue
                picked_fams_tracks.append(idx)
                used_fams.add(cid)
                if art:
                    used_arts.add(art)
                if len(picked_fams_tracks) >= 4:
                    break
            if len(picked_fams_tracks) >= 2:
                bridge_tracks = []
                for idx in picked_fams_tracks:
                    tr = _track_with_user(eng, idx, notes_map)
                    tr["insight_note"] = eng.tracks[idx]["cluster_name"]
                    bridge_tracks.append(tr)
                label = q["name"]
                insights.append(
                    {
                        "kind": "sound_bridge",
                        "eyebrow": msg("api.home.148"),
                        "title": msg("api.home.149", n_fams, label),
                        "summary": msg("api.home.150", len(matched_idxs), label),
                        "tracks": bridge_tracks,
                        "pairs": [],
                        "map": {
                            "mode": "highlight",
                            "highlight_ids": [eng.tracks[i]["id"] for i in matched_idxs],
                            "secondary_ids": [],
                            "pin_ids": [t["id"] for t in bridge_tracks],
                            "legend": [
                                {"label": msg("api.home.151", label, len(matched_idxs)), "color": "#355bc0"},
                            ],
                        },
                        "action": {
                            "kind": "query",
                            "label": msg("api.home.152", len(matched_idxs)),
                            "color_mode": None,
                            "filter_group": None,
                            "focus_id": None,
                            "query": {
                                "playlist_id": playlist_id,
                                "conditions": [
                                    {"type": "tag", "id": q["id"], "label": label, "mode": "strong"}
                                ],
                            },
                        },
                    }
                )

    # Daily rotation so the default visible insight varies calmly day to day
    if len(insights) > 1:
        rot = seed_int(day_seed, salt=f"insight_rot:{playlist_id}") % len(insights)
        insights = insights[rot:] + insights[:rot]
    return insights


def build_home_payload(
    eng: MusicEngine,
    *,
    notes_map: dict[int, dict[str, Any]],
    playlists: list[dict[str, Any]],
    playlist_id: int | None = None,
    seed: str | None = None,
    shelf_count: int = 10,
    features_path: Path | None = None,
) -> dict[str, Any]:
    """Assemble the complete three-layer Discovery homepage payload."""
    day_seed = date.today().isoformat()
    effective_seed = (seed or "").strip() or day_seed
    shelf_count = max(4, min(20, int(shelf_count)))

    scoped_pl = None
    if playlist_id is not None:
        scoped_pl = next((pl for pl in playlists if int(pl["id"]) == int(playlist_id)), None)

    if eng.n == 0:
        return {
            "empty": True,
            "scope": {"kind": "library", "id": None, "label": msg("spotlight.001"), "count": 0},
            "seed": effective_seed,
            "features": [],
            "shelf": [],
            "insights": [],
        }

    if scoped_pl is not None:
        pl_set = {int(tid) for tid in (scoped_pl.get("track_ids") or [])}
        pool = [i for i, t in enumerate(eng.tracks) if t["id"] in pl_set]
        allowed_ids: set[int] | None = {eng.tracks[i]["id"] for i in pool}
        scope_meta = {
            "kind": "playlist",
            "id": int(scoped_pl["id"]),
            "label": scoped_pl["name"],
            "count": len(pool),
        }
    else:
        pool = list(range(eng.n))
        allowed_ids = None
        scope_meta = {"kind": "library", "id": None, "label": msg("spotlight.001"), "count": len(pool)}

    if not pool:
        return {
            "empty": True,
            "scope": scope_meta,
            "seed": effective_seed,
            "features": [],
            "shelf": [],
            "insights": [],
        }

    # Layer 1: Curated Skill JSON first, supplemented by catalog-mined features
    curated = _load_curated_features(
        eng,
        features_path=features_path,
        playlist_id=playlist_id,
        allowed_ids=allowed_ids,
        notes_map=notes_map,
    )
    if len(curated) > 1:
        rot = seed_int(effective_seed, salt=f"curated_rot:{playlist_id}") % len(curated)
        curated = curated[rot:] + curated[:rot]

    used_tags = {f["tag_id"] for f in curated if f.get("tag_id")}
    need_more = max(0, 6 - len(curated))
    catalog = (
        _build_catalog_features(
            eng,
            [i for i in pool if eng.has_tags[i]],
            playlist_id=playlist_id,
            notes_map=notes_map,
            day_seed=effective_seed,
            exclude_tag_ids=used_tags,
            limit=need_more,
        )
        if need_more > 0
        else []
    )
    features = (curated + catalog)[:6]

    # Layer 2: Casual Shelf (avoid duplicating the lead feature covers when possible)
    avoid_ids = set(features[0]["track_ids"]) if features else set()
    shelf = _build_casual_shelf(
        eng,
        pool,
        notes_map=notes_map,
        seed=effective_seed,
        count=shelf_count,
        avoid_ids=avoid_ids,
    )

    # Layer 3: Collection Macro Insights
    lead_tag = features[0].get("tag_id", "") if features else ""
    insights = _build_collection_insights(
        eng,
        [i for i in pool if eng.has_tags[i]],
        playlist_id=playlist_id,
        notes_map=notes_map,
        day_seed=day_seed,
        lead_feature_tag_id=lead_tag,
    )

    return {
        "empty": False,
        "scope": scope_meta,
        "seed": effective_seed,
        "features": features,
        "shelf": shelf,
        "insights": insights,
    }
