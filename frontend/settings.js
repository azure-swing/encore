import { trText, htmlMsg, onLanguage, getLanguagePreference, guideUrl } from "./i18n.js";
import { loading, reducedMotion, reveal } from "./motion.js";
import { api, bindDirectoryPicker, downloadExport, esc, toast } from "./utils.js";
import { player } from "./player.js";

let limits;
onLanguage(() => { limits = [
  ["concurrency", trText("settings.001"), 1, 8],
  ["rpm", trText("settings.002"), 1, 10000],
  ["tpm", trText("settings.003"), 1, 10000000],
  ["rpd", trText("settings.004"), 0, 100000],
]; });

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
  constructor(rootEl, session, history, { onLanguageChange } = {}) {
    this.history = history;
    this.session = session;
    this.onLanguageChange = onLanguageChange;
    this.root = rootEl;
    this.status = null;
    this.userStats = null;
    this.advancedOpen = false;
    this.request = 0;
  }

  async ensureLoaded({ focusProxy = false } = {}) {
    const request = ++this.request;
    if (focusProxy) this.advancedOpen = true;
    if (!this.status) this.root.innerHTML = loading(trText("settings.005"));
    const [status, meta] = await Promise.all([
      api("/api/control/status").catch(() => null),
      api("/api/meta").catch(() => null),
    ]);
    if (request !== this.request) return;
    this.status = status;
    this.userStats = meta?.user_stats || this.userStats || {};
    this.render();
    reveal(this.root, ".am-page-title");
    reveal(this.root, ".playback-card .toggle-row", { step: 58, delay: 55, limit: 3 });
    reveal(this.root, ".config-card", { from: { opacity: .35, translate: "0 10px" }, delay: 105 });
    if (focusProxy && this.root.classList.contains("active")) {
      const proxyInput = this.root.querySelector("#cfg-proxy");
      if (proxyInput) {
        proxyInput.focus({ preventScroll: true });
        proxyInput.scrollIntoView({ block: "center", behavior: reducedMotion.matches ? "instant" : "smooth" });
      }
    }
  }

  render() {
    const st = this.status;
    const cfg = st?.settings;
    const ust = this.userStats || {};
    const feedbackCount = (ust.feedback_good ?? 0) + (ust.feedback_bad ?? 0);
    const activeStorage = st?.key_source === "local" ? (st?.key_storage || "") : "";
    const targetStorage = activeStorage || st?.preferred_key_storage || "dpapi";
    const keyStatusLabel = st?.key_source === "local"
      ? (activeStorage === "private_file" ? trText("settings.keyLocalFile") : trText("settings.011"))
      : st?.key_source === "environment" ? trText("settings.012") : trText("settings.013");
    const keyHintText = !st?.can_save_key
      ? trText("settings.019")
      : targetStorage === "keychain" ? trText("settings.keyKeychainHint")
      : targetStorage === "secret_service" ? trText("settings.keySecretServiceHint")
      : targetStorage === "private_file" ? trText("settings.keyPrivateFileHint")
      : trText("settings.018");
    const keySaveLabel = targetStorage === "private_file" ? trText("settings.saveKey") : trText("settings.040");

    this.root.innerHTML = `
      <div class="container settings-wrap">
        <header class="am-page-head" style="margin-bottom:24px;">
          <h1 class="am-page-title"><i lang="en">Settings</i> ${htmlMsg("index.017")}</h1>
          <a class="btn ghost sm" href="${guideUrl()}" target="_blank" rel="noopener">${htmlMsg("settings.045")}</a>
        </header>

        <label class="settings-card language-picker"><span class="toggle-label">${htmlMsg("settings.046")}</span><select id="language-select"><option value="auto">${htmlMsg("settings.047")}</option><option lang="zh-CN" value="zh-CN">简体中文</option><option lang="zh-TW" value="zh-TW">繁體中文</option><option lang="en" value="en">English</option><option lang="ja" value="ja">日本語</option><option lang="ko" value="ko">한국어</option><option lang="es" value="es">Español</option><option lang="fr" value="fr">Français</option><option lang="de" value="de">Deutsch</option><option lang="ru" value="ru">Русский</option></select></label>
        <section class="settings-card playback-card">
          <h2 class="settings-title">${htmlMsg("settings.048")} <small>${htmlMsg("settings.049")}</small></h2>

          <label class="toggle-row">
            <span>
              <span class="toggle-label">${htmlMsg("settings.042")}</span>
              <span class="toggle-desc">${htmlMsg("settings.050")}</span>
            </span>
            <span class="switch">
              <input type="checkbox" id="pref-preview-chorus" aria-label="${htmlMsg("settings.042")}" ${player.previewChorus ? "checked" : ""} />
              <span class="slider"></span>
            </span>
          </label>

          <label class="toggle-row">
            <span>
              <span class="toggle-label">${htmlMsg("settings.043")}</span>
              <span class="toggle-desc">${htmlMsg("settings.051")}</span>
            </span>
            <span class="switch">
              <input type="checkbox" id="pref-hover-preview" aria-label="${htmlMsg("settings.043")}" ${player.hoverPreview ? "checked" : ""} />
              <span class="slider"></span>
            </span>
          </label>

          <label class="toggle-row" style="border-bottom:none;padding-bottom:0;">
            <span>
              <span class="toggle-label">${htmlMsg("settings.044")}</span>
              <span class="toggle-desc">${htmlMsg("settings.052")}</span>
            </span>
            <span class="switch">
              <input type="checkbox" id="pref-auto-next" aria-label="${htmlMsg("settings.044")}" ${player.autoNext ? "checked" : ""} />
              <span class="slider"></span>
            </span>
          </label>
        </section>

        <section class="settings-card personal-settings">
          <h2 class="settings-title">${htmlMsg("settings.053")}</h2>
          <label class="toggle-row">
            <span><span class="toggle-label">${htmlMsg("settings.054")}</span>
              <span class="toggle-desc">${htmlMsg("settings.055")}</span></span>
            <span class="switch"><input type="checkbox" id="pref-resume" ${this.session.enabled ? "checked" : ""}><span class="slider"></span></span>
          </label>
          <label class="toggle-row">
            <span><span class="toggle-label">${htmlMsg("settings.056")}</span>
              <span class="toggle-desc">${htmlMsg("settings.057")}</span></span>
            <span class="switch"><input type="checkbox" id="pref-history"><span class="slider"></span></span>
          </label>
          <div class="personal-data-block">
            <div class="personal-stats tnum">
              <span>${htmlMsg("index.028")} <strong>${ust.favorites ?? 0}</strong></span>
              <span>${htmlMsg("manage.101")} <strong>${ust.notes ?? 0}</strong></span>
              <span>${htmlMsg("manage.102")} <strong>${ust.feedback_good ?? 0} / ${ust.feedback_bad ?? 0}</strong></span>
              <span>${htmlMsg("manage.103")} <strong>${ust.roam_steps ?? 0}</strong></span>
            </div>
            <div class="personal-actions">
              <button class="btn sm ghost" id="settings-export-favs" type="button" ${!(ust.favorites > 0) ? "disabled" : ""}>${htmlMsg("manage.104")}</button>
              <button class="btn sm ghost" id="clear-history" type="button">${htmlMsg("settings.058")}</button>
              <button class="btn sm ghost" id="settings-clear-roam" type="button" ${!(ust.roam_steps > 0) ? "disabled" : ""}>${htmlMsg("manage.105")}</button>
              <button class="btn sm ghost" id="settings-clear-fb" type="button" ${!feedbackCount ? "disabled" : ""}>${htmlMsg("manage.106")}</button>
            </div>
          </div>
        </section>
        <!-- Directory & API Settings -->
        <section class="settings-card config-card">
          <h2 class="settings-title">${htmlMsg("settings.059")}</h2>
          <p class="dim">${htmlMsg("settings.060")}</p>

          ${!st ? `<div role="alert" class="settings-unavailable">
            ${htmlMsg("settings.006")} <button class="btn sm" data-retry>${htmlMsg("settings.007")}</button>
          </div>` : `<div class="env-pills">
            <span class="chip ${st?.ffmpeg ? "env-ok" : "env-bad"}">FFmpeg · ${st?.ffmpeg ? trText("settings.008") : trText("settings.009")}</span>
            <span class="chip">${htmlMsg("settings.024", st?.cli ? "gemini-api" : trText("settings.010"))}</span>
            <span class="chip ${st?.key_source ? "env-ok" : "env-bad"}">${htmlMsg("settings.025", keyStatusLabel)}</span>
          </div>

          <div class="form-field">
            <div class="folder-label"><label for="cfg-dir">${htmlMsg("settings.026")}</label>
              <button type="button" class="inline-link" data-pick hidden>${htmlMsg("settings.027")}</button>
            </div>
            <input type="text" id="cfg-dir" value="${esc(cfg.directory)}" placeholder="${htmlMsg("settings.020")}" />
          </div>
          <details class="config-advanced" ${this.advancedOpen ? "open" : ""}>
            <summary>${htmlMsg("settings.028")} <small>${htmlMsg("settings.029", cfg.proxy ? trText("settings.014") : trText("settings.015"), cfg.rpm)}</small></summary>
            <p class="dim">${htmlMsg("settings.030")}</p>
            <div class="form-grid">
              <div class="form-field config-proxy">
                <div class="folder-label">
                  <label for="cfg-proxy">${htmlMsg("settings.031")}</label>
                  <div class="proxy-quick-actions">
                    ${st?.detected_proxy ? `<button type="button" class="inline-link" id="cfg-proxy-detected" ${cfg.proxy === st.detected_proxy ? "hidden" : ""}>${htmlMsg("manage.039", esc(st.detected_proxy))}</button>` : ""}
                    <button type="button" class="inline-link" id="cfg-proxy-clear" ${cfg.proxy ? "" : "hidden"}>${htmlMsg("manage.097")}</button>
                  </div>
                </div>
                <input type="text" id="cfg-proxy" value="${esc(cfg.proxy)}" placeholder="${htmlMsg("settings.021")}" />
              </div>
            </div>
            <h3>${htmlMsg("settings.032")}</h3>
            <div class="form-grid">${limitFields(cfg, "")}</div>
            <h3>${htmlMsg("settings.033")}</h3>
            <div class="form-grid">${limitFields(cfg, "embed_")}</div>
            <label class="form-field">
              <span>${htmlMsg("settings.034")}</span>
              <select id="cfg-embed-mode" class="lib-select">
                <option value="center" ${cfg.embed_mode !== "mean_pool" ? "selected" : ""}>${htmlMsg("settings.035")}</option>
                <option value="mean_pool" ${cfg.embed_mode === "mean_pool" ? "selected" : ""}>${htmlMsg("settings.036")}</option>
              </select>
            </label>
            <p class="dim">${htmlMsg("settings.037")}</p>
          </details>
          <div class="config-save">
            ${!st ? `<span>${htmlMsg("settings.016")}</span>` : ""}
            <button class="btn primary sm" id="cfg-save-btn">${htmlMsg("settings.038")}</button>
          </div>

          <details class="key-box" ${!st?.key_source ? "open" : ""}>
            <summary>${htmlMsg("settings.039")} <small>${st?.key_source === "local" ? keyStatusLabel : st?.key_source === "environment" ? trText("settings.017") : trText("settings.013")}</small></summary>
            <p class="dim">${keyHintText}</p>
            <div class="config-key-actions">
              <input type="password" aria-label="${htmlMsg("settings.022")}" autocomplete="off" id="cfg-key-input" placeholder="${htmlMsg("settings.023")}" ${st?.can_save_key ? "" : "disabled"} />
              <button class="btn sm" id="cfg-key-save" ${st?.can_save_key ? "" : "disabled"}>${keySaveLabel}</button>
              <button class="btn ghost sm" id="cfg-key-del" ${st?.key_source === "local" ? "" : "disabled"}>${htmlMsg("settings.041")}</button>
            </div>
          </details>`}
        </section>
      </div>
    `;

    this._bindEvents();
  }

  _bindEvents() {
    const langSelect = this.root.querySelector("#language-select");
    if (langSelect) {
      langSelect.value = getLanguagePreference();
      langSelect.onchange = async (e) => {
        langSelect.disabled = true;
        try {
          await this.onLanguageChange?.(e.target.value);
        } catch (err) {
          toast(err.message);
          langSelect.value = getLanguagePreference();
        } finally {
          if (langSelect.isConnected) langSelect.disabled = false;
        }
      };
    }
    this.history.bindSettings(this.root);
    this.root.querySelector("#pref-resume").onchange = e => this.session.setEnabled(e.target.checked);
    this.root.querySelector("#pref-preview-chorus")?.addEventListener("change", (e) => {
      player.setPreference("previewChorus", e.target.checked);
      toast(e.target.checked ? trText("settings.061") : trText("settings.062"));
    });
    this.root.querySelector("#pref-hover-preview")?.addEventListener("change", (e) => {
      player.setPreference("hoverPreview", e.target.checked);
      toast(e.target.checked ? trText("settings.063") : trText("settings.064"));
    });
    this.root.querySelector("#pref-auto-next")?.addEventListener("change", (e) => {
      player.setPreference("autoNext", e.target.checked);
      toast(e.target.checked ? trText("settings.065") : trText("settings.066"));
    });

    this.root.querySelector("#settings-export-favs")?.addEventListener("click", async () => {
      try {
        const favs = await api("/api/user/favorites");
        const ids = favs.items.filter((x) => x.user?.favorite).map((x) => x.id);
        downloadExport("/api/export/m3u", ids, "encore_favorites", "m3u8");
      } catch (err) {
        toast(err.message || trText("manage.128"));
      }
    });
    this.root.querySelector("#settings-clear-roam")?.addEventListener("click", async () => {
      try {
        await api("/api/user/clear-roam-history", { method: "POST" });
        toast(trText("manage.129"));
        await this.ensureLoaded();
      } catch (err) {
        toast(err.message || trText("manage.130"));
      }
    });
    this.root.querySelector("#settings-clear-fb")?.addEventListener("click", async () => {
      try {
        await api("/api/user/clear-feedback", { method: "POST" });
        toast(trText("manage.131"));
        await this.ensureLoaded();
      } catch (err) {
        toast(err.message || trText("manage.130"));
      }
    });

    if (!this.status) {
      this.root.querySelector("[data-retry]").onclick = () => this.ensureLoaded();
      return;
    }
    const advanced = this.root.querySelector(".config-advanced");
    advanced.ontoggle = () => { if (advanced.isConnected) this.advancedOpen = advanced.open; };
    const proxyInput = this.root.querySelector("#cfg-proxy");
    const proxyDetected = this.root.querySelector("#cfg-proxy-detected");
    const proxyClear = this.root.querySelector("#cfg-proxy-clear");
    const syncProxyBtns = () => {
      const val = proxyInput?.value.trim() || "";
      if (proxyDetected) proxyDetected.hidden = val === (this.status?.detected_proxy || "");
      if (proxyClear) proxyClear.hidden = !val;
    };
    proxyInput?.addEventListener("input", syncProxyBtns);
    proxyDetected?.addEventListener("click", () => {
      if (!proxyInput || !this.status?.detected_proxy) return;
      proxyInput.value = this.status.detected_proxy;
      syncProxyBtns();
      proxyInput.focus();
    });
    proxyClear?.addEventListener("click", () => {
      if (!proxyInput) return;
      proxyInput.value = "";
      syncProxyBtns();
      proxyInput.focus();
    });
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
        toast(trText("settings.067"));
        await this.ensureLoaded();
      } catch (err) {
        toast(trText("settings.068") + err.message);
      }
    });

    this.root.querySelector("#cfg-key-save")?.addEventListener("click", async () => {
      const val = this.root.querySelector("#cfg-key-input").value.trim();
      if (!val) return toast(trText("settings.069"));
      try {
        const res = await api("/api/control/key", { method: "POST", body: JSON.stringify({ value: val }) });
        toast(res?.key_storage === "private_file" ? trText("settings.keySavedPrivate") : trText("settings.070"));
        await this.ensureLoaded();
      } catch (err) {
        toast(trText("settings.071") + err.message);
      }
    });

    this.root.querySelector("#cfg-key-del")?.addEventListener("click", async () => {
      try {
        await api("/api/control/key", { method: "POST", body: JSON.stringify({ delete: true }) });
        toast(trText("settings.072"));
        await this.ensureLoaded();
      } catch (err) {
        toast(trText("settings.073") + err.message);
      }
    });
  }
}
