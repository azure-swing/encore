import { trText } from "./i18n.js";
/**
 * Screen-printed motion graphics for the almanac. Every drawing shares the
 * same set of Bézier strips, including the transition from polar to linear
 * forms. The record sleeves move on their own plane above the ink.
 */
const TAU = Math.PI * 2;
const { sin, cos, min, max } = Math;
const mix = (x, y, t) => x + (y - x) * t;
const clamp = (x) => min(1, max(0, x));
function smooth(x) {
  const t = clamp(x);
  return t * t * (3 - 2 * t);
}

// Paper, type, primary ink, secondary ink, accent.
const PAINTS = {
  cover:   ["#2824c7", "#fff9e9", "#dcff53", "#8d85ff", "#ff967a"],
  bloom:   ["#212079", "#fff9ef", "#a59aff", "#f58a89", "#dcff53"],
  fan:     ["#d9f765", "#172f27", "#117653", "#fb773f", "#fff8e1"],
  tide:    ["#ffb842", "#451a28", "#ed402f", "#642855", "#fff5b3"],
  cool:    ["#b3e6ff", "#142753", "#2757ba", "#7b6cde", "#fff8ce"],
  split:   ["#f84227", "#210f20", "#ffbfca", "#541d62", "#fbf06b"],
  night:   ["#25173d", "#ffdccf", "#9974e4", "#f56668", "#fff6cb"],
  pulse:   ["#121b21", "#e0ff72", "#b7f862", "#437a68", "#ff8666"],
  fast:    ["#eeff68", "#141925", "#171c35", "#ff5233", "#f96d9e"],
  weave:   ["#fac7dd", "#4e1839", "#9b205a", "#ef5b33", "#fffad9"],
  orbit:   ["#111739", "#e1e8ff", "#5c75eb", "#849fff", "#faff85"],
  strings: ["#104741", "#feffdc", "#88edd6", "#22a786", "#faff80"],
  bridge:  ["#f9dcaa", "#241747", "#6843bc", "#d95228", "#fffad9"],
  coda:    ["#171439", "#fff8da", "#ff9489", "#8375f8", "#dfff68"],
};

export function scenePaint(art, part, index) {
  if (art === "split" && index === 1) return PAINTS.night;
  if (art === "pulse" && index === 1) return PAINTS.fast;
  if (art === "tide" && [trText("library.117"), trText("palette.005"), trText("library.118")].includes(part.title)) return PAINTS.cool;
  return PAINTS[art];
}

const STRIPS = 48;

// The old ink dissolves through the new ink while the paper changes colour.
export function ink(from, to, amount) {
  if (from === to || amount >= 1) return to;
  if (amount <= 0) return from;
  const a = parseInt(from.slice(1), 16);
  const b = parseInt(to.slice(1), 16);
  const channel = shift => Math.round(mix((a >> shift) & 255, (b >> shift) & 255, amount));
  const rgb = (channel(16) << 16) | (channel(8) << 8) | channel(0);
  return "#" + rgb.toString(16).padStart(6, "0");
}

function colourIndex({ art, part }, i) {
  if (art === "split") return i < STRIPS / 2 ? 2 : 3;
  if (art === "tide") return i / STRIPS < (part.share || 0) / 100 ? 3 : 2;
  if (art === "pulse") return i % 4 === 0 ? 3 : 2;
  return i >= 29 && i < 39 ? 3 : 2;
}

