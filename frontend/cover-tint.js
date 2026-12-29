const _tintCache = new Map();

export function extractSoftGalleryTint(coverUrl, fallbackHex = "#525866") {
  return new Promise((resolve) => {
    if (!coverUrl) {
      resolve(fallbackHex);
      return;
    }
    if (_tintCache.has(coverUrl)) {
      resolve(_tintCache.get(coverUrl));
      return;
    }
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.onload = () => {
      try {
        const cv = document.createElement("canvas");
        cv.width = 16;
        cv.height = 16;
        const ctx = cv.getContext("2d", { willReadFrequently: true });
        ctx.drawImage(img, 0, 0, 16, 16);
        const data = ctx.getImageData(0, 0, 16, 16).data;
        let wr = 0;
        let wg = 0;
        let wb = 0;
        let wsum = 0;
        for (let i = 0; i < data.length; i += 4) {
          const r = data[i];
          const g = data[i + 1];
          const b = data[i + 2];
          const mx = Math.max(r, g, b);
          const mn = Math.min(r, g, b);
          const l = (mx + mn) / 510;
          if (l < 0.1 || l > 0.9) continue;
          const sat = mx > 0 ? (mx - mn) / mx : 0;
          const w = 0.25 + sat * sat;
          wr += r * w;
          wg += g * w;
          wb += b * w;
          wsum += w;
        }
        if (wsum > 0.1) {
          // Gently desaturate toward studio charcoal so backdrop stays whisper-quiet
          const r = Math.round((wr / wsum) * 0.72 + 28 * 0.28);
          const g = Math.round((wg / wsum) * 0.72 + 28 * 0.28);
          const b = Math.round((wb / wsum) * 0.72 + 32 * 0.28);
          const rgb = `rgb(${r}, ${g}, ${b})`;
          _tintCache.set(coverUrl, rgb);
          resolve(rgb);
          return;
        }
      } catch {
        // ignore
      }
      resolve(fallbackHex);
    };
    img.onerror = () => resolve(fallbackHex);
    img.src = coverUrl;
  });
}

// Sample across the current order, with at most one sleeve from each album.
export function sampleCovers(rows, limit = 17, resolve = row => row) {
  const items = [], seen = new Set();
  if (!rows?.length || limit <= 0) return items;
  const stride = Math.max(1, Math.floor(rows.length / limit));
  for (let offset = 0; offset < stride && items.length < limit; offset++) {
    for (let i = offset; i < rows.length && items.length < limit; i += stride) {
      const t = resolve(rows[i]);
      if (!t?.cover_url) continue;
      const key = t.album ? `${t.artist}\u0000${t.album}` : t.cover_url;
      if (seen.has(key)) continue;
      seen.add(key);
      items.push(t);
    }
  }
  return items;
}
