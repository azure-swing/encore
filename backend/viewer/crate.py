"""Editorial vinyl-crate curation engine for Encore.

Reads strictly from the in-memory ``MusicEngine`` (which opens ``music_tags.db``
read-only) and optional ``UserStore`` notes, producing tactile record-crate
selections with concise liner notes, bipolar mood profiles, and companion picks.
"""

from __future__ import annotations

from viewer.i18n import msg

import math
import random
from typing import Any

import numpy as np

from viewer.engine import MusicEngine, seed_int
from viewer.user_store import annotated_ids

def _native_axis_defs():
    return (
        ("axis_valence", msg("library.001"), msg("library.002"), "#5d87c9", "#d9a85c"),
        ("axis_tension", msg("library.003"), msg("library.004"), "#5e9fa8", "#cf7d6e"),
        ("axis_warmth", msg("library.005"), msg("library.006"), "#6c8ec4", "#c9858d"),
        ("axis_scale", msg("library.007"), msg("library.008"), "#7c8496", "#9f82bf"),
        ("axis_tone", msg("library.009"), msg("library.010"), "#7587a6", "#d49c5a"),
    )


def _track_mood_axes(eng: MusicEngine, idx: int) -> list[dict[str, Any]]:
    if not eng.has_tags[idx]:
        return []
    has_native = any(
        qid in eng.score_id_to_col and eng.score_present[idx, eng.score_id_to_col[qid]]
        for qid, *_ in _native_axis_defs()
    )
    if has_native:
        axes: list[dict[str, Any]] = []
        for qid, left_lbl, right_lbl, lc, rc in _native_axis_defs():
            col = eng.score_id_to_col.get(qid)
            if col is None or not eng.score_present[idx, col]:
                continue
            val = float(eng.score_mat[idx, col])
            axes.append(
                {
                    "id": qid,
                    "left": left_lbl,
                    "right": right_lbl,
                    "value": round(val, 2),
                    "pos": round(max(0.04, min(0.96, val / 5.0)), 3),
                    "left_color": lc,
                    "right_color": rc,
                }
            )
        return axes

    # Legacy v1.5 fallback via full_profile helper logic
    prof = eng.full_profile(eng.tracks[idx]["id"])
    return list(prof["mood_axes"]) if prof else []


def _track_rare_tags(eng: MusicEngine, idx: int, limit: int = 4) -> list[dict[str, Any]]:
    p_vals = eng.noul_mat[idx] if eng.noul_mat.shape[1] > 0 else np.zeros(0, dtype=np.float32)
    scored: list[tuple[float, float, dict[str, Any]]] = []
    for q in eng.noul_qs:
        if q["is_generic"] or q.get("category") == "mood_tag" or eng.is_common_tag(q):
            continue
        p = float(p_vals[q["col"]])
        if p < 0.54:
            continue
        cat_boost = 1.25 if q["category"] in ("instruments_timbres", "vocals", "production_structure") else 1.0
        w = p * (0.45 + 0.55 * min(2.6, q["idf"] / 2.0)) * q["explain_penalty"] * cat_boost
        scored.append((w, p, q))
    scored.sort(key=lambda x: -x[0])
    out: list[dict[str, Any]] = []
    seen: set[str] = set()
    for _, p, q in scored:
        if q["name"] in seen:
            continue
        seen.add(q["name"])
        out.append(
            {
                "id": q["id"],
                "name": q["name"],
                "category": q["category_zh"],
                "prob": round(p, 2),
                "df": int(q["df"]),
                "idf": round(float(q["idf"]), 2),
            }
        )
        if len(out) >= limit:
            break
    return out