// A strip boundary is one cubic, from the inside of the record outwards.
// Its neighbour forms the opposite edge. Both deform with the same clock.
function strand(art, u, clock, kick, intensity, index) {
  const a = u * TAU;
  const t = clock * 0.32;
  const k = 1 + 0.035 * kick;
  const wave = sin(a * 3 + t * 2);
  if (art === "strings") {
    const y = (u - 0.5) * 800;
    const bend = 295 + 85 * sin(t * 3) + 140 * intensity;
    return [-476, y * 0.42 - 90, -120, y * 1.8 + bend,
      65, y * -1.9 - bend, 480, y * 0.8 + 74];
  }
  if (art === "tide") {
    const b = (u - 0.5) * Math.PI;
    const r = cos(b) * 460;
    const y = sin(b) * 440;
    const curl = (0.6 * sin(4 * t + b) + 0.14 + 0.25 * intensity) * r;
    return [-r, y, -0.4 * r, y - curl + 60 * cos(b), r * 0.44, y + curl, r, y];
  }
  if (art === "weave") {
    const spin = a + t * 0.6;
    const x = cos(spin);
    const y = sin(spin);
    const bow = 480 + kick * 25 + 112 * intensity;
    return [-248 + x * 196, y * 190 - 83, -30 + 130 * x, bow + 100 * y,
      20 - 140 * x, -bow - 140 * y, 244 - 202 * x, y * 182 + 83];
  }
  if (art === "bridge") {
    const y = u * 640 - 320;
    return [-456 + u * 105, 230 + y * 0.56, -175, -510 + y * 0.6 + 80 * sin(t * 3) - 100 * intensity,
      95, 470 + y * 0.8 + 100 * intensity, 368 + u * 98, -220 + y * 0.52];
  }
  const phi = a + t * (art === "pulse" ? 0.07 : 0.39);
  let inner = 120;
  let outer = (436 + 45 * sin(3 * phi - t) + 26 * sin(6 * phi + t)) * k;
  let turn = 1.26 + 0.12 * sin(t * 1.7) + 0.11 * intensity;
  if (art === "bloom") {
    outer = k * (342 + 76 * sin(7 * phi - t * 2) + 25 * wave + 68 * intensity);
    turn = 0.62 + 0.25 * sin(t * 2);
  } else if (art === "fan") {
    outer = 345 + 85 * sin(4 * phi + 2 * t) + 35 * kick + 58 * intensity;
    inner = 62;
    turn = -0.96;
  } else if (art === "pulse") {
    inner = 206 + 28 * kick;
    outer = 329 + 26 * wave + 58 * sin(9 * a - t * 5) + 82 * intensity + 27 * kick;
    turn = 0;
  } else if (art === "split") {
    outer = (416 + intensity * 55) * k;
    inner = 60;
    turn = (index ? -1 : 1) * (1.72 + 0.28 * sin(t));
  } else if (art === "orbit") {
    inner = 373;
    outer = 385 + 29 * intensity + 10 * wave;
    turn = 0.08;
  }
  const r1 = mix(inner, outer, 0.43);
  const r2 = mix(inner, outer, 0.86);
  return [inner * cos(phi), inner * sin(phi),
    r1 * cos(phi + turn * 0.24), r1 * sin(phi + turn * 0.24),
    r2 * cos(phi + turn * 0.66), r2 * sin(phi + turn * 0.66),
    outer * cos(phi + turn), outer * sin(phi + turn)];
}

function disc(ctx, x, y, r, fill) {
  ctx.fillStyle = fill;
  ctx.beginPath();
  ctx.arc(x, y, r, 0, TAU);
  ctx.fill();
}

function spark(ctx, x, y, radius, turn, ink) {
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(turn);
  ctx.fillStyle = ink;
  ctx.beginPath();
  ctx.moveTo(0, -radius);
  for (let i = 0; i < 4; i++) {
    ctx.quadraticCurveTo(0, 0, radius, 0);
    ctx.rotate(Math.PI / 2);
  }
  ctx.fill();
  ctx.restore();
}

// Rasterize the conic sheen and grooves once on a small CPU canvas. Drawing
// the gradient directly on the live surface can stall the GPU for hundreds
// of milliseconds on the first translucent and the first opaque frame.
let vinylFace;
function createVinylFace() {
  const face = document.createElement("canvas");
  face.width = face.height = 672;
  const ctx = face.getContext("2d", { willReadFrequently: true });
  const radius = 224;
  ctx.setTransform(1.5, 0, 0, 1.5, face.width / 2, face.height / 2);
  disc(ctx, 0, 0, radius, "#11121d");
  const sheen = ctx.createConicGradient(0, 0, 0);
  ["#12131c", "#39394a", "#171522", "#141419", "#444554", "#191827", "#12131c"]
    .forEach((color, i) => sheen.addColorStop(i / 6, color));
  disc(ctx, 0, 0, radius - 5, sheen);
  ctx.strokeStyle = "#06061592";
  ctx.lineWidth = 1.4;
  ctx.beginPath();
  for (let r = radius * 0.39; r < radius - 7; r += 4.2) {
    ctx.moveTo(r, 0);
    ctx.arc(0, 0, r, 0, TAU);
  }
  ctx.stroke();
  return face;
}

