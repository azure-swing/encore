import { trText, onLanguage, getLanguage } from "./i18n.js";
/**
 * Turn the existing /api/showcase response into a sequence of listening cues.
 * Each part owns exactly one excerpt. Timing is in groups of four beats, with
 * a reading-time floor for quick songs and a ceiling for slow ones.
 */
export const formatCount = (value) => Number(value || 0).toLocaleString(getLanguage());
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
    mood && trText("showcase-score.001", mood.key, mood.pct),
    bpm && trText("showcase-score.002", bpm),
    timbre && trText("showcase-score.003", formatCount(timbre.count), timbre.name),
  ].filter(Boolean);
  return facts.length
    ? trText("showcase-score.sentence", facts.join(trText("showcase-score.listSep")))
    : trText("showcase-score.004", formatCount(data.overview.track_count));
}

let TIMBRE_HINT;
onLanguage(() => { TIMBRE_HINT = {
  prod_dry_intimate: trText("showcase-score.005"),
  inst_grand_piano: trText("showcase-score.006"),
  inst_analog_pad: trText("showcase-score.007"),
  inst_acoustic_guitar: trText("showcase-score.008"),
  inst_nylon_guitar: trText("showcase-score.009"),
  inst_strings_swell: trText("showcase-score.010"),
  inst_brass_section: trText("showcase-score.011"),
  inst_clean_eguitar: trText("showcase-score.012"),
  inst_overdrive_guitar: trText("showcase-score.013"),
  voc_raspy: trText("showcase-score.014"),
  voc_breathy_whisper: trText("showcase-score.015"),
  voc_spoken_word: trText("showcase-score.016"),
  voc_falsetto: trText("showcase-score.017"),
  prod_sidechain: trText("showcase-score.018"),
  prod_wall_of_sound: trText("showcase-score.019"),
  prod_unplugged: trText("showcase-score.020"),
  inst_music_box: trText("showcase-score.021"),
  inst_chiptune_wave: trText("showcase-score.022"),
}; });

function listeningCue(track) {
  const tag = track.top_tags?.find(t => TIMBRE_HINT[t.id]);
  return tag && TIMBRE_HINT[tag.id];
}

