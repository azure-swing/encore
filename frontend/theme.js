/**
 * Encore Theme Controller — light and dark modes.
 * Synchronizes DOM data-theme, localStorage persistence, and all Canvas visualizations.
 */

const THEME_STORAGE_KEY = "encore_theme_v2";

function normalizeTheme(raw) {
  if (raw === "dark" || raw === "obsidian") return "dark";
  return "light";
}

export function getTheme() {
  const attr = document.documentElement.dataset.theme;
  if (attr === "light" || attr === "dark") return attr;
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (saved) return normalizeTheme(saved);
  } catch {
    // ignore storage errors
  }
  return "light";
}

function isDarkTheme() {
  return getTheme() === "dark";
}

export function applyTheme(theme, { persist = true, emit = true } = {}) {
  const next = normalizeTheme(theme);
  document.documentElement.dataset.theme = next;
  document.documentElement.style.colorScheme = next === "dark" ? "dark" : "light";
  if (persist) {
    try {
      localStorage.setItem(THEME_STORAGE_KEY, next);
    } catch {
      // ignore
    }
  }
  const btn = document.getElementById("theme-toggle-btn");
  if (btn) {
    btn.querySelectorAll("[data-theme-opt]").forEach((el) => {
      const active = el.dataset.themeOpt === next;
      el.classList.toggle("active", active);
      el.setAttribute("aria-pressed", String(active));
    });
  }
  if (emit) {
    window.dispatchEvent(new CustomEvent("encore:themechange", { detail: { theme: next } }));
  }
  return next;
}

export function initTheme() {
  return applyTheme(getTheme(), { persist: false, emit: false });
}

export function onThemeChange(fn) {
  const handler = (ev) => fn(ev.detail?.theme || getTheme());
  window.addEventListener("encore:themechange", handler);
  return () => window.removeEventListener("encore:themechange", handler);
}

/**
 * Keep canvas backgrounds in sync with the surrounding workspace.
 */
export function getCanvasTheme(dark = isDarkTheme()) {
  return dark
    ? {
        dark: true,
        bg: "#151618",
        bgCenter: "#1a1b1d",
        bgEdge: "#141516",
        surface: "#202123",
        ink: "#f1f4fa",
        inkSoft: "rgba(241, 244, 250, 0.74)",
        inkMuted: "rgba(241, 244, 250, 0.44)",
        grid: "rgba(255, 255, 255, 0.055)",
        gridStrong: "rgba(255, 255, 255, 0.11)",
        accent: "#7b9cff",
        accentSoft: "rgba(123, 156, 255, 0.16)",
        accentLine: "rgba(123, 156, 255, 0.56)",
        pillBg: "rgba(20, 25, 36, 0.86)",
        tipBg: "rgba(24, 29, 40, 0.96)",
        tipBorder: "rgba(255, 255, 255, 0.12)",
        discEdge: "rgba(235, 240, 250, 0.24)",
        discHole: "#151618",
        sleeveShadow: "rgba(0, 0, 0, 0.64)",
        sleeveBorder: "rgba(255, 255, 255, 0.16)",
        focusStroke: "#ffffff",
        outOfPl: "#4d5568",
      }
    : {
        dark: false,
        bg: "#f7f7f7",
        bgCenter: "#ffffff",
        bgEdge: "#f5f5f5",
        surface: "#ffffff",
        ink: "#191a1c",
        inkSoft: "rgba(17, 21, 32, 0.70)",
        inkMuted: "rgba(17, 21, 32, 0.42)",
        grid: "rgba(20, 28, 52, 0.05)",
        gridStrong: "rgba(20, 28, 52, 0.10)",
        accent: "#355bc0",
        accentSoft: "rgba(53, 91, 192, 0.10)",
        accentLine: "rgba(53, 91, 192, 0.52)",
        pillBg: "rgba(255, 255, 255, 0.90)",
        tipBg: "rgba(255, 255, 255, 0.97)",
        tipBorder: "rgba(20, 28, 52, 0.09)",
        discEdge: "rgba(17, 21, 32, 0.76)",
        discHole: "#f7f7f7",
        sleeveShadow: "rgba(16, 24, 48, 0.14)",
        sleeveBorder: "rgba(20, 28, 52, 0.10)",
        focusStroke: "#111520",
        outOfPl: "#c2c9d9",
      };
}

/**
 * Adjust bright pastel pigments slightly on light backgrounds for clean legibility.
 */
export function adaptPigment(hex, dark = isDarkTheme()) {
  if (!hex || typeof hex !== "string" || !hex.startsWith("#") || hex.length < 7) {
    return dark ? "#7b9cff" : "#3659e3";
  }
  if (dark) return hex;
  const r = parseInt(hex.slice(1, 3), 16);
  const g = parseInt(hex.slice(3, 5), 16);
  const b = parseInt(hex.slice(5, 7), 16);
  const lum = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
  const factor = lum > 0.7 ? 0.62 : lum > 0.56 ? 0.78 : 0.92;
  const nr = Math.round(r * factor);
  const ng = Math.round(g * factor);
  const nb = Math.round(b * factor);
  return `#${((1 << 24) + (nr << 16) + (ng << 8) + nb).toString(16).slice(1)}`;
}