def _compose_liner_note(eng: MusicEngine, idx: int, axes: list[dict[str, Any]], rare_tags: list[dict[str, Any]]) -> str:
    """Compose a concise, restrained editorial liner sentence from MIR dimensions."""
    t = eng.tracks[idx]
    if not t["has_tags"]:
        return ""
    phrases: list[str] = []

    # Strongest bipolar mood lean
    best_axis = None
    best_dev = 0.0
    for a in axes:
        val = float(a.get("value", a.get("pos", 0.5) * 5.0))
        dev = abs(val - 2.5)
        if dev > best_dev:
            best_dev = dev
            best_axis = (a["right"] if val >= 2.5 else a["left"], dev)
    if best_axis and best_axis[1] >= 0.45:
        mood_word = best_axis[0]
        second = None
        for a in axes:
            val = float(a.get("value", a.get("pos", 0.5) * 5.0))
            lbl = a["right"] if val >= 2.5 else a["left"]
            if lbl != mood_word and abs(val - 2.5) >= 0.55:
                second = lbl
                break
        phrases.append(msg("api.crate.001", mood_word, second) if second else msg("api.crate.002", mood_word))
    elif eng.top_moods[idx]:
        phrases.append(msg("api.crate.003", eng.top_moods[idx][0]['name']))

    if rare_tags:
        names = "」「".join(x["name"] for x in rare_tags[:2])
        phrases.append(msg("api.crate.004", names))

    scenes = eng.top_scenes[idx]
    if scenes and float(scenes[0]["score"]) >= 3.2:
        phrases.append(msg("api.crate.005", scenes[0]['name']))
    elif t.get("era_zh"):
        phrases.append(msg("api.crate.006", t['era_zh']))

    if not phrases:
        return msg("api.crate.007", t['cluster_name'])
    return "，".join(phrases[:3]) + "。"


def _serialize_record(
    eng: MusicEngine,
    idx: int,
    *,
    notes_map: dict[int, dict[str, Any]],
    curation: dict[str, Any] | None = None,
) -> dict[str, Any]:
    brief = eng.brief_track(idx)
    t = eng.tracks[idx]
    axes = _track_mood_axes(eng, idx)
    rare = _track_rare_tags(eng, idx, limit=4)
    rec_ctx = eng.choice_label("recording_context", eng.choices[idx].get("recording_context", "")) if idx < len(eng.choices) else ""
    note_entry = notes_map.get(int(t["id"])) or {
        "favorite": False,
        "important": False,
        "note": "",
        "updated_at": None,
    }
    liner = (curation or {}).get("note") or _compose_liner_note(eng, idx, axes, rare)
    return {
        **brief,
        "recording_zh": rec_ctx,
        "outlier_score": t.get("outlier_score", 0.0),
        "mood_axes": axes,
        "rare_tags": rare,
        "liner_note": liner,
        "curation": curation,
        "user": dict(note_entry),
    }


