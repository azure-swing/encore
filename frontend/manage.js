import { trText, htmlMsg, getLanguage, onLanguage } from "./i18n.js";
import { loading, reducedMotion, reveal } from "./motion.js";
import { api, downloadExport, esc, toast } from "./utils.js";

export class ManageView {
  constructor(rootEl, { getMeta, onReloadLibrary, onOpenLibrary, onOpenSettings, onPlaylistsChanged, onOpenPlaylistLibrary, onOpenPlaylistMap }) {
    this.root = rootEl;
    this.onReloadLibrary = onReloadLibrary;
    this.onOpenLibrary = onOpenLibrary;
    this.getMeta = getMeta;
    this.metadataOnly = false;
    this.starting = false;
    this.onOpenSettings = onOpenSettings;
    this.onPlaylistsChanged = onPlaylistsChanged;
    this.onOpenPlaylistLibrary = onOpenPlaylistLibrary;
    this.onOpenPlaylistMap = onOpenPlaylistMap;
    this.status = null;
    this.refreshId = 0;
    this.userStats = null;
    this.loadedCount = null;
    this.optionsOpen = false;
    this.logOpen = false;
    this.playlists = [];
    this.playlistInput = "";
    this.playlistSource = "auto";
    this.playlistLoading = false;
    this.playlistError = "";
    this.playlistWarning = "";
    this.playlistApiMissing = false;
    this.proxySaving = false;
    this.expandedUnmatched = new Set();
    this.pollTimer = null;
    this.taskLimit = "0";
    this.optRetry = false;
    this.optUpgrade = false;
    this.showAudit = "dup"; // "dup" | "short"
    this.auditExpanded = false;
    onLanguage(() => queueMicrotask(() => this._syncSidebarJob()));
  }

  async ensureLoaded({ focusImport = false } = {}) {
    if (!this.status) this.root.innerHTML = loading(trText("manage.001"));
    if (!await this.refresh()) return;
    this._startPolling();
    reveal(this.root, ".am-page-title");
    reveal(this.root, ".mgr-meter", {
      from: { clipPath: "inset(0 100% 0 0)" }, duration: 460, step: 65, delay: 65, limit: 4,
    });
    reveal(this.root, ".mgr-wrap > .settings-card:not(.mgr-runner)", { step: 32, delay: 90, limit: 3 });
    if (focusImport && this.root.classList.contains("active")) this.focusPlaylistInput();
  }

  async refresh() {
    const request = ++this.refreshId;
    try {
      const [st, meta] = await Promise.all([api("/api/control/status"), api("/api/meta")]);
      if (request !== this.refreshId) return false;
      await this._applyStatus(st);
      if (request !== this.refreshId) return false;
      this.userStats = meta.user_stats || {};
    } catch (err) {
      if (request !== this.refreshId) return false;
      this.status = null;
      toast(trText("manage.002") + err.message);
    }
    try {
      const plRes = await api("/api/playlists");
      if (request !== this.refreshId) return false;
      this.playlists = Array.isArray(plRes?.items) ? plRes.items : [];
      this.playlistApiMissing = false;
      this.onPlaylistsChanged?.(this.playlists);
    } catch (err) {
      if (request !== this.refreshId) return false;
      if (err.status === 404) {
        this.playlistApiMissing = true;
      }
      // An unavailable endpoint gives no evidence that the current playlist was deleted.
      if (this.playlistApiMissing) this.playlists = [];
    }
    this.render();
    return true;
  }

  focusPlaylistInput() {
    const el = this.root.querySelector("#mgr-pl-input");
    if (!el) return;
    el.focus({ preventScroll: true });
    el.scrollIntoView({ block: "center", behavior: reducedMotion.matches ? "instant" : "smooth" });
  }

  async _applyStatus(status) {
    this.status = status;
    this._syncSidebarJob();
    if (status.revision && status.revision !== this.getMeta().revision) {
      await this.onReloadLibrary();
    }
    const stats = this.getMeta().stats;
    this.loadedCount = stats.track_count ?? stats.tagged_count;
  }

