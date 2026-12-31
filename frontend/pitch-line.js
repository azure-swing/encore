// The cached PNG stores band strength as alpha, bass at the bottom. Estimate
// a relative pitch trend from the musical register, not a vocal transcription.
function pitchTrend(pixels, width, height) {
  const band = hz => Math.round(height * Math.log((hz + 100) / 130) / Math.log(20100 / 130) - .5);
  const bins = [];
  for (let i = band(110); i <= band(1100); i++) {
    const hz = 130 * (20100 / 130) ** ((i + .5) / height) - 100;
    bins.push([i, band(2 * hz), band(3 * hz), Math.log2(hz)]);
  }
  const trace = [];
  for (let x = 0; x < width; x++) {
    const strength = b => pixels[((height - b - 1) * width + x) * 4 + 3] / 255;
    let weight = 0, pitch = 0;
    for (const [i, h2, h3, octaves] of bins) {
      const a = strength(i);
      const prominence = Math.max(0, a - (strength(i - 1) + strength(i + 1)) * .5);
      const score = (a + prominence) ** 3 * (.35 + strength(h2) + .5 * strength(h3));
      pitch += octaves * score;
      weight += score;
    }
    trace.push(weight > .018 ? pitch / weight : null);
  }
  return trace;
}

// Pool neighbouring time slices before drawing. A horizontal tangent at every
// turn keeps the line smooth without introducing peaks between measured values.
function pitchPath(trace, count, fill = false) {
  if (!trace.length) return "";
  const step = trace.length / count;
  const values = Array.from({ length: count }, (_, i) => {
    const x = (i + .5) * step;
    let sum = 0, total = 0;
    for (let j = Math.max(0, Math.floor(x - step)); j < Math.min(trace.length, x + step); j++) {
      if (trace[j] == null) continue;
      const weight = Math.max(0, 1 - Math.abs(j + .5 - x) / step);
      total += weight;
      sum += weight * trace[j];
    }
    return total < .12 * step ? null : sum / total;
  });
  const sorted = values.filter(v => v != null).sort((a, b) => a - b);
  if (!sorted.length) return "";
  const mid = sorted[Math.floor(sorted.length / 2)];
  const range = Math.max(.1, sorted[Math.floor(sorted.length * .95)] - sorted[Math.floor(sorted.length * .05)]);
  const dx = 100 / (count - 1);
  let path = "", prev = null, start = "";
  // Close each audible phrase separately, leaving gaps where there is no signal.
  const close = end => {
    if (fill && prev != null) path += `L${(end * dx).toFixed(2)} 30H${start}Z`;
    prev = null;
  };
  for (let i = 0; i < count; i++) {
    if (values[i] == null) { close(i - 1); continue; }
    const y = (15 - 13 * Math.tanh((values[i] - mid) * 2 / range)).toFixed(2);
    const x = (i * dx).toFixed(2);
    const cx = ((i - .5) * dx).toFixed(2);
    if (prev == null) start = x;
    path += prev == null ? `M${x} ${y}` : `C${cx} ${prev} ${cx} ${y} ${x} ${y}`;
    prev = y;
  }
  close(count - 1);
  return path;
}

async function loadLine(url) {
  const image = new Image();
  image.src = url;
  await image.decode();
  const canvas = document.createElement("canvas");
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const ctx = canvas.getContext("2d");
  ctx.drawImage(image, 0, 0);
  const trace = pitchTrend(ctx.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height);
  return {
    swell: pitchPath(trace, 19, true),
    wave: pitchPath(trace, 43, true),
    ripple: pitchPath(trace, 79, true),
    detail: pitchPath(trace, 97),
  };
}

export function drawPitchLine(svg, cache) {
  const url = svg.dataset.pitch;
  if (!cache.has(url)) cache.set(url, loadLine(url).catch(() => {
    cache.delete(url);
    return null;
  }));
  return cache.get(url).then(line => {
    if (!svg.isConnected || !line) return false;
    for (const path of svg.children) path.setAttribute("d", line[path.dataset.layer]);
    return Boolean(line.detail);
  });
}
