/**
 * Turn the existing /api/showcase response into a sequence of listening cues.
 * Each part owns exactly one excerpt. Timing is in groups of four beats, with
 * a reading-time floor for quick songs and a ceiling for slow ones.
 */
export const formatCount = (value) => Number(value || 0).toLocaleString("zh-CN");
export const pad = (value) => String(value).padStart(2, "0");

export function excerptSeconds(track, short = false) {
  const bpm = Number(track?.bpm);
  const target = short ? 6 : 9;
  const bar = 240 / (bpm >= 45 && bpm <= 230 ? bpm : 120);
  const time = Math.max(1, Math.round(target / bar)) * bar;
  return Math.max(target - 1.5, Math.min(target + 2, time));
}

function unique(tracks) {
  const seen = new Set();
  return tracks.filter(t => t?.id && !seen.has(t.id) && seen.add(t.id));
}

// Describe the selected tracks without inferring a listening history.
export function collectionSummary(data) {
  const mood = data.mood_climate?.dominant_quad;
  const bpm = data.overview.median_bpm;
  const timbre = data.obsessions?.signatures?.[0];
  const facts = [
    mood && `「${mood.key}」占 ${mood.pct}%`,
    bpm && `中位速度 ${bpm} BPM`,
    timbre && `${formatCount(timbre.count)} 首歌带有「${timbre.name}」`,
  ].filter(Boolean);
  return facts.length ? facts.join("，") + "。" : `共 ${formatCount(data.overview.track_count)} 首歌。`;
}

const TIMBRE_HINT = {
  prod_dry_intimate: "听听人声离你有多近，尾音有没有在房间里散开。",
  inst_grand_piano: "从琴键落下的那一瞬，听到最后一点余音。",
  inst_analog_pad: "把注意力放到旋律背后，听铺开的长音如何起伏。",
  inst_acoustic_guitar: "听钢弦被拨响的那一下。亮亮的音头过后，还有多少余音？",
  inst_nylon_guitar: "听听尼龙弦圆润的音头，手指换弦时有没有细小的摩擦声？",
  inst_strings_swell: "听弦乐从旋律背后慢慢升起来，哪一刻盖过了其他声音？",
  inst_brass_section: "留心铜管一起吹响的瞬间，它在跟着主旋律走，还是在回应它？",
  inst_clean_eguitar: "听拨弦时清亮的音头，再听它慢慢淡下去。",
  inst_overdrive_guitar: "留意电吉他边缘的毛刺。音符拉长后，能听到几层声音？",
  voc_raspy: "听一听嗓音里粗粝的颗粒，尤其是每一句快要唱完的时候。",
  voc_breathy_whisper: "靠近一点，分辨气息和真正唱出音高的部分。",
  voc_spoken_word: "听人说话时停顿的地方。哪几个字刚好落在鼓点上？",
  voc_falsetto: "在人声往高处走的时候，听一听音色有没有变轻。",
  prod_sidechain: "跟着底鼓听一遍，留意其他声音怎样让出空间。",
  prod_wall_of_sound: "听一层层叠起来的声音，还能把最初那条旋律单独听出来吗？",
  prod_unplugged: "听听乐器自然的起音和收尾，留意每个音之间的空隙。",
  inst_music_box: "找一找那些像八音盒或钢片琴一样清脆的高音。",
  inst_chiptune_wave: "听听旋律里一颗一颗、像老游戏机发出的电子音。",
};

function listeningCue(track) {
  const tag = track.top_tags?.find(t => TIMBRE_HINT[t.id]);
  return tag && TIMBRE_HINT[tag.id];
}

function contrastParts(pair) {
  const sameMood = pair.kind === "same_mood_diff_genre";
  const shared = pair.explain?.shared?.find(x => x.kind === "tag")?.label;
  const lines = sameMood ? ["记住这感觉", "曲风变了"] : ["先听伴奏", "情绪变了"];
  const hints = sameMood
    ? ["听完这段，给它的情绪找一个词。", "换了一套配器，你还会用刚才那个词吗？"]
    : ["记住伴奏里最显眼的一件乐器。", "伴奏里有熟悉的声音，情绪却走向了另一端。"];
  return [pair.track_a, pair.track_b].map((track, i) => ({
    track, title: lines[i], label: i ? "B" : "A",
    prelude: shared ? `两首歌都有「${shared}」` : sameMood ? "不同曲风，相近情绪" : "相似曲风，两种情绪",
    text: listeningCue(track) || hints[i],
  }));
}