def _compute_scope_summary(
    eng: MusicEngine,
    indices: list[int],
    *,
    shelf_title: str,
    shelf_subtitle: str,
) -> dict[str, Any]:
    if not indices or eng.n == 0:
        return {
            "title": shelf_title,
            "subtitle": shelf_subtitle,
            "count": 0,
            "total_duration_sec": 0.0,
            "avg_bpm": None,
            "family_count": 0,
            "dispersion_label": "",
            "persona_title": "",
            "persona_line": "",
            "avg_axes": [],
            "rare_signatures": [],
        }

    idx_arr = np.asarray(indices, dtype=np.int64)
    total_dur = float(sum(eng.tracks[i]["duration_sec"] for i in indices))
    bpms = [eng.tracks[i]["bpm"] for i in indices if eng.tracks[i]["bpm"] and 45 <= eng.tracks[i]["bpm"] <= 230]
    avg_bpm = round(float(np.median(bpms)), 0) if bpms else None

    # Match the actual layout of each tagged track. A measured zero is a value.
    def scores(col: int) -> np.ndarray:
        return eng.score_mat[idx_arr[eng.score_present[idx_arr, col]], col]

    # Average 5 mood axes + global reference
    avg_axes: list[dict[str, Any]] = []
    axis_leans: list[tuple[float, str, str]] = []
    for qid, left_lbl, right_lbl, lc, rc in _native_axis_defs():
        col = eng.score_id_to_col.get(qid)
        if col is None:
            continue
        sub_vals = scores(col)
        if not sub_vals.size:
            continue
        val = float(sub_vals.mean())
        gval = float(eng.score_mat[eng.score_present[:, col], col].mean())
        avg_axes.append(
            {
                "id": qid,
                "left": left_lbl,
                "right": right_lbl,
                "value": round(val, 2),
                "global_value": round(gval, 2),
                "pos": round(max(0.04, min(0.96, val / 5.0)), 3),
                "left_color": lc,
                "right_color": rc,
            }
        )
        axis_leans.append((abs(val - 2.5), right_lbl if val >= 2.5 else left_lbl, qid))

    axis_leans.sort(key=lambda x: -x[0])

    # Acoustic texture lean (electronic vs acoustic / vintage)
    def mean_score(qid: str) -> float | None:
        col = eng.score_id_to_col.get(qid)
        if col is None:
            return None
        values = scores(col)
        return float(values.mean()) if values.size else None

    elec_mean = mean_score("electronic_ratio")
    vint_mean = mean_score("vintage_texture")
    if vint_mean is not None and vint_mean >= 2.65:
        texture_word = msg("api.crate.008")
    elif elec_mean is None:
        texture_word = ""
    elif elec_mean >= 3.25:
        texture_word = msg("api.crate.009")
    elif elec_mean <= 1.85:
        texture_word = msg("api.crate.010")
    else:
        texture_word = msg("api.crate.011")

    mood = ""
    if len(axis_leans) >= 2 and axis_leans[0][0] >= 0.25:
        mood = axis_leans[0][1] + axis_leans[1][1]
    elif axis_leans and axis_leans[0][0] >= 0.15:
        mood = msg("api.crate.012", axis_leans[0][1])
    elif axis_leans:
        mood = msg("api.crate.013")
    persona_title = " · ".join(x for x in (mood, texture_word) if x)

    # Family spread / dispersion
    fam_counts: dict[int, int] = {}
    for i in indices:
        if not (eng.has_tags[i] or eng.has_emb_mask[i]):
            continue
        cid = eng.tracks[i]["cluster_id"]
        fam_counts[cid] = fam_counts.get(cid, 0) + 1
    fam_n = len(fam_counts)
    dispersion_label = ""
    if fam_n >= 2:
        analyzed = sum(fam_counts.values())
        probs = np.array(list(fam_counts.values()), dtype=np.float64) / analyzed
        entropy = float(-np.sum(probs * np.log(probs + 1e-12)))
        norm_ent = entropy / max(math.log(min(len(eng.clusters) or 2, analyzed)), 1e-6)
        if norm_ent >= 0.78:
            dispersion_label = msg("api.crate.014")
        elif norm_ent >= 0.50:
            dispersion_label = msg("api.crate.015")
        else:
            dispersion_label = msg("api.crate.016")

    # Rare signatures in this scope
    rare_sigs: list[dict[str, Any]] = []
    if eng.noul_mat.shape[1] > 0:
        sub_noul = eng.noul_mat[idx_arr].sum(axis=0) / np.maximum(1, eng.noul_present[idx_arr].sum(axis=0))
        glob_noul = eng.noul_mat.sum(axis=0) / np.maximum(1, eng.noul_present.sum(axis=0))
        scored_sigs: list[tuple[float, dict[str, Any]]] = []
        for q in eng.noul_qs:
            if q["is_generic"] or q.get("category") == "mood_tag" or eng.is_common_tag(q):
                continue
            sm = float(sub_noul[q["col"]])
            if sm < 0.16:
                continue
            gm = float(glob_noul[q["col"]])
            lift = (sm + 0.04) / (gm + 0.04) if len(indices) < eng.n else 1.0
            cat_w = 1.25 if q["category"] in ("instruments_timbres", "vocals", "production_structure") else 0.95
            s = sm * (0.65 + 0.35 * lift) * min(2.4, q["idf"] / 1.8) * q["explain_penalty"] * cat_w
            scored_sigs.append((s, {"id": q["id"], "name": q["name"], "category": q["category_zh"]}))
        scored_sigs.sort(key=lambda x: -x[0])
        rare_sigs = [x[1] for x in scored_sigs[:5]]

    # Concise persona sentence
    bits: list[str] = []
    if avg_bpm:
        bits.append(msg("api.crate.017", int(avg_bpm)))
    if rare_sigs:
        bits.append(msg("api.crate.018") + "」「".join(x["name"] for x in rare_sigs[:2]) + "」")
    if fam_n > 1:
        bits.append(msg("api.crate.019", fam_n, dispersion_label))
    persona_line = "，".join(bits) + "。" if bits else ""

    # Compact 2D star points for miniature archive-card constellation stamp
    mini_points = [
        {
            "x": round(float(eng.tracks[i]["x"]), 3),
            "y": round(float(eng.tracks[i]["y"]), 3),
            "c": eng.tracks[i]["cluster_color"],
        }
        for i in indices[:260]
    ]

    return {
        "title": shelf_title,
        "subtitle": shelf_subtitle,
        "count": len(indices),
        "total_duration_sec": round(total_dur, 1),
        "avg_bpm": int(avg_bpm) if avg_bpm is not None else None,
        "family_count": fam_n,
        "dispersion_label": dispersion_label,
        "persona_title": persona_title,
        "persona_line": persona_line,
        "avg_axes": avg_axes,
        "rare_signatures": rare_sigs,
        "mini_points": mini_points,
    }