function contrastParts(pair) {
  const sameMood = pair.kind === "same_mood_diff_genre";
  const shared = pair.explain?.shared?.find(x => x.kind === "tag")?.label;
  const lines = sameMood ? [trText("showcase-score.023"), trText("showcase-score.024")] : [trText("showcase-score.025"), trText("showcase-score.026")];
  const hints = sameMood
    ? [trText("showcase-score.027"), trText("showcase-score.028")]
    : [trText("showcase-score.029"), trText("showcase-score.030")];
  return [pair.track_a, pair.track_b].map((track, i) => ({
    track, title: lines[i], label: i ? "B" : "A",
    prelude: shared ? trText("showcase-score.031", shared) : sameMood ? trText("showcase-score.032") : trText("showcase-score.033"),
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
    text: TIMBRE_HINT[sound.id] || trText("showcase-score.034"),
  };
  if (prev.language_zh && !prev.language_zh.includes(trText("showcase-score.035")) && next.language_zh?.includes(trText("showcase-score.035"))) {
    return { title: trText("showcase-score.036"), text: trText("showcase-score.037") };
  }
  const mood = shared.find(t => t.id.startsWith("mood_"));
  if (mood) return { title: mood.name, text: trText("showcase-score.038") };
  if (Math.abs(next.energy - prev.energy) >= 0.35) return {
    title: next.energy > prev.energy ? trText("showcase-score.039") : trText("showcase-score.040"),
    text: next.energy > prev.energy ? trText("showcase-score.041")
      : trText("showcase-score.042"),
  };
  if (shared.length) return { title: shared[0].name, text: trText("showcase-score.043") };
  if (next.bpm && prev.bpm && Math.abs(next.bpm - prev.bpm) >= 8) return {
    title: next.bpm > prev.bpm ? trText("showcase-score.044") : trText("showcase-score.045"),
    text: trText("showcase-score.046", Math.round(prev.bpm), Math.round(next.bpm)),
  };
  return { title: trText("showcase-score.047"), text: trText("showcase-score.048") };
}

function bridgeParts(bridge) {
  const steps = bridge?.steps || [];
  const parts = [];
  for (const [i, track] of steps.entries()) {
    let cue;
    if (!i) {
      const end = steps.at(-1).title;
      cue = { title: trText("showcase-score.049"), text: end.length <= 24
        ? trText("showcase-score.050", end, steps.length)
        : trText("showcase-score.051", steps.length) };
    } else if (i === steps.length - 1) {
      cue = { title: trText("showcase-score.052"), text: trText("showcase-score.053") };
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
  const hours = ov.total_hours >= 1 ? trText("library-display.001", formatCount(ov.total_hours))
    : trText("library-display.002", Math.ceil((ov.total_duration_sec || 0) / 60));
  let chapters = [
    chapter("overview", trText("showcase-score.054"), "bloom", [{
      track: opening, number: formatCount(ov.track_count), unit: trText("showcase-score.055"),
      text: trText("showcase-score.057", hours, ov.track_count > 1 ? trText("showcase-score.056") : ""),
    }], { hours }),
  ];

  // Sparse playlists get a shorter performance instead of empty comparison scenes.
  const solo = ov.track_count === 1;
  if (!solo && families.length) {
    const parts = families.slice(0, 3).map((family, i) => ({
      track: family.rep_track, title: family.name.split(" · ").at(-1),
      label: pad(i + 1), short: families.length > 1,
      text: trText("showcase-score.059", formatCount(family.count), family.pct, family.name.includes(" · ") ? trText("showcase-score.058", family.name.split(" · ")[0]) : ""),
    }));
    chapters.push(chapter("genres", trText("showcase-score.060"), "fan", parts, { count: ov.family_count }));
  }
  if (!solo && dom?.rep_track) {
    chapters.push(chapter("climate", trText("library.045"), "tide", [{
      track: dom.rep_track, title: dom.key,
      text: trText("showcase-score.061", formatCount(dom.count), dom.desc, dom.pct),
      share: dom.pct,
    }]));
  }
  if (hottest?.track && darkest?.track && hottest.track.id !== darkest.track.id) {
    chapters.push(chapter("duel", trText("showcase-score.062"), "split", [
      { track: hottest.track, title: trText("showcase-score.063"), label: "A", prelude: trText("showcase-score.064"),
        text: listeningCue(hottest.track) || trText("showcase-score.065") },
      { track: darkest.track, title: trText("showcase-score.066"), label: "B", prelude: trText("showcase-score.067"),
        text: listeningCue(darkest.track) || trText("showcase-score.068") },
    ]));
  }

  const extremes = solo ? [] : data.extremes || [];
  const fast = extremes.find(x => x.kicker === trText("showcase-score.069"))?.track;
  const slow = extremes.find(x => x.kicker === trText("showcase-score.070"))?.track;
  if (slow?.bpm && fast?.bpm && Math.round(slow.bpm) < Math.round(fast.bpm)) {
    const parts = [slow, fast].map((track, i) => ({
      track, label: i ? trText("showcase-score.071") : trText("showcase-score.072"), number: String(Math.round(track.bpm)), unit: "BPM",
      text: trText("showcase-score.075", i ? trText("showcase-score.073") : trText("showcase-score.074"), (240 / track.bpm).toFixed(1)),
    }));
    chapters.push(chapter("extremes", trText("library.020"), "pulse", parts));
  } else if (extremes.length) {
    const field = extremes.filter(x => x.track && ![trText("showcase-score.069"), trText("showcase-score.070")].includes(x.kicker));
    const samples = field.filter((x, i) => field.findIndex(y => y.track.id === x.track.id) === i);
    if (samples.length) chapters.push(chapter("extremes", trText("charts.016"), "strings", samples.slice(0, 2).map((x, i) => ({
      track: x.track, title: x.kicker, label: pad(i + 1), text: x.desc,
    }))));
  }
  if (pair?.track_a && pair.track_b && pair.track_a.id !== pair.track_b.id) {
    chapters.push(chapter("contrasts", trText("showcase-score.076"), "weave", contrastParts(pair)));
  }
  if (outlier?.track && anchor?.track && outlier.track.id !== anchor.track.id) {
    chapters.push(chapter("poles", trText("showcase-score.077"), "orbit", [
      { track: anchor.track, label: trText("showcase-details.064"), title: trText("showcase-score.078"), short: true,
        text: trText("showcase-score.079") },
      { track: outlier.track, label: trText("showcase-score.080"), title: trText("showcase-score.081"),
        prelude: trText("showcase-score.082"), text: listeningCue(outlier.track) || trText("showcase-score.083") },
    ], { points: data.center_and_edge.star_points || [] }));
  }
  const signature = data.obsessions?.signatures?.find(s => s.samples?.length);
  const scene = data.obsessions?.top_scenes?.find(s => s.rep_track);
  if (!solo && signature) {
    const parts = unique(signature.samples).map((track, i) => ({
      track, title: signature.name, label: i ? "B" : "A",
      text: i ? trText("showcase-score.084") :
        TIMBRE_HINT[signature.id] || trText("showcase-score.085", formatCount(signature.count)),
    }));
    chapters.push(chapter("obsessions", trText("showcase-score.086"), "strings", parts, { signature }));
  } else if (!solo && scene) {
    chapters.push(chapter("obsessions", trText("sound-filters.008"), "strings", [{
      track: scene.rep_track, title: scene.name, text: trText("showcase-score.087"),
    }]));
  }
  const compact = ov.track_count < 8;
  if (compact && opening) chapters = compactChapters(chapters);
  const [title, texture] = String(ov.persona_title || trText("index.012")).split(" · ");
  const recap = {
    recap: true, title, texture, art: "coda",
    stats: [trText("showcase-score.088", formatCount(ov.track_count)), trText("showcase-score.089", formatCount(ov.family_count)),
      ov.median_bpm ? trText("showcase-score.002", ov.median_bpm) : hours],
  };
  chapters.push(chapter("finale", trText("showcase-score.090"), "coda", [recap]));
  return chapters;
}

// /more uses the same transport and artwork as the main performance.
function buildEncore(card) {
  let parts;
  let art;
  if (card.kind === "contrast_pair" && card.track_a && card.track_b) {
    parts = [card.track_a, card.track_b].map((track, i) => ({
      track, label: i ? "B" : "A", title: card.kicker?.split(" · ").at(-1) || trText("showcase-score.076"),
      text: card.subtitle,
    }));
    art = "weave";
  } else if (card.kind === "gem_spotlight" && card.track) {
    // Rare tags also include genres and production techniques.
    const tag = card.tag_name || card.kicker?.match(/[\u300c"\u00ab\u201e]\s*(.+?)\s*[\u300d"\u00bb\u201c]/)?.[1];
    parts = [{ track: card.track, title: tag || trText("showcase-score.091"), text: card.subtitle, label: "01" },
      ...(card.companions || []).map((c, i) => ({ track: c.track, title: trText("showcase-score.092"), label: pad(i + 2),
        text: c.reason || trText("showcase-score.093", card.track.title) }))];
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
    ["gem_spotlight", trText("showcase-score.094"), trText("showcase-score.095")],
    ["obsessions", trText("showcase-score.096"), trText("showcase-score.097")],
    ["contrast_pair", trText("showcase-score.098"), trText("showcase-score.099")],
    ["poles", trText("showcase-score.100"), trText("showcase-score.101")],
    ["mini_bridge", trText("showcase-score.102"), trText("showcase-score.103")],
  ].map(([id, name, hint]) => ({ id, name, hint, groups: [], selected: 0 }));
  const [, arrangements, pairs, edge, bridge] = topics;
  for (const signature of data.obsessions?.signatures || []) {
    const parts = unique(signature.samples || []).map((track, i) => ({
      track, title: signature.name, label: pad(i + 1),
      text: i ? trText("showcase-score.104", track.title) :
        TIMBRE_HINT[signature.id] || trText("showcase-score.105", formatCount(signature.count), signature.name),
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
      { track: anchor.track, label: trText("showcase-details.064"), title: trText("showcase-score.106"), text: trText("showcase-score.107") },
      { track: outlier.track, label: trText("showcase-score.080"), title: trText("showcase-score.108"), text: listeningCue(outlier.track) || trText("showcase-score.109") },
    ], { points: star_points || [] }));
  }
  if (data.bridge?.steps?.length >= 2) {
    const steps = data.bridge.steps;
    bridge.groups.push(buildEncore({
      kind: bridge.id, bridge: data.bridge, kicker: bridge.name,
      title: trText("showcase-score.110", steps[0].title, steps.at(-1).title), subtitle: trText("showcase-score.111", steps.length),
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
