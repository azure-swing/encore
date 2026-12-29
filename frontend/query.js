import { api, esc, toast } from "./utils.js";
import { player } from "./player.js";

const TEMPO_FILTERS = [
  { type: "bpm", id: "bpm_slow", label: "≤95 BPM", max: 95 },
  { type: "bpm", id: "bpm_fast", label: "≥140 BPM", min: 140 },
];

const FACET_PRESETS = [
  { lbl: "又快又忧郁", conds: [{ type: "score", id: "axis_valence", label: "偏低沉", min: 0.0, max: 2.0 }, { type: "bpm", id: "bpm_fast", label: "快速 (≥140 BPM)", min: 140, max: 999 }] },
  { lbl: "适合深夜兜风", conds: [{ type: "score", id: "scene_night_drive", label: "深夜兜风", min: 3.2, max: 5 }] },
  { lbl: "有弦乐的励志歌", conds: [{ type: "tag", id: "mood_empowering", label: "励志昂扬", mode: "loose" }, { type: "tag", id: "inst_strings_swell", label: "管弦弦乐", mode: "loose" }] },
  { lbl: "复古 80/90s 质感", conds: [{ type: "score", id: "vintage_texture", label: "复古年代感", min: 2.2, max: 5 }] },
  { lbl: "我收藏的歌", conds: [{ type: "favorite", id: "favorite", label: "我的收藏" }] },
];

const EMBED_PRESETS = [
  "安静的木吉他与人声，像周末早晨阳光洒在桌面",
  "像电影结尾字幕缓缓升起时的宏大管弦配乐",
  "低沉微醺的合成器与贝斯，适合深夜独处",
  "鼓点干净利落、充满推进感的高能量现场",
  "轻柔摇摆的爵士律动，适合夜晚咖啡馆放松",
];

function fileToResizedDataUrl(file, maxEdge = 1280) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error("读取图片失败"));
    reader.onload = () => {
      const dataUrl = String(reader.result || "");
      const img = new Image();
      img.onerror = () => resolve(dataUrl);
      img.onload = () => {
        const w = img.naturalWidth || img.width;
        const h = img.naturalHeight || img.height;
        if (!w || !h || (w <= maxEdge && h <= maxEdge && file.size <= 1.2 * 1024 * 1024)) {
          resolve(dataUrl);
          return;
        }
        const scale = Math.min(1, maxEdge / Math.max(w, h));
        const cw = Math.max(1, Math.round(w * scale));
        const ch = Math.max(1, Math.round(h * scale));
        const canvas = document.createElement("canvas");
        canvas.width = cw;
        canvas.height = ch;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0, cw, ch);
        resolve(canvas.toDataURL("image/jpeg", 0.86));
      };
      img.src = dataUrl;
    };
    reader.readAsDataURL(file);
  });
}

function formatScoreRange(c) {
  if (c.type !== "score") return "";
  const min = Number(c.min ?? 0);
  const max = Number(c.max ?? 5);
  if (min <= 0.01 && max < 4.99) return ` ≤ ${max}`;
  if (min > 0.01 && max >= 4.99) return ` ≥ ${min}`;
  if (min > 0.01 && max < 4.99) return ` ${min}–${max}`;
  return "";
}

export class QueryView {
  constructor(rootEl, { onRoam, onInspect, selection, getCovers }) {
    this.root = rootEl;
    this.onRoam = onRoam;
    this.getCovers = getCovers;
    this.mode = "embed"; // "embed" | "facets"

    // Facet query state
    this.conditions = [];
    this.text = "";
    this.sort = "match";
    this.res = { total: 0, items: [], rescues: [], split_hint: null };

    // Multimodal embedding query state
    this.embedText = "";
    this.calibrateImage = true;
    this.localOnly = false;
    try { this.localOnly = localStorage.getItem("encore.localOnly") === "1"; } catch {}
    this.embedImageUrl = null;
    this.embedLimit = 30;
    this.embedLoading = false;
    this.embedError = "";
    this.embedRes = null; // { mode, model, prompt_tokens, total, items }

    this.selection = selection;
    this.onInspect = onInspect;
    this.queryRequest = 0;
    this.embedRequest = 0;
    this.countsRequest = 0;
    this.presetCounts = null; // number[] matching [...FACET_PRESETS, ...TEMPO_FILTERS]
    this.dismissed = new Set();
    this.cursor = 0;
    this.imageRequest = 0;
    window.addEventListener("keydown", e => this._onKey(e));
    this.activePlaylist = null;
  }

