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
        "藏在歌里的游戏机",
        "留意那些带着方波颗粒感、像老式掌机或街机发出的明亮电子音色，几首歌里都藏着它。",
    ),
    "inst_music_box": (
        "像发条盒一样清亮",
        "换着听这几首，留意那些颗粒分明、像小金属片或八音盒轻敲出来的清脆高音。",
    ),
    "inst_brass_section": (
        "听听铜管怎么接话",
        "把这几首连着听一遍，留意编曲里齐声推出来的铜管声部，怎样一下把气势和律动撑开。",
    ),
    "inst_distortion_wall": (
        "吉他筑起的音墙",
        "调一点音量对比着听，感受层层叠在一起的失真吉他怎样把整个声场填满。",
    ),
    "prod_dry_intimate": (
        "为什么有些歌听起来特别近",
        "戴上耳机听听人声与乐器的距离感——几乎没有多余混响，就像在耳边直接发声。",
    ),
    "inst_claps_snaps": (
        "忍不住跟着打拍子的歌",
        "留意节拍里的拍手或响指声，它们往往比鼓点更轻巧，却最容易让人跟着点头。",
    ),
    "prod_quiet_loud": (
        "先收住，再一下推开",
        "这几首都擅长用安静段落蓄力，留意声音从克制突然铺开的那一瞬间。",
    ),
    "harm_blues_jazz_chroma": (
        "带一点爵士味的和声拐弯",
        "留意旋律与伴奏里那些不按常规流行套路走的半音过渡，整首歌的气质会立刻松弛下来。",
    ),
    "inst_marimba": (
        "木质敲击的轻快弹性",
        "听听伴奏里清脆温润的木质敲击声，它让节奏显得跳脱又带一点通透的空气感。",
    ),
    "inst_rhodes_ep": (
        "温吞发亮的电钢琴",
        "留意和弦里那种圆润微暖、尾音带一点钟铃光泽的电钢琴音色，一响起就很有夜色感。",
    ),
    "prod_sidechain": (
        "像在呼吸一样的律动起伏",
        "留意底鼓落下时，周围的合成器或背景铺底微微退让又弹回来的那种抽吸感。",
    ),
    "voc_breathy_whisper": (
        "藏在气声里的轻语",
        "把注意力放到咬字和换气上，这几首里的人声都刻意收轻了力道，靠气息把情绪拉近。",
    ),
    "voc_falsetto": (
        "突然浮起来的轻盈高音",
        "听听人声在轻巧切换进假声或头声时的质地变化，声音像一下脱离了地面。",
    ),
    "inst_trumpet": (
        "一束划破编曲的亮色小号",
        "在繁复的伴奏里找找那条尖锐又利落的铜管线条，它总能在转折处抓住注意力。",
    ),
    "inst_tr808": (
        "低沉干脆的鼓机骨架",
        "留意底下那层极简而有弹性的鼓机节拍和下潜低音，几首歌都靠它稳稳撑起律动。",
    ),
    "inst_pluck_synth": (
        "短促清脆的电子拨弦",
        "听听那些颗粒短促、落下就迅速收干的合成拨弦音，像水珠一样在节拍间跳动。",
    ),
    "prod_sparse_minimal": (
        "把空白留给声音本身",
        "这几首都没有急着把编曲填满，留意音符与音符之间的停顿，空白本身也在说话。",
    ),
    "prod_unplugged": (
        "不插电的自然呼吸",
        "听听原声乐器直接发声时的木质共鸣与空间感，少了电子修饰，细节反而更清楚。",
    ),
    "prod_glitch_stutter": (
        "故意卡顿的碎切节拍",
        "留意那些像是音频突然被剪碎、重复抖动的小切片，它们把原本工整的节奏搅得很有趣。",
    ),
    "inst_suona": (
        "一响就压住全场的唢呐",
        "哪怕藏在现代编曲里，这种极具穿透力的民乐音色只要一开口，依然立刻接管画面。",
    ),
    "inst_felt_piano": (
        "蒙着一层毛毡的柔音钢琴",
        "留意琴键按下时柔和发闷的触感，高频被轻轻包住，听起来安静又克制。",
    ),
    "inst_strings_swell": (
        "悄悄托起情绪的弦乐潮水",
        "先别只听主唱，把耳朵移到背景里，听听成片弦乐怎样慢慢涌上来托住整首歌。",
    ),
    "inst_grand_piano": (
        "一架钢琴撑起的骨架",
        "听听清晰饱满的钢琴声部在这几首歌里，各自扮演着怎样的角色。",
    ),
    "inst_acoustic_guitar": (
        "钢弦扫过的清脆光泽",
        "留意木吉他拨弦时清亮干脆的金属弦味，换两首对比听听它带来的清爽底色。",
    ),
    "inst_clean_eguitar": (
        "不加失真的清澈电吉他",
        "听听电吉他卸下厚重失真后的干净颗粒感，清亮、克制，又带着细微的摇曳。",
    ),
    "inst_analog_pad": (
        "浮在背景里的合成器云层",
        "把注意力放远一点，听听垫在整首歌背后的那片绵长合成器铺底，怎样定住整首歌的空气温度。",
    ),
    "struct_instrumental_solo": (
        "把话筒让给乐器的瞬间",
        "这几首都留出了让乐器站到台前独白的段落，对比听听不同风格里器乐怎么接棒。",
    ),
    "inst_timpani": (
        "从深处滚过来的定音鼓",
        "留意低频里那种圆润沉厚、带明显音高共鸣的鼓声，一敲下去空间感立刻变大。",
    ),
    "inst_oboe_bassoon": (
        "带着木管鼻音的奇巧音色",
        "留意编曲里那股偏暖又略带酸甜木质感的双簧木管线条，很容易让人想起童话或剧场。",
    ),
    "harm_modal_ethnic": (
        "走出常见大小调的异域色彩",
        "听听旋律走向里那些带点陌生感的音程拐弯，整首歌的气味会瞬间变得不一样。",
    ),
    "inst_sub_bass": (
        "贴着地面震动的超低音",
        "如果戴着耳机听会更明显——留意最底层那股几乎要化作震动的纯净低频。",
    ),
    "voc_autotune": (
        "刻意留下的电子修音边缘",
        "听听人声在音高过渡时那种丝滑又带点机械台阶感的电子质地。",
    ),
    "voc_pitch_shifted": (
        "被调高转速后的奇异人声",
        "留意人声经过变调或加速处理后的轻飘颗粒感，让熟悉的声音多了一层游离感。",
    ),
    "struct_crescendo": (
        "一层一层叠上去的推进感",
        "不要急着切歌，跟着这几首慢慢听，感受乐器和声压像潮水一样逐层堆高。",
    ),
    "inst_double_kick": (
        "密不透风的双踩底鼓",
        "留意最底层连续疾驰的底鼓连击，它把整首歌的速度感推到了极限。",
    ),
    "inst_saxophone": (
        "自带微醺温度的萨克斯风",
        "听听管乐线条里那种略带气感与慵懒弯音的独白，哪怕只出现几句也很难忽略。",
    ),
    "inst_violin_solo": (
        "一根琴弦拉出的孤单线条",
        "和成片弦乐不同，独奏小提琴的声音更尖锐、贴近，听听它怎么在歌里穿针引线。",
    ),
    "inst_cello_solo": (
        "像人声一样温厚的大提琴",
        "留意中低音区里那道绵长微哑的琴弦共鸣，常常比歌词更早把情绪定下来。",
    ),
    "inst_pizzicato": (
        "用手指轻拨出来的跳跃弦乐",
        "弦乐不拉弓而是轻拨时，会变成短促俏皮的颗粒感，换两首听听这种轻盈弹性。",
    ),
    "inst_harpsichord": (
        "清脆复古的羽管键琴",
        "留意那种像金属拨片勾弦般尖锐干脆的键盘音色，一出现就带着巴洛克或哥特气息。",
    ),
    "inst_accordion": (
        "带着风箱呼吸的手风琴",
        "听听和弦里那股随着风箱开合轻微起伏的暖色调，总让人想到街头与旧电影。",
    ),
    "inst_flute": (
        "轻盈掠过的长笛气息",
        "留意高音区里带着微弱气流声的清透管乐线条，像一阵风穿过原本厚实的编曲。",
    ),
    "inst_harmonica": (
        "装在口袋里的流浪口琴",
        "听听那种微微发涩、带点随性弯音的簧片声，一响起就多了一股在路上的味道。",
    ),
    "inst_slap_bass": (
        "弹跳感十足的打弦贝斯",
        "留意低音区里清脆敲击、带金属弹跳声的贝斯颗粒，整首歌的律动一下就活了起来。",
    ),
    "inst_synth_arp": (
        "不停旋转的合成器琶音",
        "听听背景里那些等距连绵、像齿轮一样稳稳转动的电子音符流。",
    ),
    "inst_supersaw": (
        "宽阔发亮的锯齿波主音",
        "留意副歌里大片铺开、耀眼又带一点锐利边缘的合成器主音色。",
    ),
    "inst_guzheng": (
        "如水滑落的古筝轮指与刮奏",
        "听听清越带余韵的弹拨线条怎样嵌进不同风格的编曲里。",
    ),
    "inst_shamisen": (
        "干脆凌厉的三味线拨弦",
        "留意那种短促、带皮面敲击感与锐利余韵的弹拨声，节奏张力非常鲜明。",
    ),
    "inst_erhu": (
        "如泣如诉的二胡滑音",
        "听听弓弦之间绵长细腻的滑音起伏，很容易把整首歌的情绪拉向更深处。",
    ),
    "inst_dizi_xiao": (
        "清亮或幽远的东方竹管",
        "留意曲子里那缕带着气声与竹膜清韵的笛箫线条，与周围配器形成鲜明呼应。",
    ),
    "prod_lofi_crackle": (
        "刻意留下的磁带与黑胶底噪",
        "安静听听背景里轻微的沙沙声与做旧颗粒，它们让数字录音多了一层旧物温度。",
    ),
    "prod_gated_reverb": (
        "带着 80 年代印记的爆发军鼓",
        "留意每一次军鼓落下后宽大却突然截断的尾音，这是最具辨识度的年代声响之一。",
    ),
    "prod_raw_demo": (
        "保留毛边的小样实录感",
        "听听这几首里未经打磨得过于光滑的房间声与颗粒感，反而让人觉得离创作者很近。",
    ),
    "struct_buildup_drop": (
        "一路拉紧，再瞬间释放",
        "留意节拍和音色逐渐加密、把期待推到顶点后突然落下的那一拍反差。",
    ),
    "struct_loop_based": (
        "越循环越上头的单一乐句",
        "听听底层的核心动机怎样一遍遍重复，靠细微的加减层把整首歌悄悄推着往前走。",
    ),
    "struct_key_change": (
        "临近尾声的那一次升调",
        "留心听后半段和声整体抬高半音或全音的瞬间，整首歌的情绪会跟着再亮一格。",
    ),
    "voc_rap": (
        "靠咬字和气口推进的律动",
        "换着听听这几首里人声怎样贴着鼓点切分，节奏感本身就是旋律。",
    ),
    "voc_melodic_rap": (
        "介于说话与歌唱之间的流动",
        "留意主唱在押韵节奏和旋律线条之间自由切换的松弛感。",
    ),
    "voc_melisma": (
        "一个字里绕出好几个弯",
        "把耳朵放在句尾，听听人声在一个音节上连续轻巧转音的花腔起伏。",
    ),
    "voc_ethereal_choir": (
        "没有歌词的空灵人声雾气",
        "留意背景里像乐器一样铺开的无词吟唱，它让整首歌多了一层漂浮的纵深。",
    ),
    "inst_pipe_organ": (
        "像走进大厅一样的管风琴共鸣",
        "听听那层厚重庄严、同时占满高低频的管风琴和声，气场一下沉了下来。",
    ),
    "inst_vibraphone": (
        "带着微微颤动的金属琴音",
        "留意音符落下后缓慢摇曳的柔和泛音，像微风吹过水面一样松弛。",
    ),
    "inst_brush_drums": (
        "鼓刷轻扫出的细碎沙沙声",
        "不同于鼓棒的干脆敲击，听听鼓刷在军鼓皮上柔和摩挲出的夜色律动。",
    ),
    "inst_nylon_guitar": (
        "温润圆滑的尼龙弦拨奏",
        "比起清脆的钢弦，留意尼龙吉他指弹时更偏圆润、低频温热的颗粒感。",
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
            label = str(conds[0].get("label") or "声音特写")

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
        elif ratio > 0.26:
            selectivity = 0.55
        elif cnt < 5 and n_scope >= 40:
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
                title, cue = _FEATURE_COPY[qid]
            else:
                title = f"藏在这些歌里的「{label}」"
                cue = f"连着听这几首，留意它们共同带有的「{label}」听感，在不同风格里呈现出怎样的变化。"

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
        if s.get("kind") == "tag" and s.get("category") in ("乐器音色", "制作结构", "唱法质感")
    ]
    if not shared_tags:
        shared_tags = [s["label"] for s in (exp.get("shared") or []) if s.get("kind") == "tag"]
    if shared_tags:
        return "都带着" + "、".join(shared_tags[:2])
    short = str(exp.get("short_reason") or "").strip()
    return short or "整体听感与声场非常接近"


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
        if not lid or not lzh or lid == "none_wordless" or lzh in ("未知", "纯音乐/无词"):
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
                cmeta = cluster_by_id.get(cid, {"name": f"声音家族 #{cid}", "color": "#5b8bd9"})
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
                    "eyebrow": "语言与风格",
                    "title": f"你的 {len(dom_idxs)} 首{dom_lang}歌，散落在 {len(ranked_fams)} 种不同的声音里",
                    "summary": (
                        f"同一语种下藏着跨度很大的听感：从占比最高的「{first_fam}」（{len(dedup_fams[0][1])} 首），"
                        f"一直延伸到了「{last_fam}」这样截然不同的角落。"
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
                        "label": "按语言查看星图",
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
            mat_a = eng.emb_mat[sub_a] if (eng.embed_dim > 0 and eng.emb_count == eng.n) else feat_space[sub_a]
            mat_b = eng.emb_mat[sub_b] if (eng.embed_dim > 0 and eng.emb_count == eng.n) else feat_space[sub_b]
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
                        "eyebrow": "跨语种交集",
                        "title": f"{lang_a}和{lang_b}收藏，在这些声音里悄悄重合",
                        "summary": (
                            f"曲库里的 {len(idxs_a)} 首{lang_a}歌与 {len(idxs_b)} 首{lang_b}歌并非各自孤立，"
                            "以下几组跨语种作品在整体听感上几乎贴在一起。"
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
                            "label": "在星图对照语种分布",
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
                        "eyebrow": "曲库边缘",
                        "title": "收藏里最「不合群」的几张唱片",
                        "summary": "在整座曲库的听感版图里，这几首歌离你的主流重心最远——也许是偶然留下的例外，却构成了收藏里最意想不到的边角。",
                        "tracks": out_tracks,
                        "pairs": [],
                        "map": {
                            "mode": "outliers",
                            "highlight_ids": halo_ids,
                            "secondary_ids": core_ids,
                            "pin_ids": [t["id"] for t in out_tracks],
                            "legend": [
                                {"label": "远离重心", "color": "#d44c47"},
                                {"label": "主流核心", "color": "#355bc0"},
                            ],
                        },
                        "action": {
                            "kind": "map",
                            "label": "在星图定位边缘曲目",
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
                        "eyebrow": "跨界线索",
                        "title": f"横跨 {n_fams} 个声音家族的共同音色：{label}",
                        "summary": f"共有 {len(matched_idxs)} 首歌带着清晰的「{label}」，从截然不同的音乐角落里把整份收藏悄悄串了起来。",
                        "tracks": bridge_tracks,
                        "pairs": [],
                        "map": {
                            "mode": "highlight",
                            "highlight_ids": [eng.tracks[i]["id"] for i in matched_idxs],
                            "secondary_ids": [],
                            "pin_ids": [t["id"] for t in bridge_tracks],
                            "legend": [
                                {"label": f"{label} ({len(matched_idxs)} 首)", "color": "#355bc0"},
                            ],
                        },
                        "action": {
                            "kind": "query",
                            "label": f"查看全部 {len(matched_idxs)} 首",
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
            "scope": {"kind": "library", "id": None, "label": "全部曲库", "count": 0},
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
        scope_meta = {"kind": "library", "id": None, "label": "全部曲库", "count": len(pool)}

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
