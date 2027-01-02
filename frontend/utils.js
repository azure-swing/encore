import { trText, getLanguage } from "./i18n.js";
export function esc(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function fmtTime(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${String(r).padStart(2, "0")}`;
}

// A previous tab can outlive its server. Never send its changes to another catalogue.
let libraryId = "";
export function bindLibrary(id) {
  libraryId = id || "";
}

export async function api(url, opts = {}) {
  const headers = { ...opts.headers };
  headers["X-Encore-Language"] ??= getLanguage();
  if (opts.body && !(opts.body instanceof FormData)) headers["Content-Type"] ??= "application/json";
  if (libraryId) headers["X-Encore-Library"] = libraryId;
  const { timeout = 30000, signal: externalSignal, ...request } = opts;
  const controller = new AbortController();
  let timedOut = false;
  let signal = controller.signal;
  let detachExternal = null;
  if (externalSignal) {
    if (typeof AbortSignal !== "undefined" && typeof AbortSignal.any === "function") {
      signal = AbortSignal.any([externalSignal, controller.signal]);
    } else if (externalSignal.aborted) {
      controller.abort(externalSignal.reason);
    } else {
      const onAbort = () => controller.abort(externalSignal.reason);
      externalSignal.addEventListener("abort", onAbort, { once: true });
      detachExternal = () => externalSignal.removeEventListener("abort", onAbort);
    }
  }
  const timer = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeout);
  let res;
  try {
    res = await fetch(url, { ...request, headers, signal });
  } catch (error) {
    if (externalSignal?.aborted) throw error;
    throw new Error(timedOut || controller.signal.aborted ? trText("utils.001") : trText("utils.002"));
  } finally {
    window.clearTimeout(timer);
    detachExternal?.();
  }
  if (!res.ok) {
    const payload = await res.json().catch(() => null);
    const detail = payload?.detail;
    const missingFacet = res.status === 404 && detail === "Not Found" && url.startsWith("/api/facets/");
    const message = missingFacet ? trText("utils.003") :
      typeof detail === "string" ? detail :
      Array.isArray(detail) ? trText("utils.004") :
      res.status === 404 ? trText("utils.005") : trText("utils.006");
    const error = new Error(message);
    error.status = res.status;
    throw error;
  }
  const ct = res.headers.get("content-type") || "";
  if (ct.includes("application/json")) return res.json();
  return res;
}

export function bindDirectoryPicker(button, input, available) {
  if (!available) return;
  button.hidden = false;
  button.onclick = async () => {
    button.disabled = true;
    try {
      const result = await api("/api/control/directory", {
        method: "POST", headers: { "X-Encore-Dialog": "directory" }, timeout: 185000,
      });
      if (result.directory && input.isConnected) {
        input.value = result.directory;
        input.focus();
        input.setSelectionRange(input.value.length, input.value.length);
      }
    } catch (error) {
      toast(error.message);
    } finally {
      button.disabled = false;
    }
  };
}

let toastTimer = null;
export function toast(msg) {
  const el = document.getElementById("toast");
  if (!el) return;
  el.textContent = msg;
  el.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove("show"), 2400);
}

let _coverAmbientActive = false;
const _coverPaletteCache = new Map();
const paletteRequests = new WeakMap();

function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b);
  let h = 0, s = 0;
  const l = (max + min) / 2;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
    else if (max === g) h = ((b - r) / d + 2) / 6;
    else h = ((r - g) / d + 4) / 6;
  }
  return [h, s, l];
}

function hslToRgb(h, s, l) {
  const hue2rgb = (p, q, t) => {
    if (t < 0) t += 1;
    if (t > 1) t -= 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 1 / 2) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  let r, g, b;
  if (s === 0) {
    r = g = b = l;
  } else {
    const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
    const p = 2 * l - q;
    r = hue2rgb(p, q, h + 1 / 3);
    g = hue2rgb(p, q, h);
    b = hue2rgb(p, q, h - 1 / 3);
  }
  return [Math.round(r * 255), Math.round(g * 255), Math.round(b * 255)];
}

function normalizeAmbientRgb(r, g, b, { minS = 0.34, maxS = 0.66, minL = 0.44, maxL = 0.60 } = {}) {
  const [h, s, l] = rgbToHsl(r, g, b);
  const ns = s < 0.08 ? 0.16 : Math.max(minS, Math.min(maxS, s));
  const nl = Math.max(minL, Math.min(maxL, l));
  return hslToRgb(h, ns, nl);
}

export function hasCoverAmbient() {
  return _coverAmbientActive;
}

export function setAmbientColor(hex) {
  if (!hex || !hex.startsWith("#") || hex.length < 7) return;
  paletteRequests.delete(document.documentElement);
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  const [nr, ng, nb] = normalizeAmbientRgb(r, g, b);
  document.documentElement.style.setProperty("--ambient-color", `rgba(${nr}, ${ng}, ${nb}, 0.20)`);
  document.documentElement.style.setProperty("--ambient-secondary", `rgba(${nr}, ${ng}, ${nb}, 0.09)`);
}

export function applyCoverAmbient(coverUrl, target = document.documentElement) {
  if (!coverUrl) return;
  coverUrl = new URL(coverUrl, document.baseURI).href;
  const targets = target.id === "player-bar" ? [target, document.documentElement] : [target];
  for (const el of targets) paletteRequests.set(el, coverUrl);
  const applyRgb = ([p, s, accent]) => {
    for (const el of targets) {
      if (paletteRequests.get(el) !== coverUrl) continue;
      if (el === document.documentElement) _coverAmbientActive = true;
      el.style.setProperty("--ambient-color", `rgba(${p.join(",")}, 0.24)`);
      el.style.setProperty("--ambient-secondary", `rgba(${s.join(",")}, 0.15)`);
      el.style.setProperty("--cover-tint", `rgb(${p.join(",")})`);
      el.style.setProperty("--cover-accent", `rgb(${accent.join(",")})`);
    }
  };
  if (_coverPaletteCache.has(coverUrl)) {
    applyRgb(_coverPaletteCache.get(coverUrl));
    return;
  }
  const img = new Image();
  img.crossOrigin = "anonymous";
  img.onload = () => {
    try {
      const sz = 24;
      const cv = document.createElement("canvas");
      cv.width = sz;
      cv.height = sz;
      const ctx = cv.getContext("2d", { willReadFrequently: true });
      ctx.drawImage(img, 0, 0, sz, sz);
      const data = ctx.getImageData(0, 0, sz, sz).data;

      // 12 hue buckets + neutral fallback to pick dominant & complementary accent
      const buckets = Array.from({ length: 12 }, () => ({ w: 0, r: 0, g: 0, b: 0 }));
      let fallback = { w: 0, r: 0, g: 0, b: 0 };
      for (let i = 0; i < data.length; i += 4) {
        const a = data[i + 3];
        if (a < 180) continue;
        const r = data[i], g = data[i + 1], b = data[i + 2];
        const [h, s, l] = rgbToHsl(r, g, b);
        if (l < 0.09 || l > 0.92) continue;
        const lumWeight = 1 - Math.abs(l - 0.5) * 1.3;
        fallback.w += lumWeight;
        fallback.r += r * lumWeight;
        fallback.g += g * lumWeight;
        fallback.b += b * lumWeight;
        if (s < 0.14) continue;
        const w = (s * s + 0.18) * Math.max(0.2, lumWeight);
        const bi = Math.floor(h * 12) % 12;
        buckets[bi].w += w;
        buckets[bi].r += r * w;
        buckets[bi].g += g * w;
        buckets[bi].b += b * w;
      }

      buckets.sort((a, b) => b.w - a.w);
      let primary;
      if (buckets[0].w > 0.5) {
        primary = normalizeAmbientRgb(
          buckets[0].r / buckets[0].w,
          buckets[0].g / buckets[0].w,
          buckets[0].b / buckets[0].w
        );
      } else if (fallback.w > 0) {
        primary = normalizeAmbientRgb(
          fallback.r / fallback.w,
          fallback.g / fallback.w,
          fallback.b / fallback.w,
          { minS: 0.14, maxS: 0.28, minL: 0.42, maxL: 0.54 }
        );
      } else {
        primary = [229, 184, 105];
      }

      let secondary = primary;
      if (buckets[1].w > buckets[0].w * 0.25 && buckets[1].w > 0.4) {
        secondary = normalizeAmbientRgb(
          buckets[1].r / buckets[1].w,
          buckets[1].g / buckets[1].w,
          buckets[1].b / buckets[1].w,
          { minS: 0.28, maxS: 0.55, minL: 0.38, maxL: 0.54 }
        );
      } else {
        const [h, s, l] = rgbToHsl(primary[0], primary[1], primary[2]);
        secondary = hslToRgb((h + 0.12) % 1, Math.max(0.24, s * 0.8), Math.max(0.36, l * 0.9));
      }

      // Prefer a vivid detail with enough area to survive compression noise.
      const detail = buckets.filter(b => b.w > Math.max(.5, buckets[0].w * .08))
        .map(b => rgbToHsl(b.r / b.w, b.g / b.w, b.b / b.w))
        .sort((a, b) => b[1] - a[1])[0] || rgbToHsl(...primary);
      const pair = [primary, secondary, hslToRgb(detail[0], Math.min(.8, Math.max(.38, detail[1])), .5)];
      if (_coverPaletteCache.size >= 256) _coverPaletteCache.delete(_coverPaletteCache.keys().next().value);
      _coverPaletteCache.set(coverUrl, pair);
      applyRgb(pair);
    } catch {
      // ignore tainted canvas
    }
  };
  img.src = coverUrl;
}

export async function downloadExport(endpoint, trackIds, name, fallbackExt) {
  if (!trackIds || trackIds.length === 0) {
    toast(trText("utils.007"));
    return;
  }
  let blob;
  try {
    const res = await api(endpoint, {
      method: "POST",
      body: JSON.stringify({ track_ids: trackIds, name }),
    });
    blob = await res.blob();
  } catch (error) {
    toast(error.message || trText("manage.128"));
    return;
  }
  const a = document.createElement("a");
  const url = URL.createObjectURL(blob);
  a.href = url;
  a.download = `${name}.${fallbackExt}`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
  toast(trText("utils.008", trackIds.length));
}