def _pick_curated_records(
    eng: MusicEngine,
    pool: list[int],
    feat_space: np.ndarray,
    *,
    notes_map: dict[int, dict[str, Any]],
    seed: str | None = None,
) -> list[dict[str, Any]]:
    """Curate up to 12 exhibition-grade LP sleeves representing the scope's sonic range."""
    if not pool:
        return []

    rng = random.Random(seed_int(seed, salt="curated"))
    used: set[int] = set()
    used_artists: dict[str, int] = {}
    items: list[dict[str, Any]] = []
    pool_arr = np.asarray(pool, dtype=np.int64)

    def _can_pick(idx: int, allow_same_artist: bool = False) -> bool:
        if idx in used:
            return False
        if allow_same_artist:
            return True
        ak = eng.tracks[idx]["artist"].lower()
        return used_artists.get(ak, 0) < 2

    def _add(idx: int, role: str, kicker: str, note: str, extra: dict[str, Any] | None = None) -> None:
        used.add(idx)
        ak = eng.tracks[idx]["artist"].lower()
        used_artists[ak] = used_artists.get(ak, 0) + 1
        curation = {
            "role": role,
            "kicker": kicker,
            "note": note,
            **(extra or {}),
        }
        items.append(_serialize_record(eng, idx, notes_map=notes_map, curation=curation))

    # 1. Soul Anchor (closest to scope feature centroid) & Deepest Outlier (furthest)
    if feat_space.shape[1] > 0:
        sub_f = feat_space[pool_arr]
        centroid = sub_f.mean(axis=0)
        cnorm = float(np.linalg.norm(centroid))
        if cnorm > 1e-8:
            centroid = centroid / cnorm
            sims = sub_f @ centroid
            # Slight deterministic jitter among top-3 when seed changes so "换一箱" feels fresh
            anchor_order = np.argsort(-sims)
            top_k = [int(pool_arr[int(k)]) for k in anchor_order[: min(3, len(pool))]]
            anchor_idx = top_k[0] if not seed else rng.choice(top_k[: min(2, len(top_k))])
            _add(
                anchor_idx,
                "anchor",
                msg("showcase-poster.008"),
                msg("api.crate.020"),
            )

            if len(pool) >= 2:
                out_order = np.argsort(sims)
                out_cands = [int(pool_arr[int(k)]) for k in out_order if int(pool_arr[int(k)]) not in used]
                if out_cands:
                    out_idx = out_cands[0] if not seed else rng.choice(out_cands[: min(3, len(out_cands))])
                    _add(
                        out_idx,
                        "outlier",
                        msg("showcase-poster.011"),
                        msg("api.crate.021"),
                    )
    else:
        _add(pool[0], "anchor", msg("api.crate.022"), msg("api.crate.023"))

    # 2. Bipolar & acoustic extremes (pick top candidates with gentle seed variety)
    extreme_specs = [
        ("axis_valence", "low", "darkest", msg("api.crate.024"), msg("api.crate.025")),
        ("axis_valence", "high", "brightest", msg("api.crate.026"), msg("api.crate.027")),
        ("axis_scale", "low", "intimate", msg("api.crate.028"), msg("api.crate.029")),
        ("axis_scale", "high", "epic", msg("api.crate.030"), msg("api.crate.031")),
        ("vintage_texture", "high", "vintage", msg("api.crate.032"), msg("api.crate.033")),
    ]
    for qid, direction, role, kicker, desc in extreme_specs:
        if len(items) >= 9:
            break
        col = eng.score_id_to_col.get(qid)
        if col is None:
            continue
        valid = eng.score_present[pool_arr, col]
        if not valid.any():
            continue
        vals = eng.score_mat[pool_arr, col]
        order = np.argsort(np.where(valid, vals if direction == "low" else -vals, np.inf))
        cands: list[int] = []
        for k_np in order:
            k = int(k_np)
            if not valid[k]:
                break
            idx = int(pool_arr[k])
            if _can_pick(idx):
                cands.append(idx)
                if len(cands) >= 10:
                    break
        if not cands:
            continue
        chosen = cands[0] if not seed else rng.choice(cands[: min(3, len(cands))])
        score_val = float(eng.score_mat[chosen, col])
        _add(chosen, role, kicker, desc, {"metric": f"{score_val:.1f} / 5"})

    # 3. Rare IDF acoustic gem (vectorized across pool x eligible rare tags)
    if eng.noul_mat.shape[1] > 0 and len(items) < 10:
        elig_mask = np.fromiter((_can_pick(i) for i in pool), dtype=bool, count=len(pool))
        elig_arr = pool_arr[elig_mask]
        max_df = max(3, int(eng.n * 0.16))
        elig_qs = [
            q for q in eng.noul_qs
            if not (q["is_generic"] or q.get("category") == "mood_tag" or eng.is_common_tag(q))
            and 0 < int(q["df"]) <= max_df
        ]
        if elig_arr.size > 0 and elig_qs:
            elig_cols = np.asarray([q["col"] for q in elig_qs], dtype=np.intp)
            idf_vec = eng.noul_idf[elig_cols].astype(np.float32)
            cat_boost = np.asarray(
                [
                    1.25 if q["category"] in ("instruments_timbres", "vocals", "production_structure") else 1.0
                    for q in elig_qs
                ],
                dtype=np.float32,
            )
            penalty = np.asarray([float(q["explain_penalty"]) for q in elig_qs], dtype=np.float32)
            tag_weight = (0.45 + 0.55 * np.minimum(2.6, idf_vec / 2.0)) * penalty * cat_boost

            sub_p = eng.noul_mat[elig_arr][:, elig_cols]
            sub_present = eng.noul_present[elig_arr][:, elig_cols]
            valid_mask = sub_present & (sub_p >= np.float32(0.54))
            has_any = valid_mask.any(axis=1)
            if has_any.any():
                hit_rows = np.flatnonzero(has_any)
                hit_p = np.where(valid_mask[hit_rows], sub_p[hit_rows], np.float32(0.0))
                best_col_local = np.argmax(hit_p * tag_weight, axis=1)
                best_p = hit_p[np.arange(hit_rows.size), best_col_local]
                gem_scores = best_p * idf_vec[best_col_local]
                if seed:
                    np_rng = np.random.default_rng(rng.getrandbits(64))
                    gem_scores = gem_scores * np_rng.uniform(0.9, 1.1, size=hit_rows.size).astype(np.float32)
                winner = int(np.argmax(gem_scores))
                gem_idx = int(elig_arr[hit_rows[winner]])
                q = elig_qs[int(best_col_local[winner])]
                _add(
                    gem_idx,
                    "rare_gem",
                    msg("api.crate.034"),
                    msg("api.crate.035", int(q["df"]), q["name"]),
                    {"metric": q["name"]},
                )

    # 4. Cross-boundary contrast highlight (same mood/vector, different genre)
    if len(pool) >= 4 and len(items) < 11:
        pool_set = {eng.tracks[i]["id"] for i in pool}
        sample_starts = [i for i in pool if _can_pick(i)]
        rng.shuffle(sample_starts)
        best_pair: tuple[float, int, int, dict[str, Any]] | None = None
        for src_idx in sample_starts[: min(12, len(sample_starts))]:
            nb_res = eng.get_neighbors(
                eng.tracks[src_idx]["id"],
                lens="contrast",
                exclude_same_artist=True,
                limit=3,
                allowed_ids=pool_set if len(pool) < eng.n else None,
            )
            if not nb_res or not nb_res["neighbors"]:
                continue
            nb = nb_res["neighbors"][0]
            dst_idx = eng.id_to_idx.get(nb["track"]["id"])
            if dst_idx is None or not _can_pick(dst_idx):
                continue
            sc = float(nb["score"])
            if best_pair is None or sc > best_pair[0]:
                best_pair = (sc, src_idx, dst_idx, nb["explain"])
        if best_pair is not None:
            _, a_idx, b_idx, exp = best_pair
            tb = eng.tracks[b_idx]
            label = msg("api.crate.036") if exp.get("contrast_type") == "same_mood_diff_genre" else msg("api.crate.037")
            _add(
                a_idx,
                "contrast",
                label,
                msg("api.crate.038", tb['title'], exp.get('summary') or msg("api.crate.060")),
                {"pair_track": eng.brief_track(b_idx), "pair_reason": exp.get("short_reason", label)},
            )

    # 5. Slowest / Fastest BPM heartbeat bookmark
    bpm_cands = [
        (eng.tracks[i]["bpm"], i)
        for i in pool
        if _can_pick(i) and eng.tracks[i]["bpm"] and 50 <= eng.tracks[i]["bpm"] <= 220
    ]
    if len(bpm_cands) >= 2 and len(items) < 11:
        bpm_cands.sort()
        fast_bpm, fast_idx = bpm_cands[-1]
        _add(
            fast_idx,
            "tempo_peak",
            msg("api.crate.039"),
            msg("api.crate.040", format(fast_bpm, '.0f')),
            {"metric": f"{fast_bpm:.0f} BPM"},
        )

    # 6. Fill up to 12 with flagship representatives of unrepresented sound families
    if len(items) < 12:
        covered_fams = {eng.tracks[i]["cluster_id"] for i in used}
        fam_order = sorted(eng.clusters, key=lambda c: -c["count"])
        pool_id_set = {eng.tracks[i]["id"] for i in pool}
        for c in fam_order:
            if len(items) >= 12:
                break
            if c["id"] in covered_fams:
                continue
            rep_idx = None
            for rid in c.get("rep_ids") or []:
                if rid in pool_id_set:
                    cand = eng.id_to_idx.get(rid)
                    if cand is not None and _can_pick(cand, allow_same_artist=True):
                        rep_idx = cand
                        break
            if rep_idx is None:
                fam_members = [i for i in pool if eng.tracks[i]["cluster_id"] == c["id"] and _can_pick(i, allow_same_artist=True)]
                if fam_members:
                    rep_idx = fam_members[0]
            if rep_idx is not None:
                covered_fams.add(c["id"])
                _add(
                    rep_idx,
                    "family_flagship",
                    msg("api.crate.041"),
                    msg("api.crate.042", c['name'], c['count']),
                )

    # Attach sequential catalog numbers (NO. 01 / 12)
    total = len(items)
    for pos, rec in enumerate(items, start=1):
        if rec.get("curation") is not None:
            rec["curation"]["index"] = pos
            rec["curation"]["total"] = total
            rec["curation"]["catalog_no"] = f"NO. {pos:02d} / {total:02d}"
    return items