function record(ctx, x, y, radius, turn, paint) {
  vinylFace ??= createVinylFace();
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(turn);
  ctx.drawImage(vinylFace, -radius, -radius, radius * 2, radius * 2);
  disc(ctx, 0, 0, radius * 0.34, paint[4]);
  ctx.fillStyle = "#1c1727";
  ctx.fillRect(-radius * 0.16, -radius * 0.22, radius * 0.32, 6);
  disc(ctx, 0, 0, 10, "#161826");
  disc(ctx, 0, 0, 6, paint[0]);
  ctx.restore();
}

function sleeves(scene) {
  const { art, chapter, index, part } = scene;
  // Normalized artwork coordinates [track, x, y, edge, inclination].
  const tr = part.track;
  const others = chapter.parts.filter(p => p.track && p.track.id !== tr?.id);
  switch (art) {
    case "cover": return [[tr, -78, 30, 423, -0.18]];
    case "bloom": return [[tr, 0, 0, 391, 0.09]];
    case "fan":
      return [...others.map((p, i) => [p.track, i ? 192 : -192, 4, 300, i ? 0.38 : -0.38]),
        [tr, 0, -21, 357, -0.04]];
    case "tide": return [[tr, -5, -32, 338, -0.14]];
    case "split":
    case "weave": {
      const side = index ? 1 : -1;
      return [[others[0]?.track, -203 * side, -68 * side, 244, -side * 0.2],
        [tr, 122 * side, 64 * side, 356, side * 0.13]];
    }
    case "pulse": return [[tr, 0, 0, 315, index ? 0.2 : -0.16]];
    case "orbit":
      return chapter.parts.map((p, i) => [p.track, p.track.x * 392, -p.track.y * 392,
        i === index ? 242 : 104, i ? 0.14 : -0.09])
        .sort((a, b) => a[3] - b[3]);
    case "bridge":
      return chapter.parts.flatMap((p, i) => {
        const n = i - index;
        return !p.track || Math.abs(n) > 2 ? [] : [[p.track, n * 172, -n * 66 + Math.abs(n) * 28,
          n ? 240 - Math.abs(n) * 39 : 315, (n - 0.5) * 0.14]];
      }).sort((a, b) => a[3] - b[3]);
    case "coda": return [];
    default: return [[tr, 0, 0, 366, 0.11]];
  }
}

// Sleeves occupy 40% of the 1080-unit square before scaling. Percentage
// translations keep both endpoints aligned with the print on resize.
const SLEEVE_EDGE = 1080 * 0.4;
const SLIDE_EASE = "cubic-bezier(.38, 0, .22, 1)";

function keyframe([x, y, edge, angle, opacity]) {
  const dx = x * 100 / SLEEVE_EDGE;
  const dy = y * 100 / SLEEVE_EDGE;
  return {
    transform: `translate(${dx}%, ${dy}%) rotate(${angle}rad) scale(${edge / SLEEVE_EDGE})`,
    opacity,
  };
}

function currentPose(layer) {
  const { motion, from, to } = layer;
  if (!motion) return to;
  // Timing progress already includes the Bézier easing. Sample it only
  // when interrupted, without reading layout or decomposing a CSS matrix.
  const p = motion.effect.getComputedTiming().progress ?? (motion.pending ? 0 : 1);
  return from.map((v, i) => mix(v, to[i], p));
}

function newSleeve(stack, track) {
  const node = stack.ownerDocument.createElement("span");
  node.className = "al-sleeve";
  node.title = `${track.title} · ${track.artist}`;
  node.dataset.sleeve = track.id;
  if (track.cover_url) {
    const img = new Image();
    img.alt = "";
    img.decoding = "async";
    img.onerror = () => img.remove();
    img.src = track.cover_url;
    node.append(img);
  }
  stack.append(node);
  return { node, id: track.id };
}