  setPlaylistScope(pl) {
    const prevId = this.activePlaylist?.id || null;
    this.activePlaylist = pl && Array.isArray(pl.track_ids) && pl.track_ids.length > 0 ? pl : null;
    const nextId = this.activePlaylist?.id || null;
    if (prevId !== nextId) {
      this.queryRequest++;
      this.embedRequest++;
      this.countsRequest++;
      this.presetCounts = null;
      this.embedLoading = false;
      this.embedRes = null;
      this.dismissed.clear();
      this.res = { total: 0, items: [], rescues: [], split_hint: null };
    }
  }

  async openWithCondition(cond = null, replace = false) {
    this.mode = "facets";
    if (replace) {
      this.conditions = [];
      this.text = "";
    }
    if (cond) {
      const exists = this.conditions.some((c) => c.type === cond.type && c.id === cond.id);
      if (!exists) this.conditions.push(cond);
    }
    this.dismissed.clear();
    await this.run();
  }

  async openWithQuery(queryObj = null) {
    this.mode = "facets";
    const conds = Array.isArray(queryObj?.conditions) ? queryObj.conditions : [];
    this.conditions = conds.map((c) => ({ ...c }));
    this.text = String(queryObj?.text || "");
    this.sort = "match";
    this.dismissed.clear();
    await this.run();
  }

  async ensureLoaded() {
    if (this.mode === "facets" && !this.res.items.length) {
      await this.run();
    } else {
      this.render();
    }
  }

  async _loadPresetCounts() {
    const request = ++this.countsRequest;
    const groups = [
      ...FACET_PRESETS.map((p) => p.conds),
      ...TEMPO_FILTERS.map((f) => [f]),
    ];
    try {
      const data = await api("/api/query/counts", {
        method: "POST",
        body: JSON.stringify({
          groups,
          playlist_id: this.activePlaylist?.id ?? null,
        }),
      });
      if (request !== this.countsRequest) return;
      if (Array.isArray(data?.counts) && data.counts.length === groups.length) {
        this.presetCounts = data.counts;
        if (this.mode === "facets") this._applyPresetCounts();
      }
    } catch {
      // Keep presets usable without counts if the endpoint fails
    }
  }

  _applyPresetCounts() {
    const counts = this.presetCounts;
    if (!counts) return;
    this.root.querySelectorAll("[data-preset]").forEach((btn) => {
      const i = Number(btn.dataset.preset);
      const n = counts[i];
      if (typeof n !== "number") return;
      btn.hidden = n === 0;
      const badge = btn.querySelector(".dim");
      if (badge) badge.textContent = String(n);
    });
    this.root.querySelectorAll("[data-tempo]").forEach((btn) => {
      const i = Number(btn.dataset.tempo);
      const n = counts[FACET_PRESETS.length + i];
      if (typeof n !== "number") return;
      const active = btn.getAttribute("aria-pressed") === "true";
      btn.hidden = n === 0 && !active;
      const badge = btn.querySelector(".dim");
      if (badge) badge.textContent = String(n);
    });
  }

  async run() {
    const request = ++this.queryRequest;
    this._loadPresetCounts();
    if (this.mode === "facets" && !this.root.querySelector("#query-facet-input")) {
      this.root.innerHTML = '<div class="container muted" role="status">正在筛选歌曲…</div>';
    }
    try {
      const result = await api("/api/query", {
        method: "POST",
        body: JSON.stringify({
          conditions: this.conditions, text: this.text, sort: this.sort,
          limit: 80, playlist_id: this.activePlaylist?.id ?? null,
        }),
      });
      if (request !== this.queryRequest) return;
      this.res = result;
      this.cursor = 0;
      if (this.mode === "facets") this.render();
    } catch {
      if (request !== this.queryRequest || this.mode !== "facets") return;
      this.res = { total: 0, items: [], rescues: [], split_hint: null };
      this.render();
      this.root.querySelector(".q-empty").textContent = "找歌暂时不可用，请稍后重新筛选。";
    }
  }