def _interleaved_shuffle(eng: MusicEngine, pool: list[int], seed: str) -> list[int]:
    """Deterministically shuffle the full pool while interleaving sound families."""
    if len(pool) <= 1:
        return list(pool)
    rng = random.Random(seed_int(seed, salt="interleave"))
    by_fam: dict[int, list[int]] = {}
    for i in pool:
        by_fam.setdefault(eng.tracks[i]["cluster_id"], []).append(i)
    for lst in by_fam.values():
        rng.shuffle(lst)
    fam_keys = list(by_fam.keys())
    rng.shuffle(fam_keys)
    ordered: list[int] = []
    while fam_keys:
        next_keys = []
        for fk in fam_keys:
            if by_fam[fk]:
                ordered.append(by_fam[fk].pop())
            if by_fam[fk]:
                next_keys.append(fk)
        if len(next_keys) > 1:
            rng.shuffle(next_keys)
        fam_keys = next_keys
    return ordered


def build_crate_payload(
    eng: MusicEngine,
    *,
    notes_map: dict[int, dict[str, Any]],
    playlists: list[dict[str, Any]],
    shelf: str = "all",
    shelf_id: str = "",
    playlist_id: int | None = None,
    seed: str | None = None,
    offset: int = 0,
    limit: int = 32,
) -> dict[str, Any]:
    """Build paginated record-crate payload for endless full-library vinyl digging."""
    offset = max(0, int(offset))
    limit = max(1, min(120, int(limit)))
    effective_seed = (seed or "").strip() or str(random.randrange(100_000, 9_999_999))

    # Shelf catalog (dividers shown along the top rail)
    fav_ids = annotated_ids(notes_map, eng.id_to_idx)
    top_clusters = sorted((c for c in eng.clusters if c["sound_count"]), key=lambda c: -c["sound_count"])[:12]
    shelves: list[dict[str, Any]] = [
        {"kind": "all", "id": "all", "label": msg("api.crate.043"), "count": eng.n, "color": "#d9a85c"},
        {"kind": "favorites", "id": "favorites", "label": msg("api.crate.044"), "count": len(fav_ids), "color": "#cf7d6e"},
    ]
    for c in top_clusters:
        shelves.append(
            {
                "kind": "cluster",
                "id": str(c["id"]),
                "label": c["name"],
                "count": c["sound_count"],
                "color": c["color"],
            }
        )
    for pl in playlists[:10]:
        if pl.get("matched_count", 0) > 0:
            shelves.append(
                {
                    "kind": "playlist",
                    "id": str(pl["id"]),
                    "label": pl["name"],
                    "count": int(pl["matched_count"]),
                    "color": "#d9a85c",
                }
            )

    if eng.n == 0:
        return {
            "shelf": shelf,
            "shelf_id": shelf_id,
            "seed": effective_seed,
            "offset": 0,
            "total_in_shelf": 0,
            "has_more": False,
            "next_offset": 0,
            "shelves": shelves,
            "summary": _compute_scope_summary(
                eng,
                [],
                shelf_title=msg("api.crate.045"),
                shelf_subtitle=msg("api.crate.046"),
            ),
            "records": [],
        }

    pl_lookup = {int(pl["id"]): pl for pl in playlists}

    scoped_pl = pl_lookup.get(int(playlist_id)) if playlist_id is not None else None
    base_pool = list(range(eng.n))
    if scoped_pl is not None:
        pl_set = {int(tid) for tid in (scoped_pl.get("track_ids") or [])}
        base_pool = [i for i, t in enumerate(eng.tracks) if t["id"] in pl_set]

    records: list[dict[str, Any]] = []
    summary_indices: list[int] = []
    total_in_shelf = 0
    title = msg("api.crate.043")
    subtitle = ""

    if shelf == "curated":
        shelf_id = "curated"
        summary_indices = base_pool
        curated = (
            _pick_curated_records(
                eng,
                base_pool,
                eng._projection_feature_matrix(),
                notes_map=notes_map,
                seed=seed,
            )
            if base_pool
            else []
        )
        total_in_shelf = len(curated)
        records = curated[offset : offset + limit]
        title = msg("api.crate.047", scoped_pl['name']) if scoped_pl else msg("crate-card.002")
        subtitle = msg("api.crate.048", total_in_shelf, len(base_pool))

    elif shelf == "cluster" and shelf_id.isdigit():
        cid = int(shelf_id)
        cluster_meta = next((c for c in eng.clusters if c["id"] == cid), None)
        members = [
            i for i, t in enumerate(eng.tracks)
            if t["cluster_id"] == cid and (t["has_tags"] or t["has_embedding"])
        ]
        if seed and len(members) > 1:
            rng = random.Random(seed_int(effective_seed, salt=f"cluster:{cid}"))
            rng.shuffle(members)
        elif len(members) > 1:
            feat_space = eng._projection_feature_matrix()
            if feat_space.shape[1] > 0:
                sub = feat_space[members]
                cvec = sub.mean(axis=0)
                cn = float(np.linalg.norm(cvec))
                if cn > 1e-8:
                    order = np.argsort(-(sub @ (cvec / cn)))
                    members = [members[int(k)] for k in order]
        summary_indices = members
        total_in_shelf = len(members)
        page = members[offset : offset + limit]
        records = [_serialize_record(eng, i, notes_map=notes_map) for i in page]
        title = cluster_meta["name"] if cluster_meta else msg("api.home.133", cid)
        subtitle = msg("api.crate.049", total_in_shelf)

    elif shelf == "playlist" and shelf_id.isdigit():
        pl = pl_lookup.get(int(shelf_id))
        members = []
        if pl:
            for tid in pl.get("track_ids") or []:
                idx = eng.id_to_idx.get(int(tid))
                if idx is not None:
                    members.append(idx)
        if seed and len(members) > 1:
            rng = random.Random(seed_int(effective_seed, salt=f"playlist:{shelf_id}"))
            rng.shuffle(members)
        summary_indices = members
        total_in_shelf = len(members)
        page = members[offset : offset + limit]
        records = [_serialize_record(eng, i, notes_map=notes_map) for i in page]
        title = pl["name"] if pl else msg("manage.047")
        subtitle = msg("api.crate.050", total_in_shelf)

    elif shelf == "favorites":
        shelf_id = "favorites"
        members = [eng.id_to_idx[tid] for tid in fav_ids if tid in eng.id_to_idx]
        members.sort(key=lambda i: (notes_map.get(eng.tracks[i]["id"], {}).get("updated_at") or ""), reverse=True)
        if seed and len(members) > 1:
            rng = random.Random(seed_int(effective_seed, salt="favorites"))
            rng.shuffle(members)
        summary_indices = members
        total_in_shelf = len(members)
        page = members[offset : offset + limit]
        records = [_serialize_record(eng, i, notes_map=notes_map) for i in page]
        title = msg("api.crate.044")
        subtitle = msg("api.crate.051", total_in_shelf)

    else:
        # Default ('all' or 'shuffle'): full library interleaved shuffle, endlessly paginated
        shelf = "all"
        shelf_id = "all"
        ordered = _interleaved_shuffle(eng, base_pool, effective_seed)
        summary_indices = base_pool
        total_in_shelf = len(ordered)
        page = ordered[offset : offset + limit]
        records = [_serialize_record(eng, i, notes_map=notes_map) for i in page]
        if scoped_pl:
            title = msg("api.crate.052", scoped_pl['name'])
            subtitle = msg("api.crate.053", total_in_shelf)
        else:
            title = msg("api.crate.043")
            subtitle = msg("api.crate.054", total_in_shelf) + (msg("api.crate.055") if total_in_shelf > 1 else "")

    next_offset = offset + len(records)
    has_more = next_offset < total_in_shelf

    # Only compute the heavy scope summary on the first page (offset == 0)
    summary = (
        _compute_scope_summary(
            eng,
            summary_indices,
            shelf_title=title,
            shelf_subtitle=subtitle,
        )
        if offset == 0
        else None
    )
    return {
        "shelf": shelf,
        "shelf_id": shelf_id,
        "seed": effective_seed,
        "offset": offset,
        "total_in_shelf": total_in_shelf,
        "has_more": has_more,
        "next_offset": next_offset,
        "shelves": shelves if offset == 0 else None,
        "summary": summary,
        "records": records,
    }


