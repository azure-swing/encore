import { loading, reveal } from "./motion.js";
import { api, bindDirectoryPicker, esc, toast } from "./utils.js";
import { player } from "./player.js";

const limits = [
  ["concurrency", "并发数", 1, 8],
  ["rpm", "每分钟请求数", 1, 10000],
  ["tpm", "每分钟 Token 数", 1, 10000000],
  ["rpd", "每日请求数", 0, 100000],
];

function limitFields(cfg, prefix) {
  return limits.map(([name, label, min, max]) => {
    const key = prefix + name;
    return `<label class="form-field">
      <span>${label}</span>
      <input type="number" required data-limit="${key}" min="${min}" max="${max}" step="1"
        value="${esc(cfg[key] ?? min)}">
    </label>`;
  }).join("");
}

export class SettingsView {
  constructor(rootEl, session, history) {
    this.history = history;
    this.session = session;
    this.root = rootEl;
    this.status = null;
    this.advancedOpen = false;
    this.request = 0;
  }

  async ensureLoaded() {
    const request = ++this.request;
    if (!this.status) this.root.innerHTML = loading("正在读取本地设置…");
    const status = await api("/api/control/status").catch(() => null);
    if (request !== this.request) return;
    this.status = status;
    this.render();
    reveal(this.root, ".am-page-title");
    reveal(this.root, ".playback-card .toggle-row", { step: 58, delay: 55, limit: 3 });
    reveal(this.root, ".config-card", { from: { opacity: .35, translate: "0 10px" }, delay: 105 });
  }

  render() {
    const st = this.status;
    const cfg = st?.settings;

    this.root.innerHTML = `
      <div class="container settings-wrap">
        <header class="am-page-head" style="margin-bottom:24px;">
          <h1 class="am-page-title"><i lang="en">Settings</i> 设置</h1>
          <a class="btn ghost sm" href="/guide" target="_blank" rel="noopener">使用手册 ↗</a>
        </header>

        <!-- Playback Preferences -->
        <section class="settings-card playback-card">
          <h2 class="settings-title">试听与播放 <small>更改后立即生效</small></h2>

          <label class="toggle-row">
            <span>
              <span class="toggle-label">默认从副歌开始播放</span>
              <span class="toggle-desc">跳至副歌前 2 秒（不足 60 秒从头播）</span>
            </span>
            <span class="switch">
              <input type="checkbox" id="pref-preview-chorus" aria-label="默认从副歌开始播放" ${player.previewChorus ? "checked" : ""} />
              <span class="slider"></span>
            </span>
          </label>

          <label class="toggle-row">
            <span>
              <span class="toggle-label">悬浮 2 秒试听</span>
              <span class="toggle-desc">未播放时悬停 2 秒临时试听，移开即停</span>
            </span>
            <span class="switch">
              <input type="checkbox" id="pref-hover-preview" aria-label="悬浮 2 秒试听" ${player.hoverPreview ? "checked" : ""} />
              <span class="slider"></span>
            </span>
          </label>

          <label class="toggle-row" style="border-bottom:none;padding-bottom:0;">
            <span>
              <span class="toggle-label">自动连播队列与轨迹</span>
              <span class="toggle-desc">单曲播完自动切到下一首</span>
            </span>
            <span class="switch">
              <input type="checkbox" id="pref-auto-next" aria-label="自动连播队列与轨迹" ${player.autoNext ? "checked" : ""} />
              <span class="slider"></span>
            </span>
          </label>
        </section>

        <section class="settings-card personal-settings">
          <h2 class="settings-title">本地记录</h2>
          <label class="toggle-row">
            <span><span class="toggle-label">下次继续</span>
              <span class="toggle-desc">在此浏览器记住曲库位置、筛选与播放队列。打开时暂停，关闭此项会清除恢复记录。</span></span>
            <span class="switch"><input type="checkbox" id="pref-resume" ${this.session.enabled ? "checked" : ""}><span class="slider"></span></span>
          </label>
          <label class="toggle-row">
            <span><span class="toggle-label">记录播放，重新发现</span>
              <span class="toggle-desc">主播放器听满 10 秒记一次。仅在本地保存次数和最后播放时间，试听不计入。关闭后保留已有记录。</span></span>
            <span class="switch"><input type="checkbox" id="pref-history"><span class="slider"></span></span>
          </label>
          <button class="inline-link" id="clear-history">清空播放记录</button>
        </section>
        <!-- Directory & API Settings -->
        <section class="settings-card config-card">
          <h2 class="settings-title">音乐目录与分析</h2>
          <p class="dim">扫描、搜索歌名和播放都可以离线使用。选择本机目录后，前往曲库管理扫描。在线打标与向量分析按需开启。</p>

          ${!st ? `<div role="alert" class="settings-unavailable">
            暂时无法读取目录与分析设置 <button class="btn sm" data-retry>重新读取</button>
          </div>` : `<div class="env-pills">
            <span class="chip ${st?.ffmpeg ? "env-ok" : "env-bad"}">FFmpeg：${st?.ffmpeg ? "已就绪" : "未找到"}</span>
            <span class="chip">打标方式：${st?.cli ? "gemini-api" : "内置接口"}</span>
            <span class="chip ${st?.key_source ? "env-ok" : "env-bad"}">API 密钥：${st?.key_source === "local" ? "本地加密保存" : st?.key_source === "environment" ? "环境变量" : "未配置"}</span>
          </div>

          <div class="form-field">
            <div class="folder-label"><label for="cfg-dir">音乐目录</label>
              <button type="button" class="inline-link" data-pick hidden>选择文件夹…</button>
            </div>
            <input type="text" id="cfg-dir" value="${esc(cfg.directory)}" placeholder="本地音乐目录的绝对路径" />
          </div>
          <details class="config-advanced" ${this.advancedOpen ? "open" : ""}>
            <summary>代理与任务参数 <small>${cfg.proxy ? "已设代理" : "直连"} · 打标 ${cfg.rpm} RPM</small></summary>
            <p class="dim">两项任务分别计数。每日请求数填 0 可关闭本地每日限制，服务商限额仍然生效。</p>
            <div class="form-grid">
              <label class="form-field config-proxy">
                <span>代理地址</span>
                <input type="text" id="cfg-proxy" value="${esc(cfg.proxy)}" placeholder="留空直连，如 http://127.0.0.1:7890" />
              </label>
            </div>
            <h3>听感标签 · Decisions</h3>
            <div class="form-grid">${limitFields(cfg, "")}</div>
            <h3>音频向量 · Embedding</h3>
            <div class="form-grid">${limitFields(cfg, "embed_")}</div>
            <label class="form-field">
              <span>音频取样方式</span>
              <select id="cfg-embed-mode" class="lib-select">
                <option value="center" ${cfg.embed_mode !== "mean_pool" ? "selected" : ""}>中间片段 · 每首一次请求</option>
                <option value="mean_pool" ${cfg.embed_mode === "mean_pool" ? "selected" : ""}>分段取平均 · 长曲会发送多次请求</option>
              </select>
            </label>
            <p class="dim">仅影响接下来生成的向量。已有向量会保留。</p>
          </details>
          <div class="config-save">
            ${!st ? `<span>无法读取当前设置，请稍后重试</span>` : ""}
            <button class="btn primary sm" id="cfg-save-btn">保存目录与参数</button>
          </div>

          <details class="key-box" ${!st?.key_source ? "open" : ""}>
            <summary>API 密钥（可选） <small>${st?.key_source === "local" ? "本地加密保存" : st?.key_source === "environment" ? "由环境变量提供" : "未配置"}</small></summary>
            <p class="dim">${st?.can_save_key ? "密钥会加密保存在本机，仅当前 Windows 用户可以使用。" : "请通过 GEMINI_API_KEY 环境变量配置密钥。"}</p>
            <div class="config-key-actions">
              <input type="password" aria-label="新的 API 密钥" autocomplete="off" id="cfg-key-input" placeholder="输入新的 API 密钥…" ${st?.can_save_key ? "" : "disabled"} />
              <button class="btn sm" id="cfg-key-save" ${st?.can_save_key ? "" : "disabled"}>加密保存</button>
              <button class="btn ghost sm" id="cfg-key-del" ${st?.key_source === "local" ? "" : "disabled"}>清除本地密钥</button>
            </div>
          </details>`}
        </section>
      </div>
    `;

    this._bindEvents();
  }

