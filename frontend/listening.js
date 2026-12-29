// Relative tempo on a shared axis. Missing measurements sit at the midline and
// have no numerical label. Keep small differences small on near-constant routes.
export function routePoints(steps) {
  const tempos = steps.map(t => t.bpm).filter(v => Number.isFinite(v) && v > 0);
  const hi = tempos.length ? Math.max(...tempos) : 0;
  const lo = tempos.length ? Math.min(...tempos) : 0;
  const span = Math.max(40, hi - lo);
  const n = steps.length;
  const pad = n >= 2 ? 0.72 : 0.5;
  const total = n + (pad - 0.5) * 2;
  return steps.map((track, index) => {
    const bpm = Number.isFinite(track.bpm) && track.bpm > 0 ? track.bpm : null;
    const u = total > 0 ? (index + pad) / total : 0.5;
    return {
      u,
      x: u * 1000,
      y: bpm == null ? 50 : 50 + 44 * ((hi + lo) / 2 - bpm) / span,
      bpm,
    };
  });
}

export function connection(a, b) {
  const dx = (b.x - a.x) * 0.46;
  return `M${a.x} ${a.y} C${a.x + dx} ${a.y} ${b.x - dx} ${b.y} ${b.x} ${b.y}`;
}

const HEAR = {
  energy_intensity: ["冲劲更强了", "力度收了下来"],
  emotional_valence: ["情绪更明朗", "情绪更低沉"],
  danceability_groove: ["律动更突出", "律动更舒缓"],
  electronic_ratio: ["电子合成的比重更大", "电子合成的比重更小"],
  melodic_prominence: ["旋律更抢耳", "旋律退到了后面"],
};

export function listeningCue(explain = {}) {
  const shared = explain.shared || [];
  const anchor = shared.find(s => s.kind === "tag" && s.rare && s.label)
    || shared.find(s => s.kind === "tag" && s.label)
    || shared.find(s => s.kind === "score" && s.label);
  const common = anchor?.label || explain.short_reason || "相邻的声音";
  const score = (explain.comparison || [])
    .filter(c => Number.isFinite(c.a) && Number.isFinite(c.b) && HEAR[c.id])
    .sort((x, y) => Math.abs(y.a - y.b) - Math.abs(x.a - x.b))[0];
  const change = score && Math.abs(score.a - score.b) >= .35 ? score : null;
  const cue = change && anchor
    ? `两首都有「${common}」。从 A 切到 B，${HEAR[change.id][change.b > change.a ? 0 : 1]}。`
    : explain.summary || explain.short_reason || "切换试听两首歌。";
  return { common, change, cue };
}
