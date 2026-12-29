// Artwork is painted once per size. Playback and hover move a few composited layers only.
export function fitArtwork(canvas, paint) {
  let frame = 0, width = 0, height = 0;
  const draw = () => {
    frame = 0;
    const w = canvas.clientWidth, h = canvas.clientHeight;
    if (!w || !h || !canvas.isConnected || (w === width && h === height)) return;
    width = w;
    height = h;
    const scale = Math.min(window.devicePixelRatio || 1, 2, Math.sqrt(3000000 / (w * h)));
    canvas.width = Math.round(w * scale);
    canvas.height = Math.round(h * scale);
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.scale(scale, scale);
    paint(ctx, w, h);
  };
  const resize = new ResizeObserver(() => {
    if (!frame) frame = requestAnimationFrame(draw);
  });
  resize.observe(canvas);
  draw();
  return () => {
    resize.disconnect();
    cancelAnimationFrame(frame);
  };
}

export function randomSequence(seed) {
  let state = (seed >>> 0) || 1;
  return () => {
    state = (Math.imul(1664525, state) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

const TAU = Math.PI * 2;

export function tempoCurve(points, u) {
  if (!points.length) return .5;
  const position = Math.max(0, Math.min(points.length - 1, u * points.length - .5));
  const i = Math.floor(position);
  const t = position - i;
  const a = points[i].y, b = (points[i + 1] || points[i]).y;
  return (a + (b - a) * t * t * (3 - 2 * t)) / 100;
}

// A torqued surface of parallel filaments follows the tempo of the chosen recordings.
// Each station sits on the centreline. The surface opens up between stations.
export function drawBridge(ctx, w, h, points, seed) {
  const rnd = randomSequence(seed);
  const phase = .05 + rnd() * .19;
  const samples = Math.min(480, Math.max(160, Math.ceil(w / 4)));
  const columns = Array.from({ length: samples + 1 }, (_, i) => {
    const u = i / samples;
    const wave = TAU * (u * 1.32 + phase);
    const y = tempoCurve(points, u);
    const gap = Math.cos(Math.PI * u * points.length);
    const amp = .175 + .078 * gap * gap;
    return { x: w * u, y: h * y, wave, amp, gap };
  });

  const colors = ["#ffb333","#ff672c","#ff375e","#db51ff","#8067ff","#3277ff","#43ddff"];
  const spectrum = ctx.createLinearGradient(0, 0, w, 0);
  colors.forEach((c,i) => spectrum.addColorStop(i / (colors.length - 1), c));
  ctx.save();
  ctx.globalCompositeOperation = "lighter";
  for (let i = 0; i < colors.length; i++) {
    const x = i / (colors.length - 1);
    const y = tempoCurve(points,x) * h;
    const glow = ctx.createRadialGradient(x*w,y,0,x*w,y,Math.max(w/4,h*.78));
    glow.addColorStop(0, colors[i] + "36");
    glow.addColorStop(.45, colors[i] + "12");
    glow.addColorStop(1, colors[i] + "00");
    ctx.fillStyle = glow;
    ctx.fillRect(0,0,w,h);
  }

  ctx.strokeStyle = spectrum;
  ctx.fillStyle = spectrum;
  for (let band = 0; band < 3; band++) {
    const count = [72, 44, 28][band];
    for (let j = 0; j <= count; j++) {
      const v = 2 * j / count - 1;
      const theta = v * 1.68 + band * 2.12;
      const sin = Math.sin(theta), cos = Math.cos(theta);
      const edge = Math.pow(Math.abs(v), 5);
      ctx.beginPath();
      for (const { x, y, wave, amp, gap } of columns) {
        const twist = wave + band * 1.7 + v * .38;
        const arch = Math.sin(twist) * cos + Math.cos(twist * 1.27) * sin;
        const dy = amp * arch + .105 * gap * Math.sin(.55 * wave + theta) + .046 * Math.sin(wave * 2.4 + theta);
        ctx.lineTo(x, y + h * dy * (band === 2 ? .64 : 1));
      }
      ctx.globalAlpha = [.37, .22, .14][band] * (.52 + edge + rnd() * .35);
      ctx.lineWidth = j % 12 === 0 ? 1.3 : .72;
      ctx.stroke();
    }
  }

  for (let i = 0; i < w * 1.8; i++) {
    const c = columns[Math.floor(rnd() * samples)];
    const y = c.y + (rnd() + rnd() + rnd() - 1.5) * h * .36;
    const r = .25 + Math.pow(rnd(), 4) * 1.45;
    ctx.globalAlpha = .14 + rnd() * .73;
    ctx.beginPath();
    ctx.arc(c.x, y, r, 0, TAU);
    ctx.fill();
  }
  ctx.restore();
}

// Faint pinpricks form a fixed backdrop. All larger marks on the interactive layer are songs.
export function drawSky(ctx, w, h) {
  const rnd = randomSequence(618);
  const stars = Math.min(4600, Math.ceil(w * h / 410));
  for (let i = 0; i < stars; i++) {
    const x = rnd() * w, y = rnd() * h;
    const a = rnd() ** 3;
    const d = .5 + a * .95;
    ctx.fillStyle = `rgba(203,212,255,${.13 + a * .47})`;
    ctx.fillRect(x, y, d, d);
  }
  ctx.save();
  ctx.translate(w * .51, h * .52);
  ctx.rotate(-.32);
  for (const scale of [.45, .56, .84]) {
    ctx.beginPath();
    ctx.ellipse(0, 0, w * scale, h * scale * .69, 0, 0, TAU);
    ctx.strokeStyle = "#8a9be41c";
    ctx.lineWidth = .8;
    ctx.stroke();
  }
  ctx.restore();
}

// Shared by all tracks of one colour, so panning never builds a gradient per song.
export function starGlow(color) {
  const sprite = document.createElement("canvas");
  sprite.width = sprite.height = 96;
  const ctx = sprite.getContext("2d");
  const ink = ctx.createRadialGradient(48, 48, 0, 48, 48, 48);
  ink.addColorStop(0, color + "dd");
  ink.addColorStop(.095, color + "64");
  ink.addColorStop(.26, color + "1b");
  ink.addColorStop(.55, color + "09");
  ink.addColorStop(1, color + "00");
  ctx.fillStyle = ink;
  ctx.fillRect(0, 0, 96, 96);
  return sprite;
}

// Dense rings leave space above and below the caption. A sparse ring starts at noon.
export function orbitGeometry(w, h, count) {
  const cx = w / 2, cy = h * .485;
  const rx = w * .401, ry = h * .382;
  const stations = Array.from({ length: count }, (_, index) => {
    const a = TAU * ((index + (count >= 7 ? .5 : 0)) / count - .25);
    return { x: cx + Math.cos(a) * rx, y: cy + Math.sin(a) * ry, a };
  });
  return { cx, cy, rx, ry, stations };
}

// The sun is a radial print of the local neighbourhood. Each lobe grows with affinity.
export function drawOrbit(ctx, w, h, scores, id) {
  const { cx, cy, rx, ry } = orbitGeometry(w, h, scores.length);
  const rnd = randomSequence(id);
  const phase = rnd() * TAU;
  const radius = Math.min(rx, ry);
  const polar = (a, r) => [r * Math.cos(a), r * Math.sin(a)];
  const wave = a => {
    if (!scores.length) return radius * .58;
    const u = (a / TAU + 1.25) * scores.length - (scores.length >= 7 ? .5 : 0);
    const i = Math.floor(u);
    const t = .5 - Math.cos((u - i) * Math.PI) / 2;
    const v = (scores[i % scores.length] || 0) * (1 - t) + (scores[(i + 1) % scores.length] || 0) * t;
    return radius * (.50 + v * .0027 + .055 * Math.sin(a * 13 + phase) + .032 * Math.cos(a * 23));
  };
  ctx.save();
  ctx.translate(cx, cy);
  ctx.lineWidth = 1;
  for (const scale of [.91, 1, 1.29]) {
    ctx.beginPath();
    ctx.ellipse(0, 0, rx * scale, ry * scale, 0, 0, TAU);
    ctx.strokeStyle = scale === 1 ? "#95664a9e" : "#9965494a";
    ctx.stroke();
  }
  const sun = ctx.createLinearGradient(-radius, radius, radius, -radius);
  sun.addColorStop(0, "#fd9c19");
  sun.addColorStop(.5, "#fd4015");
  sun.addColorStop(1, "#e62326");
  ctx.fillStyle = sun;
  ctx.beginPath();
  for (let i = 0; i < 256; i++) {
    const a = i * TAU / 256;
    const r = wave(a) * (.96 + .12 * rnd());
    ctx.moveTo(0, 0);
    ctx.lineTo(...polar(a, r));
    ctx.lineTo(...polar(a + .016, r));
    ctx.closePath();
  }
  ctx.fill();
  for (let i = 0; i < 180; i++) {
    const a = TAU * i / 180;
    const c = Math.cos(a), s = Math.sin(a);
    const tick = i % 15 ? 4 : 13;
    ctx.strokeStyle = i % 15 ? "#95664a82" : "#95664acf";
    ctx.beginPath();
    ctx.moveTo(rx * c, ry * s);
    ctx.lineTo((rx + tick) * c, (ry + tick) * s);
    ctx.stroke();
  }
  ctx.fillStyle = "#d63318";
  for (let i = 0; i < 480; i++) {
    const a = rnd() * TAU;
    const r = wave(a) + rnd() ** 2 * radius * .45;
    ctx.globalAlpha = rnd() * .8;
    ctx.beginPath();
    ctx.arc(...polar(a, r), rnd() * 1.7 + .35, 0, TAU);
    ctx.fill();
  }
  ctx.restore();
}

export const ORBIT_BAR_COUNT = 128;
export const ORBIT_BAND_COUNT = ORBIT_BAR_COUNT / 2;

// Pure SVG geometry for the Roam Orbit view: static ellipses, clock ticks,
// speckles, and 128 mirrored radial bars (64 bands × 2 halves) spaced cleanly
// from 6 o'clock to 12 o'clock with no seam overlap at either pole.
export function buildOrbitSvgModel(w, h, scores, id) {
  const { cx, cy, rx, ry } = orbitGeometry(w, h, scores.length);
  const rnd = randomSequence(id);
  const phase = rnd() * TAU;
  const radius = Math.min(rx, ry);
  const discR = Math.min(w * 0.155, h * 0.15, 170);
  const r0 = Math.max(12, discR - 2);
  const maxLen = Math.max(28, (radius - r0) * 0.94);
  const pitch = (TAU * discR) / ORBIT_BAR_COUNT;
  const barWidth = Math.max(1.5, Math.min(3.4, pitch * 0.48));

  const wave = a => {
    if (!scores.length) return radius * .58;
    const u = (a / TAU + 1.25) * scores.length - (scores.length >= 7 ? .5 : 0);
    const i = Math.floor(u);
    const t = .5 - Math.cos((u - i) * Math.PI) / 2;
    const v = (scores[i % scores.length] || 0) * (1 - t) + (scores[(i + 1) % scores.length] || 0) * t;
    return radius * (.50 + v * .0027 + .055 * Math.sin(a * 13 + phase) + .032 * Math.cos(a * 23));
  };

  const rings = [.91, 1, 1.29].map(scale => ({
    rx: rx * scale,
    ry: ry * scale,
    stroke: scale === 1 ? "#95664a9e" : "#9965494a",
  }));

  const ticks = Array.from({ length: 180 }, (_, i) => {
    const a = TAU * i / 180;
    const c = Math.cos(a), s = Math.sin(a);
    const major = i % 15 === 0;
    const tick = major ? 13 : 4;
    return {
      x1: cx + rx * c,
      y1: cy + ry * s,
      x2: cx + (rx + tick) * c,
      y2: cy + (ry + tick) * s,
      stroke: major ? "#95664acf" : "#95664a82",
    };
  });

  // Continuous counter-clockwise circular order so adjacent array indices are
  // physically adjacent around the circle and mirrored seams match at both poles:
  //   i =   0..63 : right half, 6 o'clock (band 0)  -> 12 o'clock (band 63)
  //   i =  64..127: left  half, 12 o'clock (band 63) -> 6 o'clock (band 0)
  const step = Math.PI / ORBIT_BAND_COUNT;
  const bars = [];
  for (let band = 0; band < ORBIT_BAND_COUNT; band++) {
    const a = Math.PI / 2 - (band + 0.5) * step;
    const cos = Math.cos(a), sin = Math.sin(a);
    const targetR = wave(a) * (.94 + .12 * rnd());
    const restLen = Math.max(6, Math.min(maxLen * 0.92, targetR - r0));
    bars.push({ band, angle: a, cos, sin, x1: cx + cos * r0, y1: cy + sin * r0, restLen });
  }
  for (let band = ORBIT_BAND_COUNT - 1; band >= 0; band--) {
    const a = Math.PI / 2 + (band + 0.5) * step;
    const cos = Math.cos(a), sin = Math.sin(a);
    const targetR = wave(a) * (.94 + .12 * rnd());
    const restLen = Math.max(6, Math.min(maxLen * 0.92, targetR - r0));
    bars.push({ band, angle: a, cos, sin, x1: cx + cos * r0, y1: cy + sin * r0, restLen });
  }

  const speckles = Array.from({ length: 420 }, () => {
    const a = rnd() * TAU;
    const r = wave(a) + rnd() ** 2 * radius * .45;
    return {
      cx: cx + r * Math.cos(a),
      cy: cy + r * Math.sin(a),
      r: rnd() * 1.65 + .35,
      opacity: rnd() * .72,
    };
  });

  return { cx, cy, rx, ry, radius, r0, maxLen, barWidth, rings, ticks, bars, speckles };
}
