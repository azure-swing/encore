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
    this.taskLimit = 0;
    this.optRetry = false;
    this.optUpgrade = false;
    this.showAudit = "dup"; // "dup" | "short"
    this.auditExpanded = false;
  }

  async ensureLoaded({ focusImport = false } = {}) {
    if (!this.status) this.root.innerHTML = loading("正在核对曲库状态…");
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
      toast("读取曲库状态失败：" + err.message);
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
    if (status.revision && status.revision !== this.getMeta().revision) {
      await this.onReloadLibrary();
    }
    const stats = this.getMeta().stats;
    this.loadedCount = stats.track_count ?? stats.tagged_count;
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
            toast(status.job.state === "done" ? "曲库已更新" : "任务已结束，请在曲库管理中查看详情");
          }
        }
      } catch {
        const state = this.root.querySelector(".mgr-state");
        if (state) state.textContent = "暂时无法获取进度，正在重试";
      } finally {
        this._startPolling();
      }
    }, 2000);
  }

  _syncJob() {
    const inv = this.status?.inventory || {};
    const job = this.status?.job || { state: "idle" };
    const running = ["running", "stopping"].includes(job.state);
    const states = { idle: "暂无运行中的任务", running: "运行中", stopping: "正在停止", stopped: "已停止", done: "已完成", failed: "任务失败", error: "出错" };
    const task = { scan: "扫描", run: "听感标签分析", embed: "音频向量生成" }[job.kind];
    this.root.querySelectorAll("[data-inventory]").forEach(el => {
      const n = inv[el.dataset.inventory];
      el.textContent = n == null ? "—" : n.toLocaleString("zh-CN");
    });
    const pitch = this.getMeta().spectrum_ids?.length;
    this.root.querySelector("[data-pitch-count]").textContent = pitch == null ? "—" : pitch.toLocaleString("zh-CN");
    this.root.querySelectorAll(".mgr-stage").forEach(el => {
      el.classList.toggle("running", running && el.dataset.kind === job.kind);
      const bar = el.querySelector(".mgr-meter");
      const count = bar.dataset.key ? inv[bar.dataset.key] : this.loadedCount;
      const total = el.dataset.kind === "scan" ? inv.total : inv.eligible;
      const part = count != null && total ? count / total : 0;
      if (!bar.dataset.key) el.querySelector("strong").textContent = this.loadedCount?.toLocaleString("zh-CN") ?? "—";
      bar.style.setProperty("--level", `${Math.min(1, Math.max(0, part)) * 100}%`);
      bar.title = count != null && total ? `完成度  ${(part * 100).toFixed(1)}%` : "";
    });
    this.root.querySelectorAll("[data-job-control]").forEach(el => el.disabled = running || this.starting || !this.status);
    this.root.querySelector("#mgr-open-library").disabled = !this.loadedCount;
    const stop = this.root.querySelector("#mgr-stop-btn");
    stop.hidden = !running;
    stop.disabled = job.state === "stopping";
    const state = this.root.querySelector(".mgr-state");
    state.textContent = this.status ? [task, states[job.state] || job.state].filter(Boolean).join(" · ") : "暂时无法获取曲库状态";
    state.dataset.state = job.state;
    const progress = this.root.querySelector(".mgr-progress");
    progress.hidden = !running && !job.total;
    progress.max = job.total || 1;
    if (job.total) progress.value = job.completed || 0;
    else progress.removeAttribute("value");
    this.root.querySelector(".mgr-job-result").textContent = [
      job.total ? `${job.completed || 0} / ${job.total}` : "",
      job.failed ? `失败 ${job.failed}` : "",
      this.status?.index_error || (job.state === "done" ? "索引已更新" : ""),
      job.state === "failed" || job.state === "stopped" ? "进度已保留，请查看日志" : "",
    ].filter(Boolean).join(" · ");
    const log = this.root.querySelector(".mgr-log");
    if (job.state === "failed" || job.state === "stopped") log.closest("details").open = true;
    const atBottom = log.scrollHeight - log.offsetHeight - log.scrollTop < 12;
    const lines = job.lines?.join("\n") || "暂无任务日志";
    if (log.textContent !== lines) {
      log.textContent = lines;
      if (atBottom) log.scrollTop = log.scrollHeight;
    }
  }

  render() {
    const inv = this.status?.inventory || {};
    const ust = this.userStats || {};
    const steps = [
      ["scan", "已扫描", "total", "扫描新文件", "mgr-scan-btn"],
      ["run", "已打标", "done", "分析听感标签", "mgr-tag-btn"],
      ["embed", "已向量化", "embed_done", "生成音频向量", "mgr-embed-btn"],
      ["browse", "当前可浏览", null, "打开曲库 →", "mgr-open-library"],
    ];
    const st = this.status;
    const needSetup = st && (!st.directory_ready || !st.ffmpeg || !st.key_source);
    this.root.innerHTML = `
      <div class="container mgr-wrap">
        <header class="am-page-head">
          <h1 class="am-page-title"><i lang="en">Manage</i> 曲库管理</h1>
          <div class="am-page-actions">
            <button class="btn ghost sm" id="mgr-open-settings" type="button">目录与 API 设置 ↗</button>
            <button class="btn sm" id="mgr-focus-playlist" type="button">导入歌单</button>
          </div>
        </header>

        <section class="settings-card mgr-runner">
          <div class="mgr-directory">
            <h2 class="settings-title">本地曲库</h2>
            <span>${esc(this.status?.settings?.directory || "尚未设置目录")}</span>
            <button type="button" class="inline-link" id="mgr-reload-idx" title="重新读取本地数据库，不扫描文件">重载索引</button>
          </div>
          <div class="mgr-guide">
            <p>${!st ? "读取任务状态失败，请重新连接。" :
              !st.directory_ready ? "当前目录不可用，请在设置中填写本机音乐文件夹。" :
              "扫描后即可听歌。听感标签用于情绪筛选和年鉴，音频向量用于相似推荐和图文找歌，两项可单独运行。"}</p>
            <p>扫描在本机完成。在线任务只处理当前目录。打标会发送压缩后的整曲，向量化会发送音频片段，均可能消耗 Gemini 配额。可在任务选项里限制首数。</p>
            ${needSetup ? `<button type="button" class="inline-link" data-setup>${[
              !st.directory_ready && "选择目录", !st.ffmpeg && "安装 FFmpeg 可补全本地分析",
              !st.key_source && "配置密钥可启用在线分析",
            ].filter(Boolean).join(" · ")} ↗</button>` : ""}
            ${!st ? '<button class="btn sm" data-retry>重试</button>' : ""}
          </div>
          <div class="mgr-stages">
            ${steps.map(([kind, title, key, label, id]) => `
              <div class="mgr-stage" data-kind="${kind}">
                <span>${title}</span>
                <strong ${key ? `data-inventory="${key}"` : ""}>${key ? "—" : this.loadedCount?.toLocaleString("zh-CN") ?? "—"}</strong>
                <div class="mgr-meter" aria-hidden="true" data-key="${key || ""}"></div>
                <button class="btn sm ${key ? "" : "primary"}" id="${id}" type="button" ${key ? "data-job-control" : ""}>${label}</button>
              </div>`).join("")}
          </div>
          <div class="mgr-inventory">
            <span>可入库 <b data-inventory="eligible"></b></span>
            <span>副歌定位 <b data-inventory="chorus_done"></b></span>
            <span title="当前可浏览曲目中已有音高线的首数。正常扫描可在本机补全，快速扫描会跳过。">音高线 <b data-pitch-count></b></span>
            <span>重复文件 <b data-inventory="duplicates"></b></span>
            <span>不足 60 秒 <b data-inventory="short"></b></span>
            <span>文件缺失 <b data-inventory="missing"></b></span>
            <span>打标失败 <b data-inventory="error"></b></span>
            <span>向量失败 <b data-inventory="embed_error"></b></span>
          </div>
          <details class="mgr-options" ${this.optionsOpen ? "open" : ""}>
            <summary>任务选项 <small id="mgr-current-options"></small></summary>
            <div class="mgr-options-row">
              <label><input type="checkbox" id="mgr-metadata-only" ${this.metadataOnly ? "checked" : ""} data-job-control> 快速扫描，跳过音高线和副歌</label>
              <label><input type="checkbox" id="mgr-opt-retry" ${this.optRetry ? "checked" : ""} data-job-control> 重试失败项</label>
              <label><input type="checkbox" id="mgr-opt-upgrade" ${this.optUpgrade ? "checked" : ""} data-job-control> 仅更新旧版标签</label>
              <label>在线分析上限 <input type="number" id="mgr-limit" min="0" max="1000000" step="1" value="${this.taskLimit}" data-job-control> <span class="dim">0 表示不限</span></label>
            </div>
          </details>
          <div class="mgr-job-status">
            <div class="mgr-job-heading" role="status">
              <strong class="mgr-state"></strong>
              <span class="mgr-job-result tnum"></span>
              <button class="btn sm ghost" id="mgr-stop-btn" type="button" hidden>停止任务</button>
            </div>
            <progress class="mgr-progress" hidden aria-label="当前任务进度"></progress>
            <details class="mgr-log-box" ${this.logOpen ? "open" : ""}>
              <summary>运行日志</summary><pre class="mgr-log"></pre>
            </details>
          </div>
        </section>

        <!-- Network Proxy quick control -->
        <section class="settings-card" style="margin-top:20px;">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:8px;">
            <div>
              <h2 class="settings-title" style="margin-bottom:2px;">网络代理</h2>
              <div class="dim" style="font-size:12px;">
                在线分析及海外歌单导入使用；留空直连${st?.detected_proxy ? `（检测到本机代理 <code>${esc(st.detected_proxy)}</code>）` : ""}
              </div>
            </div>
            ${st?.detected_proxy && (st?.settings?.proxy || "") !== st.detected_proxy ? `<button class="btn sm ghost" type="button" id="mgr-proxy-use-detected">填入 ${esc(st.detected_proxy)}</button>` : ""}
          </div>
          <div class="pl-import-row">
            <input
              type="text"
              id="mgr-proxy-input"
              class="pl-input"
              placeholder="留空直连，例如 http://127.0.0.1:7890"
              value="${esc(st?.settings?.proxy || "")}"
              ${!st || this.proxySaving ? "disabled" : ""}
            />
            <button class="btn sm" type="button" id="mgr-proxy-clear" ${!st || this.proxySaving || !(st?.settings?.proxy) ? "disabled" : ""}>设为直连</button>
            <button class="btn primary sm" type="button" id="mgr-proxy-save" ${!st || this.proxySaving ? "disabled" : ""}>${this.proxySaving ? "保存中…" : "保存代理"}</button>
          </div>
        </section>

        <!-- External Playlist Import (Multi-platform public playlists) -->
        <section class="settings-card" style="margin-top:20px;">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap;">
            <div>
              <h2 class="settings-title" style="margin-bottom:2px;">导入外部歌单</h2>
              <div class="dim" style="font-size:12px;">支持网易云、QQ 音乐、酷狗、Spotify（前 100 首）、Apple Music 公开歌单链接或 ID</div>
            </div>
          </div>

          <div class="pl-import-row">
            <select id="mgr-pl-source" class="lib-select" aria-label="歌单平台" ${this.playlistLoading ? "disabled" : ""}>
              ${[
                ["auto", "自动识别"],
                ["netease", "网易云"],
                ["qq", "QQ 音乐"],
                ["kugou", "酷狗"],
                ["spotify", "Spotify"],
                ["apple", "Apple Music"],
              ].map(([val, lbl]) => `<option value="${val}" ${this.playlistSource === val ? "selected" : ""}>${lbl}</option>`).join("")}
            </select>
            <input
              type="text"
              id="mgr-pl-input"
              class="pl-input"
              placeholder="粘贴公开歌单链接（如网易云 / QQ 音乐 / 酷狗 / Spotify / Apple Music）"
              value="${esc(this.playlistInput)}"
              ${this.playlistLoading ? "disabled" : ""}
            />
            <button class="btn primary sm" id="mgr-pl-import-btn" ${this.playlistLoading ? "disabled" : ""}>
              ${this.playlistLoading ? "解析匹配中…" : "导入歌单"}
            </button>
          </div>

          ${
            this.playlistApiMissing
              ? `<div class="pl-msg">当前运行中的后端尚未加载歌单接口，请关闭旧服务窗口后重新双击 <code>start_viewer.bat</code> 并刷新。</div>`
              : this.playlistError
                ? `<div class="pl-msg pl-err">${esc(this.playlistError)}</div>`
                : this.playlistWarning
                  ? `<div class="pl-msg">${esc(this.playlistWarning)}</div>`
                  : ""
          }

          <div class="pl-list">
            ${
              this.playlists.length === 0
                ? `<div class="dim" style="font-size:12px;padding:8px 0;">暂未导入歌单</div>`
                : this.playlists
                    .map((pl) => {
                      const pctMatch = pl.total_count > 0 ? Math.round((pl.matched_count / pl.total_count) * 100) : 0;
                      const expanded = this.expandedUnmatched.has(pl.id);
                      const unmatched = pl.unmatched_samples || [];
                      const srcLabels = { netease: "网易云", qq: "QQ 音乐", kugou: "酷狗", spotify: "Spotify", apple: "Apple Music" };
                      const srcLabel = srcLabels[pl.source] || pl.source || "歌单";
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
                            已匹配 <strong>${pl.matched_count}</strong> / ${pl.total_count} 首（${pctMatch}%）
                            <span class="dim">${pl.by_ncm_id ? ` · ID 精确 ${pl.by_ncm_id}` : ""} · 歌名艺人 ${pl.by_meta}</span>
                          </div>
                        </div>
                        <div class="pl-actions">
                          <button class="btn sm ghost" data-pl-lib="${pl.id}" ${pl.matched_count === 0 ? "disabled" : ""}>去曲库筛选</button>
                          <button class="btn sm ghost" data-pl-map="${pl.id}" ${pl.matched_count === 0 ? "disabled" : ""}>去星图查看</button>
                          <button class="btn sm ghost" data-pl-sync="${esc(pl.source_id)}" data-pl-sync-source="${esc(pl.source || "netease")}" ${this.playlistLoading ? "disabled" : ""}>同步</button>
                          ${
                            unmatched.length > 0
                              ? `<button class="btn sm ghost" data-pl-unmatched="${pl.id}">${expanded ? "收起未匹配" : `未匹配 (${pl.unmatched_count})`}</button>`
                              : ""
                          }
                          <button class="btn sm ghost" data-pl-del="${pl.id}" style="color:var(--coral)">删除</button>
                        </div>
                      </div>
                      ${
                        expanded && unmatched.length > 0
                          ? `<div class="pl-unmatched-list">
                              ${unmatched
                                .map(
                                  (u) => `<div class="audit-row"><span>${esc(u.title)}</span><span class="dim">${esc(u.artist || "")}</span><span class="muted tnum" style="font-size:11.5px;">${u.duration_sec ? `${Math.round(u.duration_sec)}s` : "—"}</span></div>`
                                )
                                .join("")}
                            </div>`
                          : ""
                      }
                    </div>`;
                    })
                    .join("")
            }
          </div>
        </section>

        <!-- Personal Data Management -->
        <section class="settings-card" style="margin-top:20px;">
          <h2 class="settings-title">个人标记与数据</h2>
          <div style="display:flex;flex-wrap:wrap;gap:16px;font-size:13px;color:var(--text-muted);margin-bottom:14px;">
            <span>收藏 <strong style="color:var(--text)" class="tnum">${ust.favorites ?? 0}</strong></span>
            <span>重要标记 <strong style="color:var(--text)" class="tnum">${ust.important ?? 0}</strong></span>
            <span>备注 <strong style="color:var(--text)" class="tnum">${ust.notes ?? 0}</strong></span>
            <span>好评/差评关联 <strong style="color:var(--text)" class="tnum">${ust.feedback_good ?? 0} / ${ust.feedback_bad ?? 0}</strong></span>
            <span>漫游步数 <strong style="color:var(--text)" class="tnum">${ust.roam_steps ?? 0}</strong></span>
          </div>
          <div style="display:flex;flex-wrap:wrap;gap:8px;">
            <button class="btn sm ghost" id="mgr-export-favs">导出收藏 M3U</button>
            <button class="btn sm ghost" id="mgr-clear-roam">清空漫游历史</button>
            <button class="btn sm ghost" id="mgr-clear-fb">重置关联评价</button>
          </div>
        </section>

        <!-- Duplicates & Short Audio Audit (collapsed by default) -->
        <section class="settings-card" style="margin-top:20px;">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:12px;">
            <div>
              <h2 class="settings-title" style="margin:0;">重复与短音频</h2>
            </div>
            <div style="display:flex;align-items:center;gap:8px;">
              ${
                this.auditExpanded
                  ? `<div class="lib-seg">
                      <button class="lib-seg-btn ${this.showAudit === "dup" ? "active" : ""}" data-audit="dup">重复 (${inv.duplicates ?? 0})</button>
                      <button class="lib-seg-btn ${this.showAudit === "short" ? "active" : ""}" data-audit="short">短音频 (${inv.short ?? 0})</button>
                    </div>`
                  : `<span class="dim tnum" style="font-size:12px;">重复 ${inv.duplicates ?? 0} · 短音频 ${inv.short ?? 0}</span>`
              }
              <button class="btn sm ghost" id="mgr-toggle-audit">${this.auditExpanded ? "收起明细" : "查看明细"}</button>
            </div>
          </div>
          ${
            this.auditExpanded
              ? `<div class="audit-list" style="margin-top:12px;">
            ${
              this.showAudit === "dup"
                ? (inv.dup_samples || []).length
                  ? inv.dup_samples
                      .map(
                        (r) => `<div class="audit-row"><span>${esc(r.title || r.file_name)}</span><span class="dim">${esc(r.artist || "")}</span><span class="muted" style="font-size:11.5px;">${esc(r.duplicate_reason || "重复")}</span></div>`
                      )
                      .join("")
                  : `<div class="dim" style="padding:12px 0;">无重复文件</div>`
                : (inv.short_samples || []).length
                ? inv.short_samples
                    .map(
                      (r) => `<div class="audit-row"><span>${esc(r.title || r.file_name)}</span><span class="dim">${esc(r.artist || "")}</span><span class="muted tnum" style="font-size:11.5px;">${r.duration_sec}s</span></div>`
                    )
                    .join("")
                : `<div class="dim" style="padding:12px 0;">无短音频</div>`
            }
          </div>`
              : ""
          }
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
        this.metadataOnly && "快速扫描", this.optRetry && "重试失败项", this.optUpgrade && "仅更新旧版标签",
        this.taskLimit > 0 && `上限 ${this.taskLimit} 首`,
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
      toast("正在重新加载索引…");
      try {
        const res = await api("/api/admin/reload", { method: "POST", timeout: 180000 });
        await this.onReloadLibrary();
        await this.refresh();
        toast(`索引已刷新：${res.track_count} 首 / ${res.clusters} 个家族`);
      } catch (err) {
        toast("刷新失败：" + err.message);
      }
    });

    this.root.querySelector("#mgr-limit")?.addEventListener("input", (e) => {
      this.taskLimit = Math.max(0, Math.floor(Number(e.target.value) || 0));
      showOptions();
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
      if (kind !== "scan" && !inv.eligible) return toast("请先扫描音乐目录");
      if (kind !== "scan" && (!st.key_source || !st.ffmpeg)) {
        toast("请先补齐所需工具或密钥");
        return this.onOpenSettings();
      }
      const input = this.root.querySelector("#mgr-limit");
      if (!input.checkValidity()) {
        this.root.querySelector(".mgr-options").open = true;
        input.reportValidity();
        return;
      }
      const limit = this.taskLimit;
      this.starting = true;
      this._syncJob();
      try {
        await api("/api/control/start", {
          method: "POST",
          body: JSON.stringify({
            kind,
            directory: st.settings.directory,
            limit,
            metadata_only: kind === "scan" && this.metadataOnly,
            retry: this.optRetry,
            upgrade: kind === "run" ? this.optUpgrade : false,
          }),
        });
        const kindLabel = { scan: "扫描新文件", run: "标签分析", embed: "补全音频向量" }[kind] || kind;
        toast(`已启动：${kindLabel}，完成后自动更新曲库`);
        await this.refresh();
        this._startPolling();
      } catch (err) {
        toast("启动失败：" + err.message);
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
        toast("正在等待当前歌曲结束后停止…");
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
        toast(res.settings.proxy ? `已保存代理：${res.settings.proxy}` : "已切换为直连");
      } catch (err) {
        toast("保存代理失败：" + err.message);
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
        this.playlistError = "请先粘贴公开歌单链接或歌单 ID";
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
        toast(`已导入「${res.playlist?.name || "歌单"}」：匹配 ${st.matched ?? 0} / ${st.total ?? 0} 首`);
        await this.refresh();
      } catch (err) {
        this.playlistError = err.message || "导入失败";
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
        try {
          await api(`/api/playlists/${pid}`, { method: "DELETE" });
          this.expandedUnmatched.delete(pid);
          toast("已移除歌单记录（不影响本地文件）");
          await this.refresh();
        } catch (err) {
          toast("删除失败：" + err.message);
        }
      });
    });

    this.root.querySelector("#mgr-export-favs")?.addEventListener("click", async () => {
      try {
        const favs = await api("/api/user/favorites");
        const ids = favs.items.filter((x) => x.user?.favorite).map((x) => x.id);
        downloadExport("/api/export/m3u", ids, "encore_favorites", "m3u8");
      } catch (err) {
        toast(err.message || "导出失败");
      }
    });
    this.root.querySelector("#mgr-clear-roam")?.addEventListener("click", async () => {
      try {
        await api("/api/user/clear-roam-history", { method: "POST" });
        toast("已清空漫游历史");
        await this.refresh();
      } catch (err) {
        toast(err.message || "操作失败");
      }
    });
    this.root.querySelector("#mgr-clear-fb")?.addEventListener("click", async () => {
      try {
        await api("/api/user/clear-feedback", { method: "POST" });
        toast("已重置关联评价");
        await this.refresh();
      } catch (err) {
        toast(err.message || "操作失败");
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