// The browser composites each sleeve independently of the audio canvas.
// Only a scene change creates keyframes, never a beat or a drawing frame.
export class SleeveLayer {
  constructor(stack) {
    this.stack = stack;
    this.layers = new Map();
    stack.parentElement.style.setProperty("--slide-ease", SLIDE_EASE);
  }

  show(layout, direction, duration, origin = null) {
    this.stack.parentElement.style.setProperty("--slide-time", `${duration}ms`);
    const next = new Map();
    // Translate a clicked orbit cover into the print's own coordinate space.
    const bounds = origin && this.stack.getBoundingClientRect();
    const scale = bounds?.width ? 1080 / bounds.width : 0;
    for (const [track, x, y, edge, angle] of layout) {
      if (!track) continue;
      const layer = this.layers.get(track.id) || newSleeve(this.stack, track);
      let from = layer.to ? currentPose(layer) : [x + direction * 118, y, edge * 0.86, angle, 0];
      if (scale) {
        const cx = (origin.left + origin.width / 2 - bounds.left) * scale - 540;
        const cy = (origin.top + origin.height / 2 - bounds.top) * scale - 540;
        from = [cx, cy, origin.width * scale, angle, edge >= 300 ? 1 : 0];
      }
      const to = [x, y, edge, angle, 1];
      layer.node.style.zIndex = Math.round(edge);
      this._slide(layer, from, to, duration);
      next.set(track.id, layer);
    }
    for (const [id, layer] of this.layers) {
      if (next.has(id)) continue;
      const from = currentPose(layer);
      const [x, y, edge, angle, opacity] = from;
      if (!duration || opacity < 0.001) {
        layer.motion?.cancel();
        layer.node.remove();
        continue;
      }
      // Let an existing exit finish. Repeated gestures must not prolong it.
      if (layer.to[4]) this._slide(layer, from, [x - direction * 118, y, edge * 0.86, angle, 0], duration);
      next.set(id, layer);
    }
    this.layers = next;
  }

  _slide(layer, from, to, duration) {
    const { node } = layer;
    layer.motion?.cancel();
    layer.motion = null;
    layer.from = from;
    layer.to = to;
    const end = keyframe(to);
    Object.assign(node.style, end);
    node.style.pointerEvents = to[4] ? "" : "none";
    if (!duration || from.every((v, i) => v === to[i])) return;
    const motion = layer.motion = node.animate([keyframe(from), end], {
      duration, easing: SLIDE_EASE, fill: "backwards",
    });
    motion.onfinish = () => {
      if (layer.motion !== motion) return;
      layer.motion = null;
      if (!to[4]) {
        node.remove();
        if (this.layers.get(layer.id) === layer) this.layers.delete(layer.id);
      }
    };
  }

  finish() {
    for (const layer of this.layers.values()) layer.motion?.finish();
  }
}

