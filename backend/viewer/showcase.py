"""Library & Genre Annual-Style Showcase Engine (声音年鉴 / 曲风总结展).

Produces a Spotify-Wrapped-inspired macro summary of the user's entire local
library (or any imported playlist) powered exclusively by Encore's in-memory
MIR taxonomy, 3072-dim audio vectors, IDF rarity weights, contrast lens, and
shortest-path bridge engine. Strictly read-only against ``music_tags.db``.
"""

from __future__ import annotations

from viewer.i18n import msg

import math
import random
from typing import Any

import numpy as np

from viewer.crate import _native_axis_defs, _compose_liner_note, _track_mood_axes, _track_rare_tags
from viewer.engine import MusicEngine, seed_int

def _quad_defs():
    return (
        (msg("library.116"), "#cf835c", msg("palette.001")),
        (msg("library.115"), "#a47cc0", msg("palette.004")),
        (msg("library.117"), "#6c8ec4", msg("palette.003")),
        (msg("library.118"), "#75ab8a", msg("palette.002")),
        (msg("palette.005"), "#9b9890", msg("api.showcase.001")),
    )


def _track_card(eng: MusicEngine, idx: int, notes_map: dict[int, dict[str, Any]]) -> dict[str, Any]:
    brief = eng.brief_track(idx)
    t = eng.tracks[idx]
    axes = _track_mood_axes(eng, idx)
    rare = _track_rare_tags(eng, idx, limit=4)
    note_entry = notes_map.get(int(t["id"])) or {
        "favorite": False,
        "important": False,
        "note": "",
        "updated_at": None,
    }
    return {
        **brief,
        "x": round(float(t["x"]), 4),
        "y": round(float(t["y"]), 4),
        "outlier_score": round(float(t.get("outlier_score", 0.0)), 4),
        "mood_axes": axes,
        "rare_tags": rare,
        "liner_note": _compose_liner_note(eng, idx, axes, rare),
        "user": dict(note_entry),
    }


def _classify_quadrant(valence: float, energy: float) -> str:
    dv = valence - 2.5
    de = energy - 2.75
    if abs(dv) <= 0.30 and abs(de) <= 0.30:
        return msg("palette.005")
    if dv >= 0 and de >= 0:
        return msg("library.116")
    if dv < 0 and de >= 0:
        return msg("library.115")
    if dv < 0 and de < 0:
        return msg("library.117")
    return msg("library.118")