  _syncSidebarJob() {
    const btn = document.getElementById("sidebar-manage");
    const dot = document.getElementById("sidebar-job-dot");
    const badge = document.getElementById("sidebar-job-badge");
    if (!btn || !dot || !badge) return;
    const job = this.status?.job;
    const running = ["running", "stopping"].includes(job?.state);
    btn.classList.toggle("is-job-running", running);
    dot.hidden = !running;
    if (!running) {
      badge.hidden = true;
      badge.textContent = "";
      const baseTitle = trText("index.016");
      btn.title = baseTitle;
      btn.setAttribute("aria-label", baseTitle);
      return;
    }
    const countText = job.total ? `${job.completed || 0}/${job.total}` : "";
    badge.hidden = !countText;
    badge.textContent = countText;
    const task = { scan: trText("manage.013"), run: trText("manage.014"), embed: trText("manage.015") }[job.kind] || "";
    const state = job.state === "stopping" ? trText("manage.008") : trText("manage.007");
    const summary = [trText("index.016"), [task, countText || state].filter(Boolean).join(" ")].filter(Boolean).join(" · ");
    btn.title = summary;
    btn.setAttribute("aria-label", summary);
  }

  _startPolling() {
    clearTimeout(this.pollTimer);
    if (!["running", "stopping"].includes(this.status?.job?.state)) return;
    // Keep the library current while the user is already listening in another view.
    this.pollTimer = setTimeout(async () => {
      const previous = this.status;
      try {
        const status = await api("/api/control/status");
        if (previous !== this.status) return;
        await this._applyStatus(status);
        if (["running", "stopping"].includes(status.job.state)) this._syncJob();
        else {
          this.render();
          if (!this.root.classList.contains("active")) {
            toast(status.job.state === "done" ? trText("manage.003") : trText("manage.004"));
          }
        }
      } catch {
        const state = this.root.querySelector(".mgr-state");
        if (state) state.textContent = trText("manage.005");
      } finally {
        this._startPolling();
      }
    }, 2000);
  }

  _syncJob() {
    const inv = this.status?.inventory || {};
    const job = this.status?.job || { state: "idle" };
    const running = ["running", "stopping"].includes(job.state);
    const states = { idle: trText("manage.006"), running: trText("manage.007"), stopping: trText("manage.008"), stopped: trText("manage.009"), done: trText("manage.010"), failed: trText("manage.011"), error: trText("manage.012") };
    const task = { scan: trText("manage.013"), run: trText("manage.014"), embed: trText("manage.015") }[job.kind];
    this.root.querySelectorAll("[data-inventory]").forEach(el => {
      const n = inv[el.dataset.inventory];
      el.textContent = n == null ? "—" : n.toLocaleString(getLanguage());
    });
    const pitch = this.getMeta().spectrum_ids?.length;
    this.root.querySelector("[data-pitch-count]").textContent = pitch == null ? "—" : pitch.toLocaleString(getLanguage());
    this.root.querySelectorAll(".mgr-stage").forEach(el => {
      el.classList.toggle("running", running && el.dataset.kind === job.kind);
      const bar = el.querySelector(".mgr-meter");
      const count = bar.dataset.key ? inv[bar.dataset.key] : this.loadedCount;
      const total = el.dataset.kind === "scan" ? inv.total : inv.eligible;
      const part = count != null && total ? count / total : 0;
      if (!bar.dataset.key) el.querySelector("strong").textContent = this.loadedCount?.toLocaleString(getLanguage()) ?? "—";
      bar.style.setProperty("--level", `${Math.min(1, Math.max(0, part)) * 100}%`);
      bar.title = count != null && total ? trText("manage.016", (part * 100).toFixed(1)) : "";
    });
    this.root.querySelectorAll("[data-job-control]").forEach(el => el.disabled = running || this.starting || !this.status);
    this.root.querySelector("#mgr-open-library").disabled = !this.loadedCount;
    const stop = this.root.querySelector("#mgr-stop-btn");
    stop.hidden = !running;
    stop.disabled = job.state === "stopping";
    const state = this.root.querySelector(".mgr-state");
    state.textContent = this.status ? [task, states[job.state] || job.state].filter(Boolean).join(" · ") : trText("manage.017");
    state.dataset.state = job.state;
    const progress = this.root.querySelector(".mgr-progress");
    progress.hidden = !running && !job.total;
    progress.max = job.total || 1;
    if (job.total) progress.value = job.completed || 0;
    else progress.removeAttribute("value");
    this.root.querySelector(".mgr-job-result").textContent = [
      job.total ? `${job.completed || 0} / ${job.total}` : "",
      job.failed ? trText("manage.018", job.failed) : "",
      this.status?.index_error || (job.state === "done" ? trText("manage.019") : ""),
      job.state === "failed" || job.state === "stopped" ? trText("manage.020") : "",
    ].filter(Boolean).join(" · ");
    const log = this.root.querySelector(".mgr-log");
    if (job.state === "failed" || job.state === "stopped") log.closest("details").open = true;
    const atBottom = log.scrollHeight - log.offsetHeight - log.scrollTop < 12;
    const lines = job.lines?.join("\n") || trText("manage.021");
    if (log.textContent !== lines) {
      log.textContent = lines;
      if (atBottom) log.scrollTop = log.scrollHeight;
    }
  }

