---
name: encore-localization
description: Maintain and extend Encore's multi-language localization (zh-CN, zh-TW, en, ja, ko, es, fr, de, ru, and new locales). Use whenever adding/modifying UI or viewer API copy, translating missing keys, or adding a new language.
---

# Encore Localization Workflow

Encore uses a **zero-build, offline-first localization architecture** backed by JSON message catalogues under `frontend/locales/<locale>/` and offline guide manuals under `docs/`.

Both local coding agents (primary) and GitHub Actions CI (`scripts/check_i18n.py`, safety net) enforce localization completeness.

---

## 1. Architecture & File Layout

| Path | Role |
| --- | --- |
| `frontend/locales/<locale>/*.json` | Shared catalogues read by both `backend/viewer/i18n.py` and `/api/i18n/{locale}` (`shell`, `browse`, `explore`, `editorial`, `almanac`, `service`, `taxonomy`) |
| `backend/viewer/i18n.py` | Request-scoped locale (`X-Encore-Language` header, `/guide?lang=...`), `msg(key, *args)`, and cross-language search `aliases(key)` |
| `frontend/i18n.js` | Client runtime: `trText`, `htmlMsg`, `onLanguage`, `initLanguage`, `setLanguage`, `guideUrl`, static DOM & CSS var sync |
| `docs/README.md`, `docs/guide.<locale>.md` | Offline listening guide manuals rendered by `backend/viewer/guide.py` |
| `scripts/check_i18n.py` | Automated validator run locally and in `.github/workflows/ci.yml` |

### Key Usage Conventions

- **Frontend plain text**: `trText("key", arg0, arg1)` — returns unescaped string (use in `textContent`, `toast()`, Canvas text, `aria-label` via DOM APIs).
- **Frontend HTML templates**: `htmlMsg("key", esc(arg0), arg1)` — HTML-escapes the template pattern first, then interpolates arguments (`{0}`, `{1}`, ...). **Never put `&lt;`, `&gt;`, `&amp;`, `&quot;` entities inside locale JSON values**; write plain `<`, `>`, `&`, `"`.
- **Static HTML (`frontend/index.html`)**: Use `data-i18n`, `data-i18n-title`, `data-i18n-aria-label`. Never hardcode visible text in `index.html`.
- **Backend viewer (`backend/viewer/*.py`)**: Use `msg("key", arg0, ...)`. Keep internal IDs, cluster `canonical_name`, and smart-list rule IDs language-independent.
- **Cross-language search**: Curated taxonomy labels and options are indexed via `aliases(...)` in `backend/viewer/i18n.py`; never rewrite original song metadata (`title`, `artist`, `album`) or user notes.

---

## 2. Translation Style & Terminology Rules

1. **Do NOT force-translate conventionally adopted terms.**
   If a genre, subgenre, instrument, production term, or audio concept is commonly used in its original English (or native) form in the target music community, keep it as-is rather than inventing an awkward literal translation.
   - Examples to preserve in Japanese & Chinese/English contexts as natural: `City Pop`, `J-Pop`, `K-Pop`, `Lo-Fi`, `Drum & Bass`, `House`, `Techno`, `Synthwave`, `Shoegaze`, `Post-Rock`, `R&B`, `BPM`, `EQ`, `FFmpeg`, `M3U`, `CSV`.
   - Use natural idiomatic local music terms where the target culture has an established equivalent (e.g. Japanese `渋谷系`, `劇伴`, `弾き語り`, `打ち込み`, `生音`).
2. **Preserve brand identity & visual typography.**
   Keep Encore's English editorial display marks (`Encore`, `Astra`, `Opus`, `Neon`, `Bridge`, `Crate`, `Settings`) intact; translate the adjacent localized titles and descriptions naturally.
3. **Preserve placeholders and formatting strictly.**
   Every `{0}`, `{1}`, ... placeholder in `zh-CN` must appear with the exact same index set in every target locale.
4. **Match tone to Encore's aesthetic.**
   Concise, warm, editorial, and musically literate — avoid robotic UI jargon or stiff literal calques.

---

## 3. Preferred Translation Model (Gemini First)

When generating or updating translations:

1. **Prefer Gemini models** for translation quality and music-terminology fluency.
   - Inside **T3 Code**: check `orchestrator_capabilities` and delegate translation batches to a Gemini model (or translate directly if you are already running on Gemini).
   - Running locally outside T3 Code: invoke Gemini through the local `agy` CLI when available.
2. **Never use the user's music-analysis Gemini API key / quota** (`GEMINI_API_KEY` or saved DPAPI key) or modify real music libraries for localization work.
3. Runtime language switching in Encore is **100% offline** — never call translation APIs at runtime.

---

## 4. Day-to-Day Developer / Agent Workflow

Whenever adding or changing UI or viewer backend copy:

1. Add or edit the source string in `frontend/locales/zh-CN/<domain>.json` (never hardcode Chinese in JS/HTML/CSS/Python viewer code).
2. Run the checker to identify missing keys or mismatches:
   ```bash
   python scripts/check_i18n.py --json
   ```
3. Translate all missing or modified keys into every active target locale (`en`, `ja`, ...) using Gemini following Section 2.
4. Re-run validation and offline tests:
   ```bash
   python scripts/check_i18n.py
   python -m unittest discover -s tests -v -b
   ```

---

## 5. Adding a New Language (e.g. `ko`, `zh-TW`)

1. Copy the file structure of `frontend/locales/zh-CN/` into `frontend/locales/<locale>/` and translate all domain JSON files with Gemini following Section 2.
2. Translate `docs/README.md` into `docs/guide.<locale>.md` (keep `## ` headings so `/guide` renders the table of contents).
3. Register `<locale>` in:
   - `backend/viewer/i18n.py` (`LANGUAGES`)
   - `backend/viewer/guide.py` (`manual` map)
   - `frontend/i18n.js` (`LANGUAGES` and `detectBrowserLanguage()`)
   - `frontend/settings.js` (`#language-select` `<option>`)
   - `scripts/check_i18n.py` (`ALLOWED_JS_FILES["settings.js"]` if the native language label contains CJK)
4. Verify with `python scripts/check_i18n.py` and `python -m unittest discover -s tests -v -b`.