def _mine_contrast_pairs(
    eng: MusicEngine,
    pool: list[int],
    notes_map: dict[int, dict[str, Any]],
    *,
    seed: str | None = None,
) -> dict[str, Any]:
    """Find the single most striking '跨界同魂' pair and '同衣反心' pair in the scope."""
    if len(pool) < 3:
        return {"same_mood_diff_genre": None, "same_genre_diff_mood": None}

    rng = random.Random(seed_int(seed, salt="contrast_pairs", default=2026))
    pool_arr = np.asarray(pool, dtype=np.int64)
    pool_pos = {int(idx): p for p, idx in enumerate(pool)}

    # Sample up to 36 diverse anchor candidates spread across clusters so search stays <120ms
    by_fam: dict[int, list[int]] = {}
    for i in pool:
        by_fam.setdefault(eng.tracks[i]["cluster_id"], []).append(i)
    anchors: list[int] = []
    fam_keys = list(by_fam.keys())
    rng.shuffle(fam_keys)
    for fk in fam_keys:
        lst = by_fam[fk]
        rng.shuffle(lst)
        anchors.extend(lst[: max(2, 36 // max(1, len(fam_keys)))])
    anchors = anchors[:42]

    v_pool = np.array(
        [v if (v := eng._display_valence(i)) is not None else 2.5 for i in pool],
        dtype=np.float32,
    )
    e_pool = np.array(
        [e if (e := eng._display_score(i, "energy_intensity")) is not None else 2.5 for i in pool],
        dtype=np.float32,
    )

    best_soul: tuple[float, int, int] | None = None  # same_mood_diff_genre
    best_coat: tuple[float, int, int] | None = None  # same_genre_diff_mood

    for i in anchors:
        pi = pool_pos[i]
        vec_r = eng._vec_sim_row(i)[pool_arr] if (eng.embed_dim > 0 and eng.has_emb_mask[i]) else eng._hybrid_sim_row(i)[pool_arr]
        mood_r = eng._mood_sim_row(i)[pool_arr]
        genre_r = eng._genre_sim_row(i)[pool_arr]
        timbre_r = eng._timbre_sim_row(i)[pool_arr]

        # Same soul, different genre/timbre
        s_soul = (0.55 * mood_r + 0.45 * vec_r) - 0.78 * genre_r - 0.24 * timbre_r
        s_soul[pi] = -999.0

        # Same genre/timbre coat, opposite mood/energy
        val_gap = np.abs(v_pool - v_pool[pi]) / 3.5
        ene_gap = np.abs(e_pool - e_pool[pi]) / 3.5
        s_coat = 0.65 * genre_r + 0.35 * timbre_r + 0.55 * (val_gap + ene_gap) - 0.55 * mood_r
        s_coat[pi] = -999.0

        # Check top candidates excluding same artist
        for k_pos in np.argsort(-s_soul)[:6]:
            j = int(pool_arr[int(k_pos)])
            if j == i or eng.is_same_artist(i, j):
                continue
            sc = float(s_soul[int(k_pos)]) + (rng.random() * 0.04 if seed else 0.0)
            if best_soul is None or sc > best_soul[0]:
                best_soul = (sc, i, j)
            break

        for k_pos in np.argsort(-s_coat)[:6]:
            j = int(pool_arr[int(k_pos)])
            if j == i or eng.is_same_artist(i, j):
                continue
            sc = float(s_coat[int(k_pos)]) + (rng.random() * 0.04 if seed else 0.0)
            if best_coat is None or sc > best_coat[0]:
                best_coat = (sc, i, j)
            break

    def _pack(hit: tuple[float, int, int] | None, ctype: str, title_zh: str, tagline: str) -> dict[str, Any] | None:
        if hit is None:
            return None
        _, ia, ib = hit
        exp = eng.explain_pair(ia, ib, lens="contrast", contrast_type=ctype)
        return {
            "kind": ctype,
            "title": title_zh,
            "tagline": tagline,
            "track_a": _track_card(eng, ia, notes_map),
            "track_b": _track_card(eng, ib, notes_map),
            "explain": exp,
        }

    # Avoid using the exact same track pair for both contrast cards
    if best_soul and best_coat and {best_soul[1], best_soul[2]} == {best_coat[1], best_coat[2]}:
        best_coat = None

    return {
        "same_mood_diff_genre": _pack(
            best_soul,
            "same_mood_diff_genre",
            msg("api.crate.036"),
            msg("api.showcase.002"),
        ),
        "same_genre_diff_mood": _pack(
            best_coat,
            "same_genre_diff_mood",
            msg("api.crate.037"),
            msg("api.showcase.003"),
        ),
    }


def _build_showcase_bridge(
    eng: MusicEngine,
    pool: list[int],
    feat_space: np.ndarray,
    notes_map: dict[int, dict[str, Any]],
    *,
    allowed_ids: set[int] | None,
    seed: str | None = None,
) -> dict[str, Any] | None:
    if len(pool) < 3:
        return None
    rng = random.Random(seed_int(seed, salt="bridge", default=2026))
    pool_arr = np.asarray(pool, dtype=np.int64)

    # Pick two far-apart tracks from different sound families
    src_idx: int | None = None
    dst_idx: int | None = None
    if feat_space.shape[1] > 0:
        sub = feat_space[pool_arr]
        sample_k = min(32, len(pool))
        sample_local = rng.sample(range(len(pool)), sample_k)
        s_mat = sub[sample_local]
        sim_mat = s_mat @ s_mat.T
        best_pair: tuple[float, int, int] | None = None
        for a in range(sample_k):
            ia = int(pool_arr[sample_local[a]])
            for b in range(a + 1, sample_k):
                ib = int(pool_arr[sample_local[b]])
                if eng.is_same_artist(ia, ib):
                    continue
                if eng.tracks[ia]["cluster_id"] == eng.tracks[ib]["cluster_id"] and len(eng.clusters) > 1:
                    continue
                sim = float(sim_mat[a, b])
                if best_pair is None or sim < best_pair[0]:
                    best_pair = (sim, ia, ib)
        if best_pair is not None:
            _, src_idx, dst_idx = best_pair

    if src_idx is None or dst_idx is None:
        pair = eng.random_distant_pair(allowed_ids=allowed_ids)
        if not pair:
            return None
        src_id, dst_id = pair
    else:
        src_id, dst_id = eng.tracks[src_idx]["id"], eng.tracks[dst_idx]["id"]

    res = eng.find_bridge(src_id, dst_id, avoid_same_artist=True, alt_seed=0, allowed_ids=allowed_ids)
    if not res:
        res = eng.find_bridge(src_id, dst_id, avoid_same_artist=False, alt_seed=0, allowed_ids=allowed_ids)
    if not res:
        return None

    # Enrich bridge steps with full track_card so chorus/mood_axes work seamlessly
    steps = []
    for st in res.get("steps") or []:
        idx = eng.id_to_idx.get(int(st["id"]))
        steps.append(_track_card(eng, idx, notes_map) if idx is not None else st)
    edges = []
    for hop in res.get("hops") or []:
        explain = hop.get("explain") or {}
        edges.append(
            {
                "from_id": hop.get("from_id"),
                "to_id": hop.get("to_id"),
                "similarity": hop.get("similarity"),
                "short_reason": explain.get("short_reason") or "",
                "explain": explain,
            }
        )
    return {
        "src": steps[0] if steps else None,
        "dst": steps[-1] if steps else None,
        "hop_count": max(0, len(steps) - 1),
        "steps": steps,
        "edges": edges,
    }


def build_showcase_payload(
    eng: MusicEngine,
    *,
    notes_map: dict[int, dict[str, Any]],
    playlists: list[dict[str, Any]],
    playlist_id: int | None = None,
    seed: str | None = None,
) -> dict[str, Any]:
    """Build the 9-chapter Wrapped-style whole-library / playlist musical summary."""
    pl_options = [
        {"id": int(pl["id"]), "name": pl["name"], "count": int(pl["matched_count"])}
        for pl in playlists
        if int(pl.get("matched_count") or 0) >= 2
    ]

    scoped_pl = None
    if playlist_id is not None:
        scoped_pl = next((pl for pl in playlists if int(pl["id"]) == int(playlist_id)), None)

    if eng.n == 0:
        return {
            "empty": True,
            "scope": {"kind": "library", "id": None, "label": msg("spotlight.001"), "count": 0},
            "playlists": pl_options,
        }

    if scoped_pl is not None:
        pl_set = {int(tid) for tid in (scoped_pl.get("track_ids") or [])}
        pool = [i for i, t in enumerate(eng.tracks) if t["id"] in pl_set and t["has_tags"]]
        allowed_ids: set[int] | None = {eng.tracks[i]["id"] for i in pool}
        scope_meta = {"kind": "playlist", "id": int(scoped_pl["id"]), "label": scoped_pl["name"], "count": len(pool)}
    else:
        pool = np.flatnonzero(eng.has_tags).tolist()
        allowed_ids = {eng.tracks[i]["id"] for i in pool} if len(pool) < eng.n else None
        scope_meta = {"kind": "library", "id": None, "label": msg("spotlight.001"), "count": len(pool)}

    if not pool:
        return {
            "empty": True,
            "scope": scope_meta,
            "playlists": pl_options,
        }

    rng = random.Random(seed_int(seed, salt="showcase", default=2026))
    pool_arr = np.asarray(pool, dtype=np.int64)
    n_scope = len(pool)
    feat_space = eng._projection_feature_matrix()

    # ------------------------------------------------------------------
    # Global metrics & 5-axis mood climate
    # ------------------------------------------------------------------
    total_dur = float(sum(eng.tracks[i]["duration_sec"] for i in pool))
    artists = {eng.tracks[i]["artist"] for i in pool if eng.tracks[i]["artist"]}
    albums = {eng.tracks[i]["album"] for i in pool if eng.tracks[i]["album"]}
    bpms = [float(eng.tracks[i]["bpm"]) for i in pool if eng.tracks[i]["bpm"] and 45 <= eng.tracks[i]["bpm"] <= 230]
    median_bpm = int(round(float(np.median(bpms)))) if bpms else None

    # Language & Era breakdown
    lang_counts: dict[str, int] = {}
    era_counts: dict[str, int] = {}
    for i in pool:
        lzh = eng.tracks[i]["language_zh"] or msg("map.056")
        ezh = eng.tracks[i]["era_zh"] or msg("map.056")
        lang_counts[lzh] = lang_counts.get(lzh, 0) + 1
        era_counts[ezh] = era_counts.get(ezh, 0) + 1

    languages = [
        {"label": k, "count": v, "pct": round(v * 100.0 / n_scope, 1)}
        for k, v in sorted(lang_counts.items(), key=lambda x: -x[1])[:6]
    ]
    eras = [
        {"label": k, "count": v, "pct": round(v * 100.0 / n_scope, 1)}
        for k, v in sorted(era_counts.items(), key=lambda x: -x[1])[:6]
    ]

    # Sound families breakdown
    fam_members: dict[int, list[int]] = {}
    for i in pool:
        fam_members.setdefault(eng.tracks[i]["cluster_id"], []).append(i)
    fam_count = len(fam_members)
    dispersion_label = msg("api.showcase.004")
    dispersion_pct = 20
    if fam_count >= 2:
        probs = np.array([len(v) for v in fam_members.values()], dtype=np.float64) / n_scope
        entropy = float(-np.sum(probs * np.log(probs + 1e-12)))
        norm_ent = entropy / max(math.log(min(max(2, len(eng.clusters)), n_scope)), 1e-6)
        dispersion_pct = int(round(max(10.0, min(100.0, norm_ent * 100.0))))
        if norm_ent >= 0.78:
            dispersion_label = msg("api.crate.014")
        elif norm_ent >= 0.52:
            dispersion_label = msg("api.crate.015")
        else:
            dispersion_label = msg("api.crate.016")

    cluster_by_id = {c["id"]: c for c in eng.clusters}
    top_families: list[dict[str, Any]] = []
    for cid, members in sorted(fam_members.items(), key=lambda x: -len(x[1]))[:6]:
        cmeta = cluster_by_id.get(cid, {"id": cid, "name": msg("api.showcase.005", cid), "color": "#d9a85c", "avg_bpm": None})
        rep_idx = members[0]
        if feat_space.shape[1] > 0 and len(members) > 1:
            sub_f = feat_space[members]
            cv = sub_f.mean(axis=0)
            cn = float(np.linalg.norm(cv))
            if cn > 1e-8:
                rep_idx = members[int(np.argmax(sub_f @ (cv / cn)))]
        top_families.append(
            {
                "id": cid,
                "name": cmeta["name"],
                "color": cmeta["color"],
                "count": len(members),
                "pct": round(len(members) * 100.0 / n_scope, 1),
                "avg_bpm": cmeta.get("avg_bpm"),
                "rep_track": _track_card(eng, rep_idx, notes_map),
            }
        )

    # Top distinctive genres
    top_genres: list[dict[str, Any]] = []
    if eng.noul_mat.shape[1] > 0:
        g_cands: list[tuple[int, float, dict[str, Any]]] = []
        for q in eng.noul_qs:
            if not q["is_genre"] or q["is_generic"] or eng.is_common_tag(q):
                continue
            col = q["col"]
            present = eng.noul_present[pool_arr, col]
            hits = int(((eng.noul_mat[pool_arr, col] >= 0.55) & present).sum())
            if hits <= 0:
                continue
            mean_val = float(eng.noul_mat[pool_arr[present], col].mean()) if present.any() else 0.0
            g_cands.append((hits, mean_val, q))
        g_cands.sort(key=lambda x: (-x[0], -x[1]))
        top_genres = [
            {
                "id": q["id"],
                "name": q["name"],
                "category": q["category_zh"],
                "count": cnt,
                "pct": round(cnt * 100.0 / n_scope, 1),
            }
            for cnt, _, q in g_cands[:8]
        ]

    def _scores(col: int) -> np.ndarray:
        return eng.score_mat[pool_arr[eng.score_present[pool_arr, col]], col]

    def _mean_score(qid: str) -> float | None:
        col = eng.score_id_to_col.get(qid)
        if col is None:
            return None
        vals = _scores(col)
        return float(vals.mean()) if vals.size else None

    # 5 Bipolar Mood Axes across whole scope (strictly 1-4 display range)
    avg_axes: list[dict[str, Any]] = []
    axis_leans: list[tuple[float, str]] = []
    for qid, left_lbl, right_lbl, lc, rc in _native_axis_defs():
        col = eng.score_id_to_col.get(qid)
        if col is None:
            continue
        vals = _scores(col)
        if not vals.size:
            continue
        gvals = eng.score_mat[eng.score_present[:, col], col]
        mean_v = float(vals.mean())
        glob_v = float(gvals.mean()) if gvals.size else mean_v
        std_v = float(vals.std())
        left_pct = round(float((vals < 2.2).sum()) * 100.0 / vals.size, 1)
        right_pct = round(float((vals > 2.8).sum()) * 100.0 / vals.size, 1)
        avg_axes.append(
            {
                "id": qid,
                "left": left_lbl,
                "right": right_lbl,
                "value": round(mean_v, 2),
                "global_value": round(glob_v, 2),
                "pos": round(max(0.0, min(1.0, (mean_v - 1.0) / 3.0)), 3),
                "std": round(std_v, 2),
                "left_pct": left_pct,
                "right_pct": right_pct,
                "left_color": lc,
                "right_color": rc,
            }
        )
        axis_leans.append((abs(mean_v - 2.5), right_lbl if mean_v >= 2.5 else left_lbl))
    axis_leans.sort(key=lambda x: -x[0])

    # Acoustic texture persona
    vint_col = eng.score_id_to_col.get("vintage_texture")
    elec_mean = _mean_score("electronic_ratio")
    vint_mean = _mean_score("vintage_texture")
    if vint_mean is not None and vint_mean >= 2.65:
        tex_word = msg("api.showcase.006")
    elif elec_mean is None:
        tex_word = ""
    elif elec_mean >= 3.25:
        tex_word = msg("api.showcase.007")
    elif elec_mean <= 1.85:
        tex_word = msg("api.showcase.008")
    else:
        tex_word = msg("api.crate.011")

    mood_word = ""
    if len(axis_leans) >= 2 and axis_leans[0][0] >= 0.22:
        mood_word = f"{axis_leans[0][1]}{axis_leans[1][1]}"
    elif axis_leans and axis_leans[0][0] >= 0.14:
        mood_word = msg("api.crate.012", axis_leans[0][1])
    elif axis_leans:
        mood_word = msg("api.showcase.009")
    persona_title = " · ".join(x for x in (mood_word, tex_word) if x) or msg("api.showcase.010")

    # Mood Quadrants + Energy x Valence scatter sample (matching library compass)
    quad_counts = {k: 0 for k, _, _ in _quad_defs()}
    quad_members: dict[str, list[int]] = {k: [] for k, _, _ in _quad_defs()}
    ev_points: list[dict[str, Any]] = []
    pool_val: list[float | None] = []
    pool_ene: list[float | None] = []
    for i in pool:
        vv = eng._display_valence(i)
        ee = eng._display_score(i, "energy_intensity")
        pool_val.append(vv)
        pool_ene.append(ee)
        if vv is None or ee is None:
            continue
        qkey = _classify_quadrant(vv, ee)
        quad_counts[qkey] += 1
        quad_members[qkey].append(i)
        ev_points.append({"v": round(vv, 2), "e": round(ee, 2), "c": eng.tracks[i]["cluster_color"]})
    if len(ev_points) > 260:
        ev_points = rng.sample(ev_points, 260)

    quad_total = sum(quad_counts.values())
    quadrants = [
        {
            "key": k,
            "color": col,
            "desc": desc,
            "count": quad_counts[k],
            "pct": round(quad_counts[k] * 100.0 / quad_total, 1) if quad_total else 0.0,
        }
        for k, col, desc in _quad_defs()
    ]
    dominant_quad = max(quadrants, key=lambda x: x["count"])

    # Pick the most quintessential representative track inside the dominant quadrant
    dom_members = quad_members.get(dominant_quad["key"], [])
    dom_rep_idx = dom_members[0] if dom_members else pool[0]
    if dom_members and feat_space.shape[1] > 0 and len(dom_members) > 1:
        sub_dom = feat_space[dom_members]
        dv = sub_dom.mean(axis=0)
        dn = float(np.linalg.norm(dv))
        if dn > 1e-8:
            dom_rep_idx = dom_members[int(np.argmax(sub_dom @ (dv / dn)))]
    dominant_quad = {**dominant_quad, "rep_track": _track_card(eng, dom_rep_idx, notes_map)}

    tempo_bands = {
        "slow_pct": round(sum(1 for b in bpms if b < 95) * 100.0 / len(bpms), 1) if bpms else 0.0,
        "mid_pct": round(sum(1 for b in bpms if 95 <= b <= 130) * 100.0 / len(bpms), 1) if bpms else 0.0,
        "fast_pct": round(sum(1 for b in bpms if b > 130) * 100.0 / len(bpms), 1) if bpms else 0.0,
        "median_bpm": median_bpm,
        "min_bpm": int(round(min(bpms))) if bpms else None,
        "max_bpm": int(round(max(bpms))) if bpms else None,
    }

    # ------------------------------------------------------------------
    # Chapter 04: 最热烈 × 最沉静 (Emotional Duel)
    # ------------------------------------------------------------------
    used_featured: set[int] = set()
    # Hottest: highest combined energy + brightness (only among measured tracks)
    heat_cands: list[tuple[float, int, float | None, float | None]] = []
    for i, vv, ee in zip(pool, pool_val, pool_ene):
        if ee is not None and vv is not None:
            heat_cands.append((0.62 * ee + 0.38 * vv, i, ee, vv))
        elif ee is not None:
            heat_cands.append((ee, i, ee, None))
    if heat_cands:
        heat_cands.sort(key=lambda x: -x[0])
        _, hottest_idx, hot_e, hot_v = heat_cands[0]
    else:
        hottest_idx, hot_e, hot_v = pool[0], None, None
    used_featured.add(hottest_idx)
    hot_bits = []
    if hot_e is not None:
        hot_bits.append(msg("api.showcase.011", format(hot_e, '.1f')))
    if hot_v is not None:
        hot_bits.append(msg("api.showcase.012", format(hot_v, '.1f')))
    hottest_card = {
        "role": "hottest",
        "kicker": msg("showcase-poster.009"),
        "badge": " · ".join(hot_bits) if hot_bits else msg("api.showcase.013"),
        "desc": msg("api.showcase.014"),
        "track": _track_card(eng, hottest_idx, notes_map),
    }

    # Darkest: lowest measured valence (a measured 0.0 is valid; missing is excluded)
    darkest_card = None
    dark_cands = [(vv, i) for i, vv in zip(pool, pool_val) if vv is not None]
    if n_scope >= 2 and dark_cands:
        dark_cands.sort(key=lambda x: x[0])
        chosen_dark = next(((vv, i) for vv, i in dark_cands if i not in used_featured), dark_cands[0])
        dv, dark_idx = chosen_dark
        used_featured.add(dark_idx)
        darkest_card = {
            "role": "darkest",
            "kicker": msg("showcase-poster.010"),
            "badge": msg("api.showcase.015", format(dv, '.2f')),
            "desc": msg("api.showcase.016"),
            "track": _track_card(eng, dark_idx, notes_map),
        }

    # ------------------------------------------------------------------
    # Chapter 05: 更多曲库之最 (4 Extreme Awards)
    # ------------------------------------------------------------------
    extremes: list[dict[str, Any]] = []
    scale_col = eng.score_id_to_col.get("axis_scale")
    tension_col = eng.score_id_to_col.get("axis_tension")

    def _pick_extreme(col: int | None, high: bool, kicker: str, desc: str, fmt_fn, color: str) -> None:
        if col is None:
            return
        valid = eng.score_present[pool_arr, col]
        if not valid.any():
            return
        vals = eng.score_mat[pool_arr, col]
        order = np.argsort(np.where(valid, -vals if high else vals, np.inf))
        valid_indices = [int(pool_arr[int(k)]) for k in order if valid[int(k)]]
        if not valid_indices:
            return
        chosen = next((idx for idx in valid_indices if idx not in used_featured), valid_indices[0])
        used_featured.add(chosen)
        val = float(eng.score_mat[chosen, col])
        extremes.append(
            {
                "kicker": kicker,
                "badge": fmt_fn(val),
                "desc": desc,
                "color": color,
                "track": _track_card(eng, chosen, notes_map),
            }
        )

    _pick_extreme(scale_col, True, msg("api.showcase.017"), msg("api.showcase.018"), lambda v: msg("api.showcase.019", format(v, '.1f')), "#9f82bf")
    _pick_extreme(scale_col, False, msg("api.showcase.020"), msg("api.showcase.021"), lambda v: msg("api.showcase.022", format(v, '.1f')), "#6c8ec4")
    _pick_extreme(vint_col, True, msg("api.showcase.023"), msg("api.showcase.024"), lambda v: msg("api.showcase.025", format(v, '.1f')), "#d9a85c")
    _pick_extreme(tension_col, True, msg("api.showcase.026"), msg("api.showcase.027"), lambda v: msg("api.showcase.028", format(v, '.1f')), "#cf7d6e")

    # Fastest & Slowest BPM
    bpm_pairs = [(float(eng.tracks[i]["bpm"]), i) for i in pool if eng.tracks[i]["bpm"] and 45 <= eng.tracks[i]["bpm"] <= 230]
    if len(bpm_pairs) >= 2:
        bpm_pairs.sort()
        slow_bpm, slow_idx = bpm_pairs[0]
        fast_bpm, fast_idx = bpm_pairs[-1]
        extremes.append(
            {
                "kicker": msg("showcase-score.069"),
                "badge": f"{fast_bpm:.0f} BPM",
                "desc": msg("api.showcase.029"),
                "color": "#cf835c",
                "track": _track_card(eng, fast_idx, notes_map),
            }
        )
        extremes.append(
            {
                "kicker": msg("showcase-score.070"),
                "badge": f"{slow_bpm:.0f} BPM",
                "desc": msg("api.showcase.030"),
                "color": "#5e9fa8",
                "track": _track_card(eng, slow_idx, notes_map),
            }
        )

    # ------------------------------------------------------------------
    # Chapter 06: 最反差的曲目 (跨界同魂 + 同衣反心)
    # ------------------------------------------------------------------
    contrasts = _mine_contrast_pairs(eng, pool, notes_map, seed=seed)

    # ------------------------------------------------------------------
    # Chapter 07: 宇宙重心 × 星海孤星 (Vector Centroid & Outlier)
    # ------------------------------------------------------------------
    anchor_card = None
    outlier_card = None
    if feat_space.shape[1] > 0:
        sub_f = feat_space[pool_arr]
        centroid = sub_f.mean(axis=0)
        cnorm = float(np.linalg.norm(centroid))
        if cnorm > 1e-8:
            centroid = centroid / cnorm
            sims = sub_f @ centroid
            a_local = int(np.argmax(sims))
            anchor_idx = int(pool_arr[a_local])
            anchor_sim = int(round(max(0.0, min(1.0, float(sims[a_local]))) * 100))
            anchor_card = {
                "kicker": msg("api.showcase.031"),
                "badge": msg("api.showcase.032", anchor_sim),
                "desc": msg("api.showcase.033"),
                "track": _track_card(eng, anchor_idx, notes_map),
            }
            if n_scope >= 2:
                o_order = np.argsort(sims)
                o_local = next((int(k) for k in o_order if int(pool_arr[int(k)]) != anchor_idx), a_local)
                out_idx = int(pool_arr[o_local])
                out_sim = int(round(max(0.0, min(1.0, float(sims[o_local]))) * 100))
                outlier_card = {
                    "kicker": msg("api.showcase.034"),
                    "badge": msg("api.showcase.035", out_sim),
                    "desc": msg("api.showcase.036"),
                    "track": _track_card(eng, out_idx, notes_map),
                }
    if anchor_card is None:
        anchor_card = {
            "kicker": msg("showcase-poster.008"),
            "badge": msg("api.showcase.013"),
            "desc": msg("api.showcase.037"),
            "track": _track_card(eng, pool[0], notes_map),
        }

    # ------------------------------------------------------------------
    # Chapter 08: 隐藏声学癖好 (IDF Rarity) & Top Scenes
    # ------------------------------------------------------------------
    signatures: list[dict[str, Any]] = []
    if eng.noul_mat.shape[1] > 0:
        sub_noul = eng.noul_mat[pool_arr]
        sig_cands: list[tuple[float, dict[str, Any]]] = []
        for q in eng.noul_qs:
            if q["category"] not in ("instruments_timbres", "vocals", "production_structure"):
                continue
            if eng.is_common_tag(q) or q["is_generic"]:
                continue
            col = q["col"]
            present_pool = eng.noul_present[pool_arr, col]
            hits_mask = (sub_noul[:, col] >= 0.55) & present_pool
            hits = int(hits_mask.sum())
            min_hits = 1 if n_scope < 30 else max(3, int(n_scope * 0.008))
            if hits < min_hits:
                continue
            pool_denom = max(1, int(present_pool.sum()))
            glob_present = eng.noul_present[:, col]
            glob_denom = max(1, int(glob_present.sum()))
            hit_rate = hits / pool_denom
            glob_rate = float(((eng.noul_mat[:, col] >= 0.55) & glob_present).sum()) / glob_denom
            lift = (hit_rate + 0.01) / (glob_rate + 0.01) if n_scope < eng.n else 1.0
            score = math.sqrt(hit_rate) * (0.65 + 0.35 * lift) * min(2.6, q["idf"] / 1.6) * q["explain_penalty"]
            # Pick top 2 sample tracks for this signature
            masked_vals = np.where(present_pool, sub_noul[:, col], -1.0)
            top_local = np.argsort(-masked_vals)[:2]
            samples = [eng.brief_track(int(pool_arr[int(k)])) for k in top_local if float(masked_vals[int(k)]) >= 0.5]
            sig_cands.append(
                (
                    score,
                    {
                        "id": q["id"],
                        "name": q["name"],
                        "category": q["category_zh"],
                        "count": hits,
                        "pct": round(hits * 100.0 / pool_denom, 1),
                        "idf": round(float(q["idf"]), 2),
                        "samples": samples,
                    },
                )
            )
        sig_cands.sort(key=lambda x: -x[0])
        signatures = [x[1] for x in sig_cands[:6]]

    top_scenes: list[dict[str, Any]] = []
    if eng.scene_cols:
        s_mat = eng.score_mat[pool_arr][:, eng.scene_cols]
        s_present = eng.score_present[pool_arr][:, eng.scene_cols]
        scene_cands: list[tuple[float, int, np.ndarray, np.ndarray]] = []
        for local_k, col in enumerate(eng.scene_cols):
            present_k = s_present[:, local_k]
            if not present_k.any():
                continue
            col_vals = s_mat[:, local_k]
            scene_cands.append((float(col_vals[present_k].mean()), col, col_vals, present_k))
        scene_cands.sort(key=lambda x: -x[0])
        for mean_s, col, col_vals, present_k in scene_cands[:4]:
            q = eng.score_qs[col]
            best_pos = int(np.argmax(np.where(present_k, col_vals, -np.inf)))
            best_idx = int(pool_arr[best_pos])
            strong_cnt = int(((col_vals >= 3.3) & present_k).sum())
            top_scenes.append(
                {
                    "id": q["id"],
                    "name": q["name"],
                    "avg_score": round(mean_s, 2),
                    "strong_count": strong_cnt,
                    "rep_track": eng.brief_track(best_idx),
                }
            )

    # ------------------------------------------------------------------
    # Chapter 09: 跨越两极的一座桥 & 终章精选歌单
    # ------------------------------------------------------------------
    bridge = _build_showcase_bridge(eng, pool, feat_space, notes_map, allowed_ids=allowed_ids, seed=seed)

    # Compact star points for Chapter 01 & Chapter 07 map stamps
    star_points = [
        {"x": round(float(eng.tracks[i]["x"]), 3), "y": round(float(eng.tracks[i]["y"]), 3), "c": eng.tracks[i]["cluster_color"]}
        for i in (rng.sample(pool, 500) if n_scope > 500 else pool)
    ]

    # Persona sentence
    p_bits = [msg("api.showcase.038", dominant_quad['key'], format(dominant_quad['pct'], '.0f'))]
    if median_bpm:
        p_bits.append(msg("api.showcase.039", median_bpm))
    if signatures:
        p_bits.append(msg("api.showcase.040") + "」「".join(x["name"] for x in signatures[:2]) + "」")
    persona_line = "，".join(p_bits) + "。"

    # Deduplicated highlight playlist across the entire exhibition
    highlight_tracks: list[dict[str, Any]] = []
    seen_hl: set[int] = set()

    def _add_hl(tr: dict[str, Any] | None) -> None:
        if not tr or int(tr["id"]) in seen_hl:
            return
        seen_hl.add(int(tr["id"]))
        highlight_tracks.append(tr)

    _add_hl(anchor_card["track"] if anchor_card else None)
    _add_hl(hottest_card["track"])
    _add_hl(darkest_card["track"] if darkest_card else None)
    for ex in extremes:
        _add_hl(ex["track"])
    for key in ("same_mood_diff_genre", "same_genre_diff_mood"):
        pair = contrasts.get(key)
        if pair:
            _add_hl(pair["track_a"])
            _add_hl(pair["track_b"])
    _add_hl(outlier_card["track"] if outlier_card else None)

    return {
        "empty": False,
        "scope": scope_meta,
        "playlists": pl_options,
        "overview": {
            "track_count": n_scope,
            "artist_count": len(artists),
            "album_count": len(albums),
            "family_count": fam_count,
            "language_count": len(lang_counts),
            "total_duration_sec": round(total_dur, 1),
            "total_hours": round(total_dur / 3600.0, 1),
            "median_bpm": median_bpm,
            "dispersion_label": dispersion_label,
            "dispersion_pct": dispersion_pct,
            "persona_title": persona_title,
            "persona_line": persona_line,
            "star_points": star_points,
            "bgm_track": anchor_card["track"],
        },
        "genres": {
            "top_families": top_families,
            "top_genres": top_genres,
            "languages": languages,
            "eras": eras,
            "dispersion_label": dispersion_label,
            "dispersion_pct": dispersion_pct,
        },
        "mood_climate": {
            "quadrants": quadrants,
            "dominant_quad": dominant_quad,
            "avg_axes": avg_axes,
            "tempo_bands": tempo_bands,
            "ev_points": ev_points,
        },
        "duel": {
            "hottest": hottest_card,
            "darkest": darkest_card,
        },
        "extremes": extremes,
        "contrasts": contrasts,
        "center_and_edge": {
            "anchor": anchor_card,
            "outlier": outlier_card,
            "star_points": star_points[:320],
        },
        "obsessions": {
            "signatures": signatures,
            "top_scenes": top_scenes,
        },
        "bridge": bridge,
        "highlight_tracks": highlight_tracks,
    }


def build_showcase_more(
    eng: MusicEngine,
    *,
    notes_map: dict[int, dict[str, Any]],
    playlists: list[dict[str, Any]],
    playlist_id: int | None = None,
    page: int = 1,
    seed: str | None = None,
) -> dict[str, Any]:
    """Generate endless curated exhibition vignettes for infinite downward scrolling."""
    if eng.n < 2:
        return {"page": page, "cards": []}

    scoped_pl = None
    if playlist_id is not None:
        scoped_pl = next((pl for pl in playlists if int(pl["id"]) == int(playlist_id)), None)

    if scoped_pl is not None:
        pl_set = {int(tid) for tid in (scoped_pl.get("track_ids") or [])}
        pool = [i for i, t in enumerate(eng.tracks) if t["id"] in pl_set and t["has_tags"]]
        allowed_ids: set[int] | None = {eng.tracks[i]["id"] for i in pool}
    else:
        pool = np.flatnonzero(eng.has_tags).tolist()
        allowed_ids = {eng.tracks[i]["id"] for i in pool} if len(pool) < eng.n else None

    if len(pool) < 2:
        return {"page": page, "cards": []}

    page_seed = f"{seed or 'encore'}:more:{page}"
    rng = random.Random(seed_int(page_seed, salt="endless", default=2026))
    cards: list[dict[str, Any]] = []

    # Card 1: A fresh serendipity/contrast pair from the library
    pairs = _mine_contrast_pairs(eng, pool, notes_map, seed=page_seed)
    pick_key = "same_mood_diff_genre" if (page % 2 == 1) else "same_genre_diff_mood"
    pair = pairs.get(pick_key) or pairs.get("same_mood_diff_genre") or pairs.get("same_genre_diff_mood")
    if pair:
        cards.append(
            {
                "kind": "contrast_pair",
                "kicker": msg("api.showcase.041", pair['title']),
                "title": f"{pair['track_a']['title']} × {pair['track_b']['title']}",
                "subtitle": pair["tagline"],
                "summary": pair["explain"].get("summary", ""),
                "track_a": pair["track_a"],
                "track_b": pair["track_b"],
                "bgm_track": pair["track_a"],
            }
        )

    # Card 2: A hidden acoustic gem spotlight with rare IDF timbre & 3 companion sleeves
    sample_pool = rng.sample(pool, min(28, len(pool)))
    best_gem: tuple[float, int, list[dict[str, Any]]] | None = None
    for idx in sample_pool:
        rtags = _track_rare_tags(eng, idx, limit=3)
        if not rtags:
            continue
        score = rtags[0]["prob"] * rtags[0]["idf"] * (0.85 + 0.3 * rng.random())
        if best_gem is None or score > best_gem[0]:
            best_gem = (score, idx, rtags)
    if best_gem is not None:
        _, g_idx, rtags = best_gem
        tr = _track_card(eng, g_idx, notes_map)
        nb_res = eng.get_neighbors(
            tr["id"],
            lens="timbre" if page % 2 == 0 else "mood",
            exclude_same_artist=True,
            limit=3,
            allowed_ids=allowed_ids,
        )
        companions = [
            {
                "track": nb["track"],
                "reason": nb["explain"].get("short_reason", ""),
            }
            for nb in (nb_res["neighbors"] if nb_res else [])[:3]
        ]
        tag_name = rtags[0]["name"]
        cards.append(
            {
                "kind": "gem_spotlight",
                "kicker": msg("api.showcase.042", tag_name),
                "tag_name": tag_name,
                "title": tr["title"],
                "subtitle": msg("api.showcase.043", tr['artist'], rtags[0]['df'], tag_name),
                "track": tr,
                "companions": companions,
                "bgm_track": tr,
            }
        )

    # Card 3: Another distant musical bridge across two unexpected corners
    if len(pool) >= 4:
        feat_space = eng._projection_feature_matrix()
        br = _build_showcase_bridge(eng, pool, feat_space, notes_map, allowed_ids=allowed_ids, seed=page_seed)
        if br and len(br.get("steps") or []) >= 2:
            cards.append(
                {
                    "kind": "mini_bridge",
                    "kicker": msg("api.showcase.044", br['hop_count']),
                    "title": msg("api.showcase.045", br['src']['title'], br['dst']['title']),
                    "subtitle": f"{br['src']['cluster_name']} → {br['dst']['cluster_name']}",
                    "bridge": br,
                    "bgm_track": br["src"],
                }
            )

    return {"page": page, "cards": cards}