// Let the listener follow one audible link at each stop, even on versions
// of the viewer that do not return an explanation for each bridge edge.
function linkCue(prev, next, lastTitle) {
  const terms = t => [...(t.top_tags || []), ...(t.top_moods || [])];
  const before = new Set(terms(prev).map(t => t.id));
  const shared = terms(next).filter(t => before.has(t.id) && t.name !== lastTitle);
  const sound = shared.find(t => /^(inst|prod|voc)_/.test(t.id));
  if (sound) return {
    title: sound.name,
    text: TIMBRE_HINT[sound.id] || "听听刚才那首歌里的这个细节，在这里又出现在哪里。",
  };
  if (prev.language_zh && !prev.language_zh.includes("无词") && next.language_zh?.includes("无词")) {
    return { title: "歌声退场", text: "从有歌词到无词，听听这一次是谁接过了旋律。" };
  }
  const mood = shared.find(t => t.id.startsWith("mood_"));
  if (mood) return { title: mood.name, text: "换了首歌，刚才的情绪有没有跟过来？" };
  if (Math.abs(next.energy - prev.energy) >= 0.35) return {
    title: next.energy > prev.energy ? "能量上扬" : "缓了下来",
    text: next.energy > prev.energy ? "让声音更有冲劲的，是更重的鼓点，还是更密的伴奏？"
      : "哪件乐器先退到了后面？留意旋律周围多出来的空间。",
  };
  if (shared.length) return { title: shared[0].name, text: "相邻两首都有这个特征。试着听出它们各自的处理。" };
  if (next.bpm && prev.bpm && Math.abs(next.bpm - prev.bpm) >= 8) return {
    title: next.bpm > prev.bpm ? "加快脚步" : "放慢脚步",
    text: `从 ${Math.round(prev.bpm)} 到 ${Math.round(next.bpm)} BPM。用刚才的速度打拍子，还跟得上吗？`,
  };
  return { title: "接过旋律", text: "上一首刚刚淡去。哪种声音让这两首连在了一起？" };
}

function bridgeParts(bridge) {
  const steps = bridge?.steps || [];
  const parts = [];
  for (const [i, track] of steps.entries()) {
    let cue;
    if (!i) {
      const end = steps.at(-1).title;
      cue = { title: "从这里出发", text: end.length <= 24
        ? `终点是《${end}》。听听这 ${steps.length} 首歌怎样一步步靠近它。`
        : `把相隔很远的两种声音连起来。这趟旅程，一共 ${steps.length} 首歌。` };
    } else if (i === steps.length - 1) {
      cue = { title: "抵达另一端", text: "回想起点，你能听出曲风是在哪一首悄悄转向的吗？" };
    } else cue = linkCue(steps[i - 1], track, parts.at(-1).title);
    parts.push({ track, label: pad(i + 1), short: steps.length > 3, ...cue });
  }
  return parts;
}

function chapter(id, name, art, parts, extra = {}) {
  return { id, name, art, parts, ...extra };
}

// With a handful of tracks, several independent statistics often select
// exactly the same excerpt. Keep only chapters that introduce a new voice.
function compactChapters(chapters) {
  const intro = chapters[0];
  const opening = intro.parts[0].track;
  const heard = new Set([opening.id]);
  const result = [intro];
  for (const ch of chapters.slice(1)) {
    if (ch.parts[0].track.id === result.at(-1).parts.at(-1).track.id) continue;
    if (ch.parts.every(p => heard.has(p.track.id))) continue;
    result.push(ch);
    for (const part of ch.parts) heard.add(part.track.id);
  }
  if (heard.size === 1) {
    const other = chapters.flatMap(ch => ch.parts).find(p => p.track.id !== opening.id);
    if (other) {
      intro.parts[0].label = "A";
      intro.parts.push({ track: other.track, label: "B", ...linkCue(opening, other.track) });
    }
  }
  return result;
}