  render() {
    const inv = this.status?.inventory || {};
    const ust = this.userStats || {};
    const stage = (kind, title, key, label, id, model = "") => `
      <div class="mgr-stage" data-kind="${kind}">
        <span>${htmlMsg(title)}${model ? `<small>${model}</small>` : ""}</span>
        <strong ${key ? `data-inventory="${key}"` : ""}>${key ? "—" : this.loadedCount?.toLocaleString(getLanguage()) ?? "—"}</strong>
        <div class="mgr-meter" aria-hidden="true" data-key="${key || ""}"></div>
        <button class="btn sm ${key ? "" : "primary"}" id="${id}" type="button" ${key ? "data-job-control" : ""}
          ${model ? 'aria-describedby="mgr-privacy"' : ""}>${htmlMsg(label)}</button>
      </div>`;
    const st = this.status;
    const segmentSeconds = st?.embed_max_segment_sec ?? 180;
    const needSetup = st && (!st.directory_ready || !st.ffmpeg || !st.key_source);
    this.root.innerHTML = `
      <div class="container mgr-wrap">
        <header class="am-page-head">
          <h1 class="am-page-title"><i lang="en">Manage</i> ${htmlMsg("index.016")}</h1>
          <div class="am-page-actions">
            <button class="btn ghost sm" id="mgr-open-settings" type="button">${htmlMsg("manage.075")}</button>
            <button class="btn sm" id="mgr-focus-playlist" type="button">${htmlMsg("manage.047")}</button>
          </div>
        </header>

        <section class="settings-card mgr-runner">
          <div class="mgr-directory">
            <h2 class="settings-title">${htmlMsg("manage.076")}</h2>
            <span>${esc(this.status?.settings?.directory || trText("manage.030"))}</span>
            <button type="button" class="inline-link" id="mgr-reload-idx" title="${htmlMsg("manage.069")}">${htmlMsg("manage.refresh")}</button>
          </div>
          <div class="mgr-guide">
            <p>${!st ? trText("manage.031") :
              !st.directory_ready ? trText("manage.032") :
              trText("manage.033")}</p>
            ${needSetup ? `<button type="button" class="inline-link" data-setup>${[
              !st.directory_ready && trText("manage.034"), !st.ffmpeg && trText("manage.035"),
              !st.key_source && trText("manage.036"),
            ].filter(Boolean).join(" · ")} ↗</button>` : ""}
            ${!st ? `<button class="btn sm" data-retry>${htmlMsg("manage.037")}</button>` : ""}
          </div>
          <div class="mgr-stages">
            <section class="mgr-stage-group" aria-labelledby="mgr-local-head">
              <h3 id="mgr-local-head"><svg viewBox="0 0 24 24" aria-hidden="true"><rect x="3" y="4" width="18" height="13" rx="2"/><path d="M8 21h8m-4-4v4"/></svg>
                ${htmlMsg("manage.local")}</h3>
              ${stage("scan", "manage.022", "total", "manage.023", "mgr-scan-btn")}
              ${stage("browse", "manage.028", null, "manage.029", "mgr-open-library")}
            </section>
            <section class="mgr-stage-group online" aria-labelledby="mgr-online-head">
              <h3 id="mgr-online-head"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 18a5 5 0 1 1 .3-10A6.5 6.5 0 0 1 19 10a4 4 0 0 1 0 8M12 21V11m-4 4 4-4 4 4"/></svg>
                ${htmlMsg("manage.online")}</h3>
              ${stage("run", "manage.sound", "done", "manage.tags", "mgr-tag-btn", "Decision")}
              ${stage("embed", "manage.related", "embed_done", "manage.embedding", "mgr-embed-btn", "Embedding")}
            </section>
          </div>
          <div class="mgr-policy">
            <p id="mgr-privacy">${htmlMsg("manage.078")}
              ${st?.settings?.embed_mode === "mean_pool" ? htmlMsg("manage.segments", segmentSeconds) : htmlMsg("manage.clip", segmentSeconds)}
              ${htmlMsg("manage.unknownDuration", segmentSeconds)}</p>
            <label>${htmlMsg("manage.091")} <input type="number" id="mgr-limit" required min="0" max="1000000" step="1" value="${esc(this.taskLimit)}" data-job-control> <span>${htmlMsg("manage.092")}</span></label>
          </div>
          <div class="mgr-inventory">
            <span>${htmlMsg("manage.079")} <b data-inventory="eligible"></b></span>
            <span>${htmlMsg("manage.080")} <b data-inventory="chorus_done"></b></span>
            <span title="${htmlMsg("manage.070")}">${htmlMsg("manage.081")} <b data-pitch-count></b></span>
            <span>${htmlMsg("manage.082")} <b data-inventory="duplicates"></b></span>
            <span>${htmlMsg("manage.083")} <b data-inventory="short"></b></span>
            <span>${htmlMsg("manage.084")} <b data-inventory="missing"></b></span>
            <span>${htmlMsg("manage.085")} <b data-inventory="error"></b></span>
            <span>${htmlMsg("manage.086")} <b data-inventory="embed_error"></b></span>
          </div>
          <details class="mgr-options" ${this.optionsOpen ? "open" : ""}>
            <summary>${htmlMsg("manage.087")} <small id="mgr-current-options"></small></summary>
            <div class="mgr-options-row">
              <label><input type="checkbox" id="mgr-metadata-only" ${this.metadataOnly ? "checked" : ""} data-job-control> ${htmlMsg("manage.088")}</label>
              <label><input type="checkbox" id="mgr-opt-retry" ${this.optRetry ? "checked" : ""} data-job-control> ${htmlMsg("manage.089")}</label>
              <label><input type="checkbox" id="mgr-opt-upgrade" ${this.optUpgrade ? "checked" : ""} data-job-control> ${htmlMsg("manage.090")}</label>
            </div>
          </details>
          <div class="mgr-job-status">
            <div class="mgr-job-heading" role="status">
              <strong class="mgr-state"></strong>
              <span class="mgr-job-result tnum"></span>
              <button class="btn sm ghost" id="mgr-stop-btn" type="button" hidden>${htmlMsg("manage.093")}</button>
            </div>
            <progress class="mgr-progress" hidden aria-label="${htmlMsg("manage.071")}"></progress>
            <details class="mgr-log-box" ${this.logOpen ? "open" : ""}>
              <summary>${htmlMsg("manage.094")}</summary><pre class="mgr-log"></pre>
            </details>
          </div>
        </section>

        <!-- Network Proxy quick control -->
        <section class="settings-card" style="margin-top:20px;">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:8px;">
            <div>
              <h2 class="settings-title" style="margin-bottom:2px;">${htmlMsg("manage.095")}</h2>
              <div class="dim" style="font-size:12px;">
                ${htmlMsg("manage.096", st?.detected_proxy ? `${htmlMsg("manage.038")} <code>${esc(st.detected_proxy)}</code>）` : "")}
              </div>
            </div>
            ${st?.detected_proxy && (st?.settings?.proxy || "") !== st.detected_proxy ? `<button class="btn sm ghost" type="button" id="mgr-proxy-use-detected">${htmlMsg("manage.039", esc(st.detected_proxy))}</button>` : ""}
          </div>
          <div class="pl-import-row">
            <input
              type="text"
              id="mgr-proxy-input"
              class="pl-input"
              placeholder="${htmlMsg("manage.072")}"
              value="${esc(st?.settings?.proxy || "")}"
              ${!st || this.proxySaving ? "disabled" : ""}
            />
            <button class="btn sm" type="button" id="mgr-proxy-clear" ${!st || this.proxySaving || !(st?.settings?.proxy) ? "disabled" : ""}>${htmlMsg("manage.097")}</button>
            <button class="btn primary sm" type="button" id="mgr-proxy-save" ${!st || this.proxySaving ? "disabled" : ""}>${this.proxySaving ? trText("manage.040") : trText("manage.041")}</button>
          </div>
        </section>

        <!-- External Playlist Import (Multi-platform public playlists) -->
        <section class="settings-card" style="margin-top:20px;">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;">
            <div>
              <h2 class="settings-title" style="margin-bottom:2px;">${htmlMsg("index.015")}</h2>
              <div class="dim" style="font-size:12px;">${htmlMsg("manage.098")}</div>
            </div>
          </div>

          <div class="pl-import-row">
            <select id="mgr-pl-source" class="lib-select" aria-label="${htmlMsg("manage.073")}" ${this.playlistLoading ? "disabled" : ""}>
              ${[
                ["auto", trText("manage.042")],
                ["netease", trText("manage.043")],
                ["qq", trText("manage.044")],
                ["kugou", trText("manage.045")],
                ["spotify", "Spotify"],
                ["apple", "Apple Music"],
              ].map(([val, lbl]) => `<option value="${val}" ${this.playlistSource === val ? "selected" : ""}>${lbl}</option>`).join("")}
            </select>
            <input
              type="text"
              id="mgr-pl-input"
              class="pl-input"
              placeholder="${htmlMsg("manage.074")}"
              value="${esc(this.playlistInput)}"
              ${this.playlistLoading ? "disabled" : ""}
            />
            <button class="btn primary sm" id="mgr-pl-import-btn" ${this.playlistLoading ? "disabled" : ""}>
              ${this.playlistLoading ? trText("manage.046") : trText("manage.047")}
            </button>
          </div>

          ${this.playlistApiMissing
              ? `<div class="pl-msg">${htmlMsg("manage.048")} <code>start_viewer.bat</code> ${htmlMsg("manage.049")}</div>`
              : this.playlistError
                ? `<div class="pl-msg pl-err">${esc(this.playlistError)}</div>`
                : this.playlistWarning
                  ? `<div class="pl-msg">${esc(this.playlistWarning)}</div>`
                  : ""}

          <div class="pl-list">
            ${this.playlists.length === 0
                ? `<div class="dim" style="font-size:12px;padding:8px 0;">${htmlMsg("manage.050")}</div>`
                : this.playlists
                    .map((pl) => {
                      const pctMatch = pl.total_count > 0 ? Math.round((pl.matched_count / pl.total_count) * 100) : 0;
                      const expanded = this.expandedUnmatched.has(pl.id);
                      const unmatched = pl.unmatched_samples || [];
                      const srcLabels = { local: trText("track.local"), netease: trText("manage.043"), qq: trText("manage.044"), kugou: trText("manage.045"), spotify: "Spotify", apple: "Apple Music" };
                      const srcLabel = srcLabels[pl.source] || pl.source || trText("index.046");
                      return `
                    <div class="pl-card">
                      <div class="pl-card-main">
                        ${pl.cover_url ? `<img class="pl-cover" src="${esc(pl.cover_url)}" alt="" loading="lazy" referrerpolicy="no-referrer" />` : `<div class="pl-cover pl-cover-ph">♪</div>`}
                        <div class="pl-meta">
                          <div class="pl-name-row">
                            <span class="pl-name">${esc(pl.name)}</span>
                            <span class="pl-badge">${esc(srcLabel)}</span>
                          </div>
                          <div class="pl-stats tnum">
                            ${pl.source === "local" ? htmlMsg("library.026", pl.matched_count) : `
                              ${htmlMsg("manage.054")} <strong>${pl.matched_count}</strong> ${htmlMsg("manage.055", pl.total_count, pctMatch)}
                              <span class="dim">${htmlMsg("manage.056", pl.by_ncm_id ? trText("manage.051", pl.by_ncm_id) : "", pl.by_meta)}</span>`}
                          </div>
                        </div>
                        <div class="pl-actions">
                          <button class="btn sm ghost" data-pl-lib="${pl.id}" ${pl.matched_count === 0 ? "disabled" : ""}>${htmlMsg("manage.057")}</button>
                          <button class="btn sm ghost" data-pl-map="${pl.id}" ${pl.matched_count === 0 ? "disabled" : ""}>${htmlMsg("manage.058")}</button>
                          ${pl.source === "local" ? "" : `<button class="btn sm ghost" data-pl-sync="${esc(pl.source_id)}" data-pl-sync-source="${esc(pl.source || "netease")}" ${this.playlistLoading ? "disabled" : ""}>${htmlMsg("manage.059")}</button>`}
                          ${unmatched.length > 0
                              ? `<button class="btn sm ghost" data-pl-unmatched="${pl.id}">${expanded ? trText("manage.052") : trText("manage.053", pl.unmatched_count)}</button>`
                              : ""}
                          <button class="btn sm ghost" data-pl-del="${pl.id}" style="color:var(--coral)">${htmlMsg("manage.060")}</button>
                        </div>
                      </div>
                      ${expanded && unmatched.length > 0
                          ? `<div class="pl-unmatched-list">
                              ${unmatched
                                .map(
                                  (u) => `<div class="audit-row"><span>${esc(u.title)}</span><span class="dim">${esc(u.artist || "")}</span><span class="muted tnum" style="font-size:11.5px;">${u.duration_sec ? `${Math.round(u.duration_sec)}s` : "—"}</span></div>`
                                )
                                .join("")}
                            </div>`
                          : ""}
                    </div>`;
                    })
                    .join("")}
          </div>
        </section>

        <!-- Personal Data Management -->
        <section class="settings-card" style="margin-top:20px;">
          <h2 class="settings-title">${htmlMsg("manage.099")}</h2>
          <div style="display:flex;flex-wrap:wrap;gap:16px;font-size:13px;color:var(--text-muted);margin-bottom:14px;">
            <span>${htmlMsg("index.028")} <strong style="color:var(--text)" class="tnum">${ust.favorites ?? 0}</strong></span>
            <span>${htmlMsg("manage.100")} <strong style="color:var(--text)" class="tnum">${ust.important ?? 0}</strong></span>
            <span>${htmlMsg("manage.101")} <strong style="color:var(--text)" class="tnum">${ust.notes ?? 0}</strong></span>
            <span>${htmlMsg("manage.102")} <strong style="color:var(--text)" class="tnum">${ust.feedback_good ?? 0} / ${ust.feedback_bad ?? 0}</strong></span>
            <span>${htmlMsg("manage.103")} <strong style="color:var(--text)" class="tnum">${ust.roam_steps ?? 0}</strong></span>
          </div>
          <div style="display:flex;flex-wrap:wrap;gap:8px;">
            <button class="btn sm ghost" id="mgr-export-favs">${htmlMsg("manage.104")}</button>
            <button class="btn sm ghost" id="mgr-clear-roam">${htmlMsg("manage.105")}</button>
            <button class="btn sm ghost" id="mgr-clear-fb">${htmlMsg("manage.106")}</button>
          </div>
        </section>

        <!-- Duplicates & Short Audio Audit (collapsed by default) -->
        <section class="settings-card" style="margin-top:20px;">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;">
            <div>
              <h2 class="settings-title" style="margin:0;">${htmlMsg("manage.107")}</h2>
            </div>
            <div style="display:flex;align-items:center;gap:8px;">
              ${this.auditExpanded
                  ? `<div class="lib-seg">
                      <button class="lib-seg-btn ${this.showAudit === "dup" ? "active" : ""}" data-audit="dup">${htmlMsg("manage.061", inv.duplicates ?? 0)}</button>
                      <button class="lib-seg-btn ${this.showAudit === "short" ? "active" : ""}" data-audit="short">${htmlMsg("manage.062", inv.short ?? 0)}</button>
                    </div>`
                  : `<span class="dim tnum" style="font-size:12px;">${htmlMsg("manage.063", inv.duplicates ?? 0, inv.short ?? 0)}</span>`}
              <button class="btn sm ghost" id="mgr-toggle-audit">${this.auditExpanded ? trText("manage.064") : trText("manage.065")}</button>
            </div>
          </div>
          ${this.auditExpanded
              ? `<div class="audit-list" style="margin-top:12px;">
            ${this.showAudit === "dup"
                ? (inv.dup_samples || []).length
                  ? inv.dup_samples
                      .map(
                        (r) => `<div class="audit-row"><span>${esc(r.title || r.file_name)}</span><span class="dim">${esc(r.artist || "")}</span><span class="muted" style="font-size:11.5px;">${esc(r.duplicate_reason || trText("manage.066"))}</span></div>`
                      )
                      .join("")
                  : `<div class="dim" style="padding:12px 0;">${htmlMsg("manage.067")}</div>`
                : (inv.short_samples || []).length
                ? inv.short_samples
                    .map(
                      (r) => `<div class="audit-row"><span>${esc(r.title || r.file_name)}</span><span class="dim">${esc(r.artist || "")}</span><span class="muted tnum" style="font-size:11.5px;">${r.duration_sec}s</span></div>`
                    )
                    .join("")
                : `<div class="dim" style="padding:12px 0;">${htmlMsg("manage.068")}</div>`}
          </div>`
              : ""}
        </section>
      </div>
    `;

    this._syncJob();
    this._bindEvents();
  }