export class AlmanacArt {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext("2d");
    this.scene = null;
    this.clock = 0;
    this.kick = 0;
    this.slowFrames = 0;
    this.smoothMs = 0;
    this.pixelLimit = 1600;
  }

  // A single slow frame can be an image decode. React only to sustained
  // pressure, and require a longer recovery to avoid ping-ponging sizes.
  adapt(frameMs) {
    if (frameMs <= 0) return false;
    this.slowFrames = max(0, this.slowFrames + (frameMs > 26 ? 1 : -1));
    this.smoothMs = frameMs < 21 ? this.smoothMs + frameMs : 0;
    const previous = this.pixelLimit;
    if (this.slowFrames >= 3) {
      this.pixelLimit = this.canvas.width > 900 ? 900 : 640;
      this.slowFrames = 0;
    } else if (this.smoothMs >= 6000) {
      this.pixelLimit = previous === 640 ? 900 : 1600;
      this.smoothMs = 0;
    }
    return previous !== this.pixelLimit;
  }

  resize(still = false) {
    const size = min(still ? 1600 : this.pixelLimit, Math.round(this.canvas.clientWidth * min(2, window.devicePixelRatio || 1)));
    if (size && this.canvas.width !== size) this.canvas.width = this.canvas.height = size;
  }

  setScene(scene, direction, reduced) {
    // A gesture may interrupt a morph, even several times between frames.
    // Start at the last visible pose instead of snapping to a skipped target.
    this.last = reduced || scene.art === "coda" ? null : this.pose || this.last;
    this.pose = null;
    this.scene = { ...scene, sleeves: sleeves(scene) };
    this.turn = direction;
    this.changed = performance.now();
    this.duration = scene.quick ? 300 : 760;
  }

  draw(now, delta, beat, spectrum, reduced) {
    const { ctx, scene, last } = this;
    if (!scene || !this.canvas.width) return;
    const { paint, art, index } = scene;
    const phase = reduced ? 1 : clamp((now - this.changed) / this.duration);
    const p = smooth(phase);
    const pose = this.pose ??= { edges: [], inks: [] };
    this.clock += reduced ? 0 : delta * (1 + (spectrum?.bass || 0) * 0.48);
    const t = this.clock;
    const beatEnvelope = Math.exp(-6 * (beat % 1));
    const impulse = reduced ? 0 : spectrum ? 0.72 * spectrum.bass + 0.28 * beatEnvelope : beatEnvelope;
    // Keep the same attack and decay in seconds on 60 Hz and high-refresh screens.
    this.kick += (impulse - this.kick) * (1 - Math.pow(impulse > this.kick ? 0.34 : 0.76, delta * 60));
    const kick = reduced ? 0 : this.kick;
    const scale = this.canvas.width / 1080;
    ctx.setTransform(scale, 0, 0, scale, this.canvas.width / 2, this.canvas.height / 2);
    ctx.clearRect(-540, -540, 1080, 1080);
    ctx.save();
    const swing = sin(p * Math.PI);
    pose.tilt = (last?.tilt || 0) * (1 - p) + swing * this.turn * 0.13;
    pose.zoom = last ? mix(last.zoom, 1, p) + 0.068 * swing : 0.84 + 0.16 * p;
    ctx.rotate(pose.tilt);
    ctx.scale(pose.zoom, pose.zoom);
    pose.tide = mix(last?.tide || 0, art === "tide" ? 454 : 0, p);
    if (pose.tide > 0) {
      pose.tideInk = art === "tide" ? paint[4] : last.tideInk;
      disc(ctx, 0, 0, pose.tide, pose.tideInk);
    }
    const width = art === "strings" ? 0.28 : art === "tide" ? 0.68 : 0.58;
    for (let i = 0; i < STRIPS; i++) {
      const f = i / STRIPS;
      const strength = spectrum?.bands[i] ?? 0.42 + 0.25 * sin(16 * f + t * 1.2);
      const a = strand(art, f, t, kick, strength, index);
      const b = strand(art, f + width / STRIPS, t, kick, strength, index);
      let color = paint[colourIndex(scene, i)];
      if (last) {
        const morph = smooth((phase - 0.17 * f) / 0.83);
        const prevA = last.edges[i * 2];
        const prevB = last.edges[i * 2 + 1];
        for (let n = 0; n < a.length; n++) {
          a[n] = mix(prevA[n], a[n], morph);
          b[n] = mix(prevB[n], b[n], morph);
        }
        color = ink(last.inks[i], color, smooth(morph * 1.8));
      }
      pose.edges[i * 2] = a;
      pose.edges[i * 2 + 1] = b;
      pose.inks[i] = color;
      ctx.fillStyle = color;
      ctx.beginPath();
      ctx.moveTo(a[0], a[1]);
      ctx.bezierCurveTo(a[2], a[3], a[4], a[5], a[6], a[7]);
      ctx.lineTo(b[6], b[7]);
      ctx.bezierCurveTo(b[4], b[5], b[2], b[3], b[0], b[1]);
      ctx.closePath();
      ctx.fill();
    }
    ctx.restore();

    if (art === "orbit") this._stars(ctx, scene, t, p);
    this._vinyl(t, p);
    spark(ctx, 312, -310, 60 + 9 * kick, 0.12 * t, paint[1]);
    spark(ctx, 391, -252, 20, -0.14 * t, paint[4]);
    spark(ctx, -326, 298, 40 + 8 * kick, -0.13 * t, paint[4]);
    if (phase === 1) this.last = null;
  }

  _stars(ctx, { chapter, paint }, time, p) {
    ctx.save();
    ctx.globalAlpha = p;
    for (let i = 0; i < chapter.points.length; i++) {
      const point = chapter.points[i];
      const size = 2.4 + 1.8 * sin(i * 5.75 + time * 1.13);
      disc(ctx, point.x * 392, -point.y * 392, size, i % 5 ? paint[1] : paint[4]);
    }
    ctx.strokeStyle = paint[4];
    ctx.lineWidth = 2;
    ctx.setLineDash([7, 10]);
    ctx.lineDashOffset = -time * 28;
    ctx.beginPath();
    const [first, second] = chapter.parts;
    ctx.moveTo(first.track.x * 392, -first.track.y * 392);
    ctx.lineTo(second.track.x * 392, -second.track.y * 392);
    ctx.stroke();
    ctx.restore();
  }

  _vinyl(time, p) {
    const { ctx, scene, last } = this;
    const vinyl = scene.art === "cover";
    const reveal = this.pose.reveal = mix(last?.reveal || 0, vinyl ? 1 : 0, p);
    if (reveal > 0) {
      this.pose.label = vinyl ? scene.paint : last.label;
      ctx.globalAlpha = reveal;
      record(ctx, -76 + 176 * reveal, -10, 213, time * 0.57 + reveal, this.pose.label);
      ctx.globalAlpha = 1;
    }
  }
}