export function buildChapters(data) {
  const ov = data.overview;
  const families = data.genres?.top_families?.filter(f => f.rep_track) || [];
  const dom = data.mood_climate?.dominant_quad;
  const { hottest, darkest } = data.duel || {};
  const { anchor, outlier } = data.center_and_edge || {};
  const contrasts = data.contrasts || {};
  const pair = contrasts.same_mood_diff_genre || contrasts.same_genre_diff_mood;
  const opening = ov.bgm_track || anchor?.track || data.highlight_tracks?.[0];
  const hours = ov.total_hours >= 1 ? `${formatCount(ov.total_hours)} 小时`
    : `${Math.ceil((ov.total_duration_sec || 0) / 60)} 分钟`;
  let chapters = [
    chapter("overview", "序曲", "bloom", [{
      track: opening, number: formatCount(ov.track_count), unit: "首歌",
      text: `从头听到尾，要 ${hours}。${ov.track_count > 1 ? "先从最能代表这份收藏的一首听起。" : ""}`,
    }], { hours }),
  ];

  // Sparse playlists get a shorter performance instead of empty comparison scenes.
  const solo = ov.track_count === 1;
  if (!solo && families.length) {
    const parts = families.slice(0, 3).map((family, i) => ({
      track: family.rep_track, title: family.name.split(" · ").at(-1),
      label: pad(i + 1), short: families.length > 1,
      text: `${formatCount(family.count)} 首歌，占这份收藏的 ${family.pct}%。${family.name.includes(" · ") ? `这一组的关键词是「${family.name.split(" · ")[0]}」。` : ""}`,
    }));
    chapters.push(chapter("genres", "曲风", "fan", parts, { count: ov.family_count }));
  }
  if (!solo && dom?.rep_track) {
    chapters.push(chapter("climate", "情绪", "tide", [{
      track: dom.rep_track, title: dom.key,
      text: `${formatCount(dom.count)} 首歌落在「${dom.desc}」这一侧，占这份收藏的 ${dom.pct}%。`,
      share: dom.pct,
    }]));
  }
  if (hottest?.track && darkest?.track && hottest.track.id !== darkest.track.id) {
    chapters.push(chapter("duel", "两极", "split", [
      { track: hottest.track, title: "再亮一点", label: "A", prelude: "能量与明朗度综合最高",
        text: listeningCue(hottest.track) || "先听最热烈的一首。留意旋律和节奏是怎样一起把情绪推高的。" },
      { track: darkest.track, title: "沉下来", label: "B", prelude: "明朗度最低的一端",
        text: listeningCue(darkest.track) || "换到另一端。听听刚才那股冲劲，变成了什么。" },
    ]));
  }

  const extremes = solo ? [] : data.extremes || [];
  const fast = extremes.find(x => x.kicker === "心跳最快")?.track;
  const slow = extremes.find(x => x.kicker === "心跳最缓")?.track;
  if (slow?.bpm && fast?.bpm && Math.round(slow.bpm) < Math.round(fast.bpm)) {
    const parts = [slow, fast].map((track, i) => ({
      track, label: i ? "最快" : "最慢", number: String(Math.round(track.bpm)), unit: "BPM",
      text: `${i ? "同样数四拍，这次只需" : "跟着最慢的一首数四拍，大约要"} ${(240 / track.bpm).toFixed(1)} 秒。`,
    }));
    chapters.push(chapter("extremes", "速度", "pulse", parts));
  } else if (extremes.length) {
    const field = extremes.filter(x => x.track && !["心跳最快", "心跳最缓"].includes(x.kicker));
    const samples = field.filter((x, i) => field.findIndex(y => y.track.id === x.track.id) === i);
    if (samples.length) chapters.push(chapter("extremes", "声场", "strings", samples.slice(0, 2).map((x, i) => ({
      track: x.track, title: x.kicker, label: pad(i + 1), text: x.desc,
    }))));
  }
  if (pair?.track_a && pair.track_b && pair.track_a.id !== pair.track_b.id) {
    chapters.push(chapter("contrasts", "反差", "weave", contrastParts(pair)));
  }
  if (outlier?.track && anchor?.track && outlier.track.id !== anchor.track.id) {
    chapters.push(chapter("poles", "中心与边缘", "orbit", [
      { track: anchor.track, label: "中心", title: "回到原点", short: true,
        text: "还记得开场的这首吗？它的声音特征最接近这份收藏的平均值。" },
      { track: outlier.track, label: "边缘", title: "离群的一首",
        prelude: "离听感中心最远", text: listeningCue(outlier.track) || "听听它和开场那首，究竟差在哪儿。" },
    ], { points: data.center_and_edge.star_points || [] }));
  }
  const signature = data.obsessions?.signatures?.find(s => s.samples?.length);
  const scene = data.obsessions?.top_scenes?.find(s => s.rep_track);
  if (!solo && signature) {
    const parts = unique(signature.samples).map((track, i) => ({
      track, title: signature.name, label: i ? "B" : "A",
      text: i ? "换一首歌，再找一次刚才听到的细节。" :
        TIMBRE_HINT[signature.id] || `有 ${formatCount(signature.count)} 首歌带有这个特征。听听它藏在旋律里，还是伴奏里。`,
    }));
    chapters.push(chapter("obsessions", "音色", "strings", parts, { signature }));
  } else if (!solo && scene) {
    chapters.push(chapter("obsessions", "场景", "strings", [{
      track: scene.rep_track, title: scene.name, text: "闭上眼睛，这些声音会把你带到哪里？",
    }]));
  }
  const compact = ov.track_count < 8;
  if (compact && opening) chapters = compactChapters(chapters);
  const [title, texture] = String(ov.persona_title || "声音年鉴").split(" · ");
  const recap = {
    recap: true, title, texture, art: "coda",
    stats: [`${formatCount(ov.track_count)} 首歌`, `${formatCount(ov.family_count)} 个声音家族`,
      ov.median_bpm ? `中位速度 ${ov.median_bpm} BPM` : hours],
  };
  chapters.push(chapter("finale", "自由探索", "coda", [recap]));
  return chapters;
}

