// Lightweight client-side i18n runtime (zero-build ES module).
// Loads local catalogues from /api/i18n/{locale} and updates live bindings on language change.

export const DEFAULT_LANGUAGE = "zh-CN";
export const LANGUAGES = ["zh-CN", "zh-TW", "en", "ja", "ko", "es", "fr", "de", "ru"];
const STORAGE_KEY = "encore_lang_v1";

const listeners = [];
const cache = new Map();
let messages = {};
let preference = loadPreference();
let activeLanguage = resolvePreference(preference);

function loadPreference() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === "auto" || LANGUAGES.includes(saved)) return saved;
  } catch {
    // ignore storage errors
  }
  return "auto";
}

function detectBrowserLanguage() {
  const candidates = Array.isArray(navigator.languages) && navigator.languages.length
    ? navigator.languages
    : [navigator.language];
  for (const raw of candidates) {
    const tag = String(raw || "").toLowerCase();
    if (!tag) continue;
    if (tag.startsWith("zh")) {
      if (/(?:^|[-_])(tw|hk|mo|hant)(?:$|[-_])/.test(tag)) return "zh-TW";
      return "zh-CN";
    }
    if (tag.startsWith("ja")) return "ja";
    if (tag.startsWith("ko")) return "ko";
    if (tag.startsWith("es")) return "es";
    if (tag.startsWith("fr")) return "fr";
    if (tag.startsWith("de")) return "de";
    if (tag.startsWith("ru")) return "ru";
    if (tag.startsWith("en")) return "en";
  }
  return candidates.some(Boolean) ? "en" : DEFAULT_LANGUAGE;
}

function resolvePreference(pref) {
  if (LANGUAGES.includes(pref)) return pref;
  return detectBrowserLanguage();
}

function escHtml(str) {
  return String(str ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function format(pattern, args) {
  if (!args.length) return pattern;
  return pattern.replace(/\{(\d+)\}/g, (_, idx) => {
    const val = args[Number(idx)];
    return val === undefined || val === null ? "" : String(val);
  });
}

export function getLanguage() {
  return activeLanguage;
}

export function getLanguagePreference() {
  return preference;
}

export function guideUrl() {
  return `/guide?lang=${encodeURIComponent(activeLanguage)}`;
}

export function trText(key, ...args) {
  const raw = messages[key];
  return format(typeof raw === "string" ? raw : key, args);
}

export function htmlMsg(key, ...args) {
  const raw = messages[key];
  const safeTemplate = escHtml(typeof raw === "string" ? raw : key);
  return format(safeTemplate, args);
}

export function onLanguage(fn) {
  listeners.push(fn);
  fn(activeLanguage);
}

function notifyListeners() {
  for (const fn of listeners) {
    fn(activeLanguage);
  }
}

export function applyStaticDom() {
  document.documentElement.lang = activeLanguage;
  document.documentElement.style.setProperty("--i18n-modified", JSON.stringify(trText("css.modified")));
  document.documentElement.style.setProperty("--i18n-swipe", JSON.stringify(trText("css.swipe")));

  document.querySelectorAll("[data-i18n]").forEach((el) => {
    // Do not overwrite an actively loaded track title when switching languages mid-playback.
    if (el.id === "player-title" && !document.body.classList.contains("player-idle")) return;
    el.textContent = trText(el.dataset.i18n);
  });
  document.querySelectorAll("[data-i18n-title]").forEach((el) => {
    el.title = trText(el.dataset.i18nTitle);
  });
  document.querySelectorAll("[data-i18n-aria-label]").forEach((el) => {
    el.setAttribute("aria-label", trText(el.dataset.i18nAriaLabel));
  });
  document.querySelectorAll(".side-tab").forEach((btn) => {
    const label = btn.getAttribute("aria-label");
    if (label) btn.title = label;
  });
  const collapse = document.getElementById("collapse-sidebar");
  if (collapse) {
    const compact = document.body.classList.contains("rail-only");
    collapse.title = compact ? trText("app.010") : trText("index.004");
    collapse.setAttribute("aria-label", collapse.title);
  }
}

async function fetchCatalogue(locale) {
  if (cache.has(locale)) return cache.get(locale);
  const res = await fetch(`/api/i18n/${encodeURIComponent(locale)}`, { cache: "no-store" });
  if (!res.ok) throw new Error(`Failed to load language catalogue: ${locale}`);
  const data = await res.json();
  cache.set(locale, data);
  return data;
}

export async function initLanguage() {
  activeLanguage = resolvePreference(preference);
  try {
    messages = await fetchCatalogue(activeLanguage);
  } catch {
    if (activeLanguage !== DEFAULT_LANGUAGE) {
      try {
        activeLanguage = DEFAULT_LANGUAGE;
        messages = await fetchCatalogue(DEFAULT_LANGUAGE);
      } catch {
        // Keep fallback keys if local server is unreachable
      }
    }
  }
  notifyListeners();
  applyStaticDom();
  return activeLanguage;
}

export async function setLanguage(nextPref) {
  const normalized = nextPref === "auto" || LANGUAGES.includes(nextPref) ? nextPref : "auto";
  const nextLocale = resolvePreference(normalized);
  const prevLocale = activeLanguage;
  const data = await fetchCatalogue(nextLocale);
  preference = normalized;
  try {
    localStorage.setItem(STORAGE_KEY, normalized);
  } catch {
    // ignore storage errors
  }
  activeLanguage = nextLocale;
  messages = data;
  notifyListeners();
  applyStaticDom();
  return prevLocale !== nextLocale;
}