  async runEmbed() {
    const text = this.embedText.trim();
    if (!text && !this.embedImageUrl) {
      toast("请先输入一段描述或上传/粘贴一张图片");
      return;
    }
    if (this.embedLoading) return;
    if (this.localOnly && !text) return toast("本地检索需要歌名、艺人或标签关键词");
    const request = ++this.embedRequest;
    this.embedLoading = true;
    this.embedRes = null;
    this.embedError = "";
    this.dismissed.clear();
    this.render();
    try {
      const result = await api("/api/query/embed", {
        method: "POST",
        body: JSON.stringify({
          text,
          local_only: this.localOnly,
          image_data_url: this.localOnly ? null : this.embedImageUrl || null,
          calibrate_image: this.calibrateImage,
          limit: this.embedLimit,
          playlist_id: this.activePlaylist ? this.activePlaylist.id : null,
        }),
      });
      if (request !== this.embedRequest) return;
      this.embedRes = result;
      this.cursor = 0;
    } catch (err) {
      if (request !== this.embedRequest) return;
      this.embedError = err.message || "找歌暂时不可用，请重试";
    } finally {
      if (request === this.embedRequest) {
        this.embedLoading = false;
        if (this.mode === "embed") this.render();
      }
    }
  }

  async _acceptImageFile(file) {
    if (this.localOnly) return toast("图片匹配需要关闭「仅本地」");
    if (!file || !file.type.startsWith("image/")) {
      toast("请上传图片文件（PNG / JPG / WebP）");
      return;
    }
    const request = ++this.imageRequest;
    try {
      const dataUrl = await fileToResizedDataUrl(file, 1280);
      if (request !== this.imageRequest) return;
      this.embedImageUrl = dataUrl;
      this.embedError = "";
      if (this.mode === "embed") this.render();
    } catch (err) {
      toast(`图片处理失败：${err.message}`);
    }
  }

  _visibleItems() {
    const src = this.mode === "embed" ? (this.embedRes?.items || []) : (this.res?.items || []);
    return src.filter((t) => !this.dismissed.has(t.id));
  }