// /more uses the same transport and artwork as the main performance.
export function buildEncore(card) {
  let parts;
  let art;
  if (card.kind === "contrast_pair" && card.track_a && card.track_b) {
    parts = [card.track_a, card.track_b].map((track, i) => ({
      track, label: i ? "B" : "A", title: card.kicker?.split(" · ").at(-1) || "反差",
      text: card.subtitle,
    }));
    art = "weave";
  } else if (card.kind === "gem_spotlight" && card.track) {
    // Rare tags also include genres and production techniques.
    const tag = card.kicker?.match(/「(.+?)」/)?.[1];
    parts = [{ track: card.track, title: tag || "少见的声音", text: card.subtitle, label: "01" },
      ...(card.companions || []).map((c, i) => ({ track: c.track, title: "相近的声音", label: pad(i + 2),
        text: c.reason || `这首和《${card.track.title}》有什么相似之处？` }))];
    art = "strings";
  } else if (card.kind === "mini_bridge" && card.bridge?.steps?.length >= 2) {
    parts = bridgeParts(card.bridge);
    art = "bridge";
  } else return null;
  return chapter(card.kind, card.kicker || card.title, art, parts, { card });
}

// Each choice has its own examples. Only the parts of a single example
// are played in sequence. A bridge never extends the narrated timeline.
export function buildTopics(data) {
  if (data.overview.track_count < 2) return [];
  const topics = [
    ["gem_spotlight", "深藏的好歌", "收藏里少见的声音"],
    ["obsessions", "编曲的细节", "听听旋律背后"],
    ["contrast_pair", "意外的相似", "两首歌的共同点"],
    ["poles", "风格的边界", "从中心到最远处"],
    ["mini_bridge", "音乐的桥梁", "沿途听见曲风转弯"],
  ].map(([id, name, hint]) => ({ id, name, hint, groups: [], selected: 0 }));
  const [, arrangements, pairs, edge, bridge] = topics;
  for (const signature of data.obsessions?.signatures || []) {
    const parts = unique(signature.samples || []).map((track, i) => ({
      track, title: signature.name, label: pad(i + 1),
      text: i ? `在《${track.title}》里，这种声音更靠前，还是藏在伴奏里？` :
        TIMBRE_HINT[signature.id] || `这份收藏里有 ${formatCount(signature.count)} 首歌带有「${signature.name}」。`,
    }));
    if (parts.length) arrangements.groups.push(chapter("obsessions", arrangements.name, "strings", parts, { signature }));
  }
  // Start with a different example from the one featured in the main story.
  if (arrangements.groups.length > 1) arrangements.groups.push(arrangements.groups.shift());
  for (const pair of Object.values(data.contrasts || {}).reverse()) {
    if (pair?.track_a && pair.track_b && pair.track_a.id !== pair.track_b.id) {
      pairs.groups.push(chapter("contrasts", pairs.name, "weave", contrastParts(pair)));
    }
  }
  const { anchor, outlier, star_points } = data.center_and_edge || {};
  if (anchor?.track && outlier?.track && anchor.track.id !== outlier.track.id) {
    edge.groups.push(chapter("poles", edge.name, "orbit", [
      { track: anchor.track, label: "中心", title: "听感的中心", text: "这首歌最接近整份收藏的平均听感。记住它的音色和节奏。" },
      { track: outlier.track, label: "边缘", title: "最远的一首", text: listeningCue(outlier.track) || "离开熟悉的声音，最先变的是节奏、人声，还是配器？" },
    ], { points: star_points || [] }));
  }
  if (data.bridge?.steps?.length >= 2) {
    const steps = data.bridge.steps;
    bridge.groups.push(buildEncore({
      kind: bridge.id, bridge: data.bridge, kicker: bridge.name,
      title: `从《${steps[0].title}》到《${steps.at(-1).title}》`, subtitle: `沿途共 ${steps.length} 站`,
    }));
  }
  return topics;
}

export function addTopicExamples(topics, cards) {
  for (const card of cards) {
    const topic = topics.find(t => t.id === card.kind);
    const group = topic && buildEncore(card);
    if (!group) continue;
    const ids = group.parts.map(p => p.track.id).join(",");
    if (topic.groups.some(g => g.parts.map(p => p.track.id).join(",") === ids)) continue;
    topic.groups.push(group);
  }
}