  _bindEvents() {
    this.root.querySelector("#mgr-focus-playlist").onclick = () => this.focusPlaylistInput();
    const options = this.root.querySelector(".mgr-options");
    const log = this.root.querySelector(".mgr-log-box");
    options.ontoggle = () => { if (options.isConnected) this.optionsOpen = options.open; };
    log.ontoggle = () => {
      if (!log.isConnected) return;
      this.logOpen = log.open;
      const pre = log.querySelector("pre");
      if (log.open) pre.scrollTop = pre.scrollHeight;
    };
    const showOptions = () => {
      this.root.querySelector("#mgr-current-options").textContent = [
        this.metadataOnly && trText("manage.108"), this.optRetry && trText("manage.089"), this.optUpgrade && trText("manage.090"),
      ].filter(Boolean).join(" · ");
    };
    showOptions();
    this.root.querySelector("[data-setup]")?.addEventListener("click", this.onOpenSettings);
    this.root.querySelector("[data-retry]")?.addEventListener("click", () => this.ensureLoaded());
    this.root.querySelector("#mgr-metadata-only").onchange = (e) => {
      this.metadataOnly = e.target.checked;
      showOptions();
    };
    this.root.querySelector("#mgr-open-settings")?.addEventListener("click", () => this.onOpenSettings());
    this.root.querySelector("#mgr-open-library").onclick = this.onOpenLibrary;
    this.root.querySelector("#mgr-reload-idx")?.addEventListener("click", async () => {
      toast(trText("manage.110"));
      try {
        const res = await api("/api/admin/reload", { method: "POST", timeout: 180000 });
        await this.onReloadLibrary();
        await this.refresh();
        toast(trText("manage.111", res.track_count, res.clusters));
      } catch (err) {
        toast(trText("manage.112") + err.message);
      }
    });

    this.root.querySelector("#mgr-limit")?.addEventListener("input", (e) => {
      // Preserve an unfinished edit across renders. Zero explicitly means unlimited.
      this.taskLimit = e.target.value;
    });
    this.root.querySelector("#mgr-opt-retry")?.addEventListener("change", (e) => {
      this.optRetry = Boolean(e.target.checked);
      showOptions();
    });
    this.root.querySelector("#mgr-opt-upgrade")?.addEventListener("change", (e) => {
      this.optUpgrade = Boolean(e.target.checked);
      showOptions();
    });

    const start = async (kind) => {
      if (this.starting) return;
      const st = this.status;
      const inv = st?.inventory || {};
      if (!st) return;
      if (!st.directory_ready) return this.onOpenSettings();
      if (kind !== "scan" && !inv.eligible) return toast(trText("manage.113"));
      if (kind !== "scan" && (!st.key_source || !st.ffmpeg)) {
        toast(trText("manage.114"));
        return this.onOpenSettings();
      }
      const input = this.root.querySelector("#mgr-limit");
      if (kind !== "scan" && !input.reportValidity()) return;
      const limit = kind === "scan" ? 0 : input.valueAsNumber;
      this.starting = true;
      this._syncJob();
      try {
        await api("/api/control/start", {
          method: "POST",
          body: JSON.stringify({
            kind,
            directory: st.settings.directory,
            embed_mode: kind === "embed" ? st.settings.embed_mode : undefined,
            limit,
            metadata_only: kind === "scan" && this.metadataOnly,
            retry: this.optRetry,
            upgrade: kind === "run" ? this.optUpgrade : false,
          }),
        });
        const kindLabel = { scan: trText("manage.023"), run: trText("manage.tags"), embed: trText("manage.embedding") }[kind] || kind;
        toast(trText("manage.117", kindLabel));
        await this.refresh();
        this._startPolling();
      } catch (err) {
        toast(trText("manage.118") + err.message);
      } finally {
        this.starting = false;
        this._syncJob();
      }
    };

    this.root.querySelector("#mgr-scan-btn")?.addEventListener("click", () => start("scan"));
    this.root.querySelector("#mgr-tag-btn")?.addEventListener("click", () => start("run"));
    this.root.querySelector("#mgr-embed-btn")?.addEventListener("click", () => start("embed"));
    this.root.querySelector("#mgr-stop-btn")?.addEventListener("click", async () => {
      try {
        await api("/api/control/stop", { method: "POST" });
        toast(trText("manage.119"));
        await this.ensureLoaded();
      } catch (err) {
        toast(err.message);
      }
    });

    const saveProxy = async (proxyVal) => {
      const st = this.status;
      if (!st || this.proxySaving) return;
      this.proxySaving = true;
      this.render();
      try {
        const res = await api("/api/control/settings", {
          method: "POST",
          body: JSON.stringify({ ...st.settings, proxy: String(proxyVal || "").trim() }),
        });
        this.status.settings = res.settings;
        toast(res.settings.proxy ? trText("manage.120", res.settings.proxy) : trText("manage.121"));
      } catch (err) {
        toast(trText("manage.122") + err.message);
      } finally {
        this.proxySaving = false;
        this.render();
      }
    };
    const proxyInput = this.root.querySelector("#mgr-proxy-input");
    this.root.querySelector("#mgr-proxy-save")?.addEventListener("click", () => saveProxy(proxyInput?.value || ""));
    this.root.querySelector("#mgr-proxy-clear")?.addEventListener("click", () => saveProxy(""));
    this.root.querySelector("#mgr-proxy-use-detected")?.addEventListener("click", () => saveProxy(this.status?.detected_proxy || ""));
    proxyInput?.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing) {
        e.preventDefault();
        saveProxy(proxyInput.value);
      }
    });

    const plSource = this.root.querySelector("#mgr-pl-source");
    const plInput = this.root.querySelector("#mgr-pl-input");
    const runImport = async (rawVal, explicitSource = null) => {
      const val = String(rawVal || "").trim();
      const source = explicitSource || this.playlistSource || "auto";
      if (!val) {
        this.playlistError = trText("manage.123");
        this.playlistWarning = "";
        this.render();
        return;
      }
      this.playlistInput = val;
      this.playlistLoading = true;
      this.playlistError = "";
      this.playlistWarning = "";
      this.render();
      try {
        const res = await api("/api/playlists/import", {
          method: "POST",
          body: JSON.stringify({ url_or_id: val, source }),
        });
        this.playlistInput = "";
        this.playlistWarning = res.warning || "";
        const st = res.stats || {};
        toast(trText("manage.124", res.playlist?.name || trText("index.046"), st.matched ?? 0, st.total ?? 0));
        await this.refresh();
      } catch (err) {
        this.playlistError = err.message || trText("manage.125");
        this.playlistLoading = false;
        this.render();
      } finally {
        this.playlistLoading = false;
      }
    };

    plSource?.addEventListener("change", () => {
      this.playlistSource = plSource.value;
    });
    plInput?.addEventListener("input", () => {
      this.playlistInput = plInput.value;
    });
    plInput?.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.isComposing) {
        e.preventDefault();
        runImport(plInput.value);
      }
    });
    this.root.querySelector("#mgr-pl-import-btn")?.addEventListener("click", () => {
      runImport(plInput ? plInput.value : this.playlistInput);
    });
    this.root.querySelectorAll("[data-pl-sync]").forEach((btn) => {
      btn.addEventListener("click", () => runImport(btn.dataset.plSync, btn.dataset.plSyncSource || "netease"));
    });
    this.root.querySelectorAll("[data-pl-lib]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const pl = this.playlists.find((x) => x.id === Number(btn.dataset.plLib));
        if (pl) this.onOpenPlaylistLibrary?.(pl);
      });
    });
    this.root.querySelectorAll("[data-pl-map]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const pl = this.playlists.find((x) => x.id === Number(btn.dataset.plMap));
        if (pl) this.onOpenPlaylistMap?.(pl);
      });
    });
    this.root.querySelectorAll("[data-pl-unmatched]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const pid = Number(btn.dataset.plUnmatched);
        if (this.expandedUnmatched.has(pid)) this.expandedUnmatched.delete(pid);
        else this.expandedUnmatched.add(pid);
        this.render();
      });
    });
    this.root.querySelectorAll("[data-pl-del]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const pid = Number(btn.dataset.plDel);
        const playlist = this.playlists.find(p => p.id === pid);
        if (!playlist || !confirm(trText("track.delete", playlist.name))) return;
        try {
          await api(`/api/playlists/${pid}`, { method: "DELETE" });
          this.expandedUnmatched.delete(pid);
          toast(trText("manage.126"));
          await this.refresh();
        } catch (err) {
          toast(trText("manage.127") + err.message);
        }
      });
    });

    this.root.querySelector("#mgr-export-favs")?.addEventListener("click", async () => {
      try {
        const favs = await api("/api/user/favorites");
        const ids = favs.items.filter((x) => x.user?.favorite).map((x) => x.id);
        downloadExport("/api/export/m3u", ids, "encore_favorites", "m3u8");
      } catch (err) {
        toast(err.message || trText("manage.128"));
      }
    });
    this.root.querySelector("#mgr-clear-roam")?.addEventListener("click", async () => {
      try {
        await api("/api/user/clear-roam-history", { method: "POST" });
        toast(trText("manage.129"));
        await this.refresh();
      } catch (err) {
        toast(err.message || trText("manage.130"));
      }
    });
    this.root.querySelector("#mgr-clear-fb")?.addEventListener("click", async () => {
      try {
        await api("/api/user/clear-feedback", { method: "POST" });
        toast(trText("manage.131"));
        await this.refresh();
      } catch (err) {
        toast(err.message || trText("manage.130"));
      }
    });

    this.root.querySelector("#mgr-toggle-audit")?.addEventListener("click", () => {
      this.auditExpanded = !this.auditExpanded;
      this.render();
    });
    this.root.querySelectorAll("[data-audit]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.showAudit = btn.dataset.audit;
        this.render();
      });
    });
  }
}