  _onKey(e) {
    if (!this.root.classList.contains("active")) return;
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey || e.isComposing) return;
    if (document.querySelector("dialog[open], .crate-card-modal, #spotlight-modal:not(.hidden)")) return;
    if (["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement?.tagName)) return;
    if (document.activeElement?.closest("#right-inspector")) return;
    if (e.key === " " && document.activeElement?.matches("button, summary")) return;
    const list = this._visibleItems();
    if (list.length === 0) return;

    if (e.key === "ArrowDown") {
      e.preventDefault();
      this.cursor = Math.min(list.length - 1, this.cursor + 1);
      this._updateCursor(true);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      this.cursor = Math.max(0, this.cursor - 1);
      this._updateCursor(true);
    } else if (e.key === " ") {
      e.preventDefault();
      player.play(list[this.cursor], { queue: list });
    } else if (e.key === "ArrowRight") {
      e.preventDefault();
      player.seekRelative(10);
    } else if (e.key.toLowerCase() === "y") {
      const t = list[this.cursor];
      if (t && !this.selection.has(t.id)) this.selection.toggle(t);
    } else if (e.key.toLowerCase() === "n") {
      this.dismissed.add(list[this.cursor].id);
      this.cursor = Math.max(0, Math.min(this._visibleItems().length - 1, this.cursor));
      this.render();
    }
  }

  _updateCursor(focus = false) {
    this.root.querySelectorAll(".q-row").forEach((el, idx) => {
      el.classList.toggle("cursor", idx === this.cursor);
      if (idx === this.cursor) {
        if (focus) el.focus({ preventScroll: true });
        el.scrollIntoView({ block: "nearest" });
      }
    });
  }

  _renderResultRows(list, isEmbed) {
    if (!list.length) {
      if (this.dismissed.size) return `<div class="q-empty">没有可显示的歌曲 <button class="btn sm" id="q-restore">恢复略过的歌曲</button></div>`;
      return `<p class="q-empty">没有匹配的歌曲，试试减少条件或切换歌单。</p>`;
    }
    return list.map((t, idx) => {
      const reasons = t.hit_reasons?.length ? t.hit_reasons : (t.top_moods || []).map(m => m.name);
      const bpm = t.bpm ? `${Math.round(t.bpm)} BPM` : "";
      const value = isEmbed
        ? `<div class="q-sim" title="听感契合度"><div class="q-sim-track"><span class="q-sim-fill" style="width:${Math.round((t.rel_score || 0) * 100)}%"></span></div>${Number(t.similarity || 0).toFixed(3)}</div>`
        : `<span class="q-tempo mono">${esc(bpm || t.language_zh)}</span>`;
      return `<div class="q-row ${idx === this.cursor ? "cursor" : ""}" tabindex="-1" data-row-idx="${idx}" data-preview-id="${t.id}">
        <button type="button" class="q-play" data-play-idx="${idx}" aria-label="播放《${esc(t.title)}》">
          <img class="q-cover" src="${esc(t.cover_url)}" loading="lazy" alt="">
        </button>
        <button type="button" class="q-name" data-inspect="${t.id}" title="查看《${esc(t.title)}》的档案">
          <strong>${esc(t.title)}</strong><span>${esc(t.artist)}${isEmbed && bpm ? " · " + bpm : ""}</span>
        </button>
        <div class="q-reasons">${reasons.slice(0, 2).map(lbl => `<span class="chip">${esc(lbl)}</span>`).join("")}</div>
        ${value}
        <div class="q-actions">
          ${this.selection.button(t)}
          <button class="q-roam" data-roam-id="${t.id}" title="从这首歌漫游" aria-label="从这首歌漫游">
            <svg viewBox="0 0 20 20" width="17" height="17" stroke="currentColor" fill="none" stroke-width="1.45"><circle cx="10" cy="10" r="3"/><circle cx="4" cy="4" r="2"/><circle cx="16" cy="5" r="2"/><circle cx="15" cy="16" r="2"/><path d="M5.5 5.5 8 8m4 0 2.5-2M12 12l2 2.5"/></svg>
            <span>漫游</span>
          </button>
        </div>
      </div>`;
    }).join("");
  }

  _renderCovers() {
    const covers = this.getCovers();
    if (!covers.length) return "";
    return `<div class="find-fan" role="group" aria-label="查看曲库中的唱片">
      ${covers.map((track, i) => {
        const k = i - (covers.length - 1) / 2;
        const t = k / 8;
        const style = `--fan-offset:${k};--fan-y:${t * t * 40}%;--fan-roll:${t * 29}deg;--fan-rank:${Math.round(20 - Math.abs(k))};--fan-wait:${Math.round(Math.abs(k) * 23)}ms`;
        return `<button type="button" style="${style}" data-inspect="${track.id}" data-preview-id="${track.id}"
          title="${esc(track.title)} · ${esc(track.artist)}" aria-label="查看《${esc(track.title)}》 · ${esc(track.artist)}">
          <img src="${esc(track.cover_url)}" alt="" draggable="false" decoding="async">
        </button>`;
      }).join("")}
    </div>`;
  }

  _renderEmbedMain(list, landing) {
    const presets = this.localOnly
      ? [...new Set(this.getCovers().map(t => t.artist).filter(a => a && a !== "未知艺人"))].slice(0, 4)
      : EMBED_PRESETS;
    const modeLabel = { local: "本地关键词", text: "文字", image: "图片", multimodal: "文字 + 图片" };
    return `
      ${landing ? this._renderCovers() : ""}
      <label class="embed-prompt" for="embed-text-input">想听什么样的歌？</label>
      <div class="embed-card" id="embed-drop-zone">
        <div class="embed-inputs ${this.localOnly ? "local-only" : ""}">
          <div class="embed-text-wrap">
            <textarea
              id="embed-text-input" maxlength="4000"
              class="embed-textarea" aria-label="描述你想听的画面、氛围或情绪"
              rows="3"
              placeholder="${this.localOnly ? "输入歌名、艺人、专辑或标签关键词…" : "写一段画面、氛围或情绪，也可以粘贴一张图…"}"
            >${esc(this.embedText)}</textarea>
          </div>

          <div class="embed-img-slot ${this.embedImageUrl ? "has-img" : ""}" id="embed-img-slot">
            ${
              this.embedImageUrl
                ? `<img src="${this.embedImageUrl}" alt="参考图片" />
                   <button class="embed-img-rm" id="embed-img-rm" type="button" title="移除图片">×</button>`
                : `<button class="embed-img-pick" id="embed-img-pick" type="button">
                     <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.6"><rect x="3" y="4" width="18" height="16" rx="3"/><circle cx="8.5" cy="9.5" r="1.5"/><path d="m21 15-5-5-11 10"/></svg>
                     <span>上传或拖入图片</span>
                   </button>`
            }
            <input type="file" id="embed-file-input" accept="image/*" hidden />
          </div>
        </div>

        <div class="embed-bar">
          <div class="embed-hint dim">
            <label class="query-local" title="只在当前曲库里检索歌名、艺人、专辑和标签，不发送给 Gemini">
              <input type="checkbox" id="embed-local" ${this.localOnly ? "checked" : ""} ${this.embedLoading ? "disabled" : ""}>
              仅本地
            </label>
            <label id="embed-calibration" title="自动修正图片与音乐之间的跨模态偏差，让氛围匹配更准确" ${!this.embedImageUrl || this.embedText.trim() ? "hidden" : ""}>
              <input type="checkbox" id="embed-calibrate" ${this.calibrateImage ? "checked" : ""} ${this.embedLoading ? "disabled" : ""}>
              以图找歌校准
            </label>
          </div>
          <div class="embed-options">
            <select id="embed-limit" aria-label="结果数量" class="lib-select">
              ${[15, 30, 50].map((n) => `<option value="${n}" ${this.embedLimit === n ? "selected" : ""}>前 ${n} 首</option>`).join("")}
            </select>
            <button class="btn ghost sm" id="embed-clear-btn" ${this.embedText || this.embedImageUrl ? "" : "hidden"} ${this.embedLoading ? "disabled" : ""}>清空</button>
            <button class="btn primary sm" id="embed-run-btn" ${this.embedLoading ? "disabled" : ""}>
              ${this.embedLoading ? "匹配中…" : "开始匹配"}
            </button>
          </div>
        </div>
      </div>

      <div class="q-presets">
        ${presets.map(
          p => `<button class="chip clickable" data-embed-preset>${esc(p)}</button>`
        ).join("")}
      </div>

      <p class="query-privacy">${this.localOnly
        ? "仅检索歌名、艺人、专辑和已有标签，图片不会参与匹配。"
        : "在线匹配会将本次描述和所选图片发送给 Gemini。缺少密钥或向量时，文字自动改用本地检索。"}</p>
      ${
        this.embedError
          ? `<div class="query-hint-bar" style="border-color:var(--coral);color:var(--coral);">
              <span>${esc(this.embedError)}</span>
            </div>`
          : ""
      }

      ${
        this.embedLoading
          ? `<div class="dim" style="padding:28px 0;text-align:center;font-size:13px;">${this.localOnly ? "正在检索本地曲库…" : "正在匹配曲库…"}</div>`
          : this.embedRes
            ? `
              <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;gap:12px;flex-wrap:wrap;">
                <div class="muted tnum" style="font-size:13px;">
                  ${esc(modeLabel[this.embedRes.mode] || "语义")}匹配 · <strong style="color:var(--text)">${list.length}</strong> 首
                </div>
              </div>
              ${this.embedRes.notice ? `<p class="query-local-note" role="status">${esc(this.embedRes.notice)}</p>` : ""}
              <div class="query-results">${this._renderResultRows(list, this.embedRes.mode !== "local")}</div>
            `
            : ""
      }
    `;
  }

  _renderFacetsMain(list) {
    const r = this.res;
    return `
      <div class="query-input-box">
        ${this.conditions
          .map(
            (c, idx) => `
          <span class="active-cond-chip">
            <span>${esc(c.label)}${esc(formatScoreRange(c))}</span>
            <button data-drop-cond="${idx}" title="移除条件">×</button>
          </span>
        `
          )
          .join("")}
        ${this.text ? `<span class="active-cond-chip">${esc(this.text)}<button data-drop-text title="移除关键词">×</button></span>` : ""}
        <input class="query-input" id="query-facet-input" role="combobox" aria-controls="query-suggest-tray" aria-expanded="false" aria-autocomplete="list" placeholder="搜歌名、艺人或添加标签…" aria-label="搜索曲库或添加标签" autocomplete="off" />
        <div class="suggest-tray hidden" id="query-suggest-tray" role="listbox" aria-label="匹配的搜索条件"></div>
      </div>

      <div class="q-presets">
        ${FACET_PRESETS.map((p, i) => {
          const n = this.presetCounts?.[i];
          const hidden = n === 0 ? "hidden" : "";
          const badge = typeof n === "number" ? ` <span class="dim tnum">${n}</span>` : ' <span class="dim tnum"></span>';
          return `<button class="chip clickable" data-preset="${i}" ${hidden}>${esc(p.lbl)}${badge}</button>`;
        }).join("")}
        ${TEMPO_FILTERS.map((f, i) => {
          const pressed = this.conditions.some(c => c.id === f.id);
          const n = this.presetCounts?.[FACET_PRESETS.length + i];
          const hidden = n === 0 && !pressed ? "hidden" : "";
          const badge = typeof n === "number" ? ` <span class="dim tnum">${n}</span>` : ' <span class="dim tnum"></span>';
          return `<button class="chip clickable" data-tempo="${i}" aria-pressed="${pressed}" ${hidden}>${f.label}${badge}</button>`;
        }).join("")}
        ${this.conditions.length || this.text ? `<button class="chip clickable" id="query-clear-all" style="color:var(--coral)">清空条件</button>` : ""}
      </div>

      <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:10px;gap:12px;">
        <div class="muted tnum" style="font-size:13px;">命中 <strong style="color:var(--text)">${r.total}</strong> 首</div>
        <select id="query-sort" class="lib-select" aria-label="结果排序">
          <option value="match" ${this.sort === "match" ? "selected" : ""}>按契合度</option>
          <option value="energy" ${this.sort === "energy" ? "selected" : ""}>按能量从高到低</option>
          <option value="valence" ${this.sort === "valence" ? "selected" : ""}>按明朗度从高到低</option>
          <option value="bpm_desc" ${this.sort === "bpm_desc" ? "selected" : ""}>按速度从快到慢</option>
          <option value="bpm_asc" ${this.sort === "bpm_asc" ? "selected" : ""}>按速度从慢到快</option>
        </select>
      </div>

      ${
        r.total === 0 && r.rescues.length > 0
          ? `<div class="query-hint-bar">
              <span>没有同时满足这些条件的歌。试试放宽：</span>
              <div style="display:flex;gap:6px;flex-wrap:wrap;">
                ${r.rescues.map((x) => `<button class="btn sm ghost" data-rescue="${x.drop_index}">去掉「${esc(x.label)}」可得 ${x.would_match} 首</button>`).join("")}
              </div>
            </div>`
          : r.split_hint
          ? `<div class="query-hint-bar">
              <span>按「<strong>${esc(r.split_hint.label)}</strong>」缩小范围</span>
              <button class="btn sm ghost" id="query-apply-split">只看 ≥ ${r.split_hint.median}</button>
            </div>`
          : ""
      }

      <div class="query-results">${this._renderResultRows(list, false)}</div>
    `;
  }

  render() {
    const list = this._visibleItems();
    const landing = this.mode === "embed" && !this.embedRes && !this.embedLoading;

    this.root.innerHTML = `
      <div class="container query-page${landing ? " query-landing" : ""}">
        <header class="query-toolbar">
          <h1 class="section-title"><i lang="en">Find</i> 找歌</h1>
          <div class="lib-seg" role="group" aria-label="找歌方式">
            <button class="lib-seg-btn ${this.mode === "embed" ? "active" : ""}" aria-pressed="${this.mode === "embed"}" data-qmode="embed">语义找歌</button>
            <button class="lib-seg-btn ${this.mode === "facets" ? "active" : ""}" aria-pressed="${this.mode === "facets"}" data-qmode="facets">标签筛选</button>
          </div>
          ${this.selection.trigger("query-selection")}
        </header>
        ${this.activePlaylist ? `<p class="q-scope">当前歌单 · ${esc(this.activePlaylist.name)}　${this.activePlaylist.matched_count} 首</p>` : ""}
        <div class="query-layout">
          ${this.dismissed.size && list.length ? `<button id="q-restore" class="am-text-btn">恢复略过的 ${this.dismissed.size} 首</button>` : ""}
          ${this.mode === "embed" ? this._renderEmbedMain(list, landing) : this._renderFacetsMain(list)}
        </div>
      </div>
    `;
    this._bindEvents(list);
  }

  _bindEvents(list) {
    this.root.querySelectorAll("[data-qmode]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const next = btn.dataset.qmode;
        if (next === this.mode) return;
        this.mode = next;
        this.cursor = 0;
        this.dismissed.clear();
        this.root.closest("main").scrollTop = 0;
        if (next === "facets" && !this.res.items.length) {
          await this.run();
        } else {
          this.render();
        }
      });
    });

    if (this.mode === "embed") {
      const ta = this.root.querySelector("#embed-text-input");
      const zone = this.root.querySelector("#embed-drop-zone");
      const fileInput = this.root.querySelector("#embed-file-input");

      this.root.querySelector("#embed-local")?.addEventListener("change", e => {
        this.localOnly = e.target.checked;
        try { localStorage.setItem("encore.localOnly", this.localOnly ? "1" : "0"); } catch {}
        if (this.localOnly) {
          this.imageRequest++;
          this.embedImageUrl = null;
        }
        this.embedRes = null;
        this.embedError = "";
        this.render();
      });
      this.root.querySelector("#embed-calibrate")?.addEventListener("change", (e) => {
        this.calibrateImage = e.target.checked;
      });
      ta?.addEventListener("input", () => {
        this.embedText = ta.value;
        this.root.querySelector("#embed-clear-btn").hidden = !ta.value && !this.embedImageUrl;
        const imageOnly = Boolean(this.embedImageUrl && !ta.value.trim());
        const calEl = this.root.querySelector("#embed-calibration");
        if (calEl) calEl.hidden = !imageOnly;
      });
      ta?.addEventListener("keydown", (e) => {
        if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
          e.preventDefault();
          this.embedText = ta.value;
          this.runEmbed();
        }
      });
      ta?.addEventListener("paste", (e) => {
        const items = e.clipboardData?.items || [];
        for (const it of items) {
          if (it.type && it.type.startsWith("image/")) {
            const f = it.getAsFile();
            if (f) {
              e.preventDefault();
              this._acceptImageFile(f);
              break;
            }
          }
        }
      });

      this.root.querySelector("#embed-img-pick")?.addEventListener("click", () => fileInput?.click());
      fileInput?.addEventListener("change", () => {
        const f = fileInput.files?.[0];
        if (f) this._acceptImageFile(f);
      });
      this.root.querySelector("#embed-img-rm")?.addEventListener("click", () => {
        this.imageRequest++;
        this.embedImageUrl = null;
        this.render();
      });

      if (zone) {
        zone.addEventListener("dragover", (e) => {
          e.preventDefault();
          zone.classList.add("drag-over");
        });
        zone.addEventListener("dragleave", (e) => {
          if (!zone.contains(e.relatedTarget)) zone.classList.remove("drag-over");
        });
        zone.addEventListener("drop", (e) => {
          e.preventDefault();
          zone.classList.remove("drag-over");
          const f = e.dataTransfer?.files?.[0];
          if (f) this._acceptImageFile(f);
        });
      }

      this.root.querySelector("#embed-limit")?.addEventListener("change", (e) => {
        this.embedLimit = Number(e.target.value) || 30;
      });
      this.root.querySelector("#embed-clear-btn")?.addEventListener("click", () => {
        this.embedText = "";
        this.imageRequest++;
        this.embedImageUrl = null;
        this.embedError = "";
        this.embedRes = null;
        this.render();
      });
      this.root.querySelector("#embed-run-btn")?.addEventListener("click", () => {
        if (ta) this.embedText = ta.value;
        this.runEmbed();
      });
      this.root.querySelectorAll("[data-embed-preset]").forEach((btn) => {
        btn.addEventListener("click", () => {
          this.embedText = btn.textContent;
          this.runEmbed();
        });
      });
    } else {
      const input = this.root.querySelector("#query-facet-input");
      const tray = this.root.querySelector("#query-suggest-tray");
      let timer = null;

      let option = -1;
      let generation = 0;
      const closeSuggestions = () => {
        clearTimeout(timer);
        generation++;
        option = -1;
        tray.classList.add("hidden");
        input.setAttribute("aria-expanded", "false");
        input.removeAttribute("aria-activedescendant");
      };
      const searchText = () => {
        closeSuggestions();
        this.text = input.value.trim();
        this.dismissed.clear();
        this.run();
      };
      const addCondition = item => {
        if (item.type === "bpm") this.conditions = this.conditions.filter(c => c.type !== "bpm");
        if (!this.conditions.some(c => c.type === item.type && c.id === item.id && c.value === item.value)) {
          this.conditions.push(item);
        }
        input.value = "";
        closeSuggestions();
        this.dismissed.clear();
        this.run();
      };
      const loadSuggest = async val => {
        const request = ++generation;
        const response = await api(`/api/facets/suggest?q=${encodeURIComponent(val)}&limit=16`).catch(() => null);
        if (generation !== request || document.activeElement !== input || input.value !== val) return;
        const items = response?.items || [];
        tray.innerHTML = val.trim() ? `<button class="suggest-item" tabindex="-1" role="option">搜索「${esc(val.trim())}」</button>` : "";
        tray.innerHTML += items.map((s, idx) => `
          <button class="suggest-item" role="option" tabindex="-1" data-sug-idx="${idx}">
            <span>${esc(s.label)}</span>
            <span class="dim">${esc(s.category || "")}${s.count ? ` · ${s.count}` : ""}</span>
          </button>`).join("");
        if (!tray.childElementCount) return closeSuggestions();
        tray.querySelectorAll("button").forEach((btn, idx) => {
          btn.id = `query-option-${idx}`;
          btn.onmousedown = e => e.preventDefault();
          btn.onclick = () => "sugIdx" in btn.dataset ? addCondition(items[Number(btn.dataset.sugIdx)]) : searchText();
        });
        tray.classList.remove("hidden");
        input.setAttribute("aria-expanded", "true");
      };
      input.addEventListener("keydown", e => {
        if (e.isComposing) return;
        const options = tray.classList.contains("hidden") ? [] : tray.children;
        if (e.key === "Enter") {
          e.preventDefault();
          if (options[option]) options[option].click();
          else if (input.value.trim()) searchText();
        } else if (e.key === "Escape") {
          e.stopPropagation();
          closeSuggestions();
        } else if (["ArrowDown", "ArrowUp"].includes(e.key) && options.length) {
          e.preventDefault();
          options[option]?.setAttribute("aria-selected", "false");
          const delta = e.key === "ArrowDown" ? 1 : -1;
          option = option < 0 && delta < 0 ? options.length - 1 : (option + delta + options.length) % options.length;
          options[option].setAttribute("aria-selected", "true");
          input.setAttribute("aria-activedescendant", options[option].id);
          options[option].scrollIntoView({ block: "nearest" });
        }
      });
      this.root.querySelector("[data-drop-text]")?.addEventListener("click", () => {
        this.text = "";
        this.run();
      });
      input.addEventListener("focus", () => loadSuggest(input.value));
      input.addEventListener("input", () => {
        closeSuggestions();
        timer = setTimeout(() => loadSuggest(input.value), 120);
      });
      input.addEventListener("blur", closeSuggestions);
      this.root.querySelectorAll("[data-tempo]").forEach(btn => {
        btn.onclick = () => {
          if (btn.getAttribute("aria-pressed") === "true") {
            this.conditions = this.conditions.filter(c => c.type !== "bpm");
            this.run();
          } else addCondition(TEMPO_FILTERS[Number(btn.dataset.tempo)]);
        };
      });

      this.root.querySelectorAll("[data-drop-cond]").forEach((b) => {
        b.addEventListener("click", () => {
          this.conditions.splice(Number(b.dataset.dropCond), 1);
          this.run();
        });
      });

      this.root.querySelectorAll("[data-preset]").forEach((b) => {
        b.addEventListener("click", () => {
          this.text = "";
          this.dismissed.clear();
          this.conditions = [...FACET_PRESETS[Number(b.dataset.preset)].conds];
          this.run();
        });
      });

      this.root.querySelector("#query-clear-all")?.addEventListener("click", () => {
        this.conditions = [];
        this.text = "";
        this.dismissed.clear();
        this.run();
      });
      this.root.querySelector("#query-sort")?.addEventListener("change", (e) => {
        this.sort = e.target.value;
        this.run();
      });
      this.root.querySelectorAll("[data-rescue]").forEach((b) => {
        b.addEventListener("click", () => {
          this.conditions.splice(Number(b.dataset.rescue), 1);
          this.run();
        });
      });
      this.root.querySelector("#query-apply-split")?.addEventListener("click", () => {
        const h = this.res.split_hint;
        if (h) {
          this.conditions.push({ type: "score", id: h.id, label: h.label, min: h.median, max: 5.0 });
          this.run();
        }
      });
    }

    this.root.querySelectorAll("[data-play-idx]").forEach((el) => {
      el.addEventListener("click", () => {
        const i = Number(el.dataset.playIdx);
        this.cursor = i;
        this._updateCursor();
        player.play(list[i], { queue: list });
      });
    });
    this.root.querySelectorAll(".q-row").forEach((row) => {
      row.addEventListener("dblclick", (e) => {
        if (e.target.closest("button:not(.q-name)")) return;
        const i = Number(row.dataset.rowIdx);
        this.cursor = i;
        this._updateCursor();
        player.play(list[i], { queue: list });
      });
    });
    this.root.querySelectorAll("[data-inspect]").forEach(btn => {
      btn.onclick = event => {
        if (event.detail > 1) return;
        const row = btn.closest(".q-row");
        if (row) {
          this.cursor = Number(row.dataset.rowIdx);
          this._updateCursor();
        }
        this.onInspect(Number(btn.dataset.inspect));
      };
    });
    const restore = this.root.querySelector("#q-restore");
    if (restore) restore.onclick = () => { this.dismissed.clear(); this.render(); };
    this.root.querySelectorAll("[data-roam-id]").forEach((el) => {
      el.addEventListener("click", () => this.onRoam(Number(el.dataset.roamId)));
    });
  }
}