  _bindEvents() {
    this.history.bindSettings(this.root);
    this.root.querySelector("#pref-resume").onchange = e => this.session.setEnabled(e.target.checked);
    this.root.querySelector("#pref-preview-chorus")?.addEventListener("change", (e) => {
      player.setPreference("previewChorus", e.target.checked);
      toast(e.target.checked ? "已开启：默认从副歌开始播放" : "已关闭：默认从头播放");
    });
    this.root.querySelector("#pref-hover-preview")?.addEventListener("change", (e) => {
      player.setPreference("hoverPreview", e.target.checked);
      toast(e.target.checked ? "已开启悬浮试听" : "已关闭悬浮试听");
    });
    this.root.querySelector("#pref-auto-next")?.addEventListener("change", (e) => {
      player.setPreference("autoNext", e.target.checked);
      toast(e.target.checked ? "已开启自动连播" : "已关闭自动连播");
    });

    if (!this.status) {
      this.root.querySelector("[data-retry]").onclick = () => this.ensureLoaded();
      return;
    }
    const advanced = this.root.querySelector(".config-advanced");
    advanced.ontoggle = () => { if (advanced.isConnected) this.advancedOpen = advanced.open; };
    bindDirectoryPicker(this.root.querySelector("[data-pick]"), this.root.querySelector("#cfg-dir"), this.status?.can_pick_directory);
    this.root.querySelector("#cfg-save-btn")?.addEventListener("click", async () => {
      for (const input of advanced.querySelectorAll("input[type=number]")) {
        if (!input.checkValidity()) {
          advanced.open = true;
          input.reportValidity();
          return;
        }
      }
      try {
        await api("/api/control/settings", {
          method: "POST",
          body: JSON.stringify({
            directory: this.root.querySelector("#cfg-dir").value.trim(),
            proxy: this.root.querySelector("#cfg-proxy").value.trim(),
            embed_mode: this.root.querySelector("#cfg-embed-mode").value,
            ...Object.fromEntries([...advanced.querySelectorAll("[data-limit]")].map(input =>
              [input.dataset.limit, input.valueAsNumber]
            )),
          }),
        });
        toast("已保存目录与限流设置");
        await this.ensureLoaded();
      } catch (err) {
        toast("保存失败：" + err.message);
      }
    });

    this.root.querySelector("#cfg-key-save")?.addEventListener("click", async () => {
      const val = this.root.querySelector("#cfg-key-input").value.trim();
      if (!val) return toast("请输入密钥");
      try {
        await api("/api/control/key", { method: "POST", body: JSON.stringify({ value: val }) });
        toast("密钥已加密保存");
        await this.ensureLoaded();
      } catch (err) {
        toast("保存密钥失败：" + err.message);
      }
    });

    this.root.querySelector("#cfg-key-del")?.addEventListener("click", async () => {
      try {
        await api("/api/control/key", { method: "POST", body: JSON.stringify({ delete: true }) });
        toast("已清除本地保存的密钥");
        await this.ensureLoaded();
      } catch (err) {
        toast("清除失败：" + err.message);
      }
    });
  }
}