def build_related_sleeves(
    eng: MusicEngine,
    track_id: int,
    *,
    notes_map: dict[int, dict[str, Any]],
    allowed_ids: set[int] | None = None,
) -> list[dict[str, Any]]:
    """Return 3 distinct companion sleeves (Resonance / Timbre / Contrast) for crate digging."""
    if track_id not in eng.id_to_idx or eng.n <= 1:
        return []

    seen: set[int] = {track_id}
    picks: list[dict[str, Any]] = []
    specs = (
        ("hybrid", msg("api.crate.056")),
        ("timbre", msg("api.crate.057")),
        ("contrast", msg("api.crate.058")),
    )
    for lens, angle_label in specs:
        res = eng.get_neighbors(
            track_id,
            lens=lens,
            exclude_same_artist=True,
            limit=4,
            exclude_ids=seen,
            allowed_ids=allowed_ids,
        )
        if not res or not res["neighbors"]:
            res = eng.get_neighbors(
                track_id,
                lens=lens,
                exclude_same_artist=False,
                limit=4,
                exclude_ids=seen,
                allowed_ids=allowed_ids,
            )
        if not res or not res["neighbors"]:
            continue
        nb = res["neighbors"][0]
        tid = int(nb["track"]["id"])
        idx = eng.id_to_idx.get(tid)
        if idx is None:
            continue
        seen.add(tid)
        rec = _serialize_record(eng, idx, notes_map=notes_map)
        basis = nb["explain"].get("basis")
        rec["relation"] = {
            "lens": lens,
            "label": {"local": msg("manage.076"), "vector": msg("api.crate.059")}.get(basis, angle_label),
            "short_reason": nb["explain"].get("short_reason", ""),
            "summary": nb["explain"].get("summary", ""),
            "affinity": nb.get("affinity", 0),
        }
        picks.append(rec)
    return picks