/**
 * A passive tap on the existing preview element. Never route the user's audio
 * through Web Audio or the analyser. If capture is unavailable, or the browser
 * suspends the context, the drawing falls back to the excerpt's BPM clock.
 */
export class ExcerptMeter {
  constructor(audio) {
    this.audio = audio;
    this.bands = new Float32Array(STRIPS);
    this.ends = new Uint16Array(STRIPS);
  }

  listen() {
    if (this.audio.paused || !this.audio.captureStream || !window.AudioContext) return;
    this.detach();
    try {
      // Only initialize after the media element fires "playing". It owns the
      // output device, so the analyser just needs a clock and a silent sink.
      this.context ??= new AudioContext({ sampleRate: 48000, sinkId: { type: "none" } });
      if (this.context.state === "suspended") this.context.resume().catch(() => {});
      this.stream = this.audio.captureStream();
      if (!this.stream.getAudioTracks().length) return this.close();
      this.source = this.context.createMediaStreamSource(this.stream);
      this.analyser = this.context.createAnalyser();
      this.analyser.fftSize = 2048;
      this.analyser.smoothingTimeConstant = 0.64;
      this.analyser.minDecibels = -84;
      this.analyser.maxDecibels = -17;
      this.bins = new Uint8Array(this.analyser.frequencyBinCount);
      const resolution = this.context.sampleRate / this.analyser.fftSize;
      let low = 1;
      for (let i = 0; i < STRIPS; i++) {
        const cutoff = 46 * Math.pow(300, (i + 1) / STRIPS);
        low = this.ends[i] = min(this.bins.length - STRIPS + i + 1, max(low + 1, Math.round(cutoff / resolution)));
      }
      this.source.connect(this.analyser);
    } catch { this.close(); }
  }

  read() {
    if (!this.analyser || this.context.state !== "running" || this.audio.paused) return null;
    const { bins, bands } = this;
    this.analyser.getByteFrequencyData(bins);
    let low = 1;
    let peak = 0;
    for (let i = 0; i < STRIPS; i++) {
      const end = this.ends[i];
      let value = 0;
      for (let k = low; k < end; k++) value += bins[k];
      bands[i] = value / ((end - low) * 255);
      peak = max(peak, bands[i]);
      low = end;
    }
    if (!peak) return null;
    const bass = (bands[0] + bands[1] + bands[2] + bands[3] + bands[4]) / 5;
    return { bands, bass: bass * bass };
  }

  detach() {
    this.source?.disconnect();
    this.stream?.getTracks().forEach(track => track.stop());
    this.analyser = this.source = this.stream = null;
  }

  close() {
    this.detach();
    this.context?.close().catch(() => {});
    this.context = null;
  }
}
