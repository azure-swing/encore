import { trText, htmlMsg, onLanguage, guideUrl } from "./i18n.js";
import { reveal } from "./motion.js";
import { api, bindDirectoryPicker, esc } from "./utils.js";

// A sleeve and a vinyl disc share the same paper cut-out in light and dark mode.
export async function showImport(root, { onOpenManage, onOpenSettings, getMeta }) {
  const error = getMeta()?.index_error;
  root.innerHTML = `
    <section class="first-listen">
      <div class="first-copy">
        <div class="first-label">ENCORE &nbsp;/&nbsp; SIDE A</div>
        <h1>${htmlMsg("onboarding.003")}<span>${htmlMsg("onboarding.punct")}</span></h1>
        <p>${htmlMsg("onboarding.004")}</p>
        <form class="first-import">
          <div class="folder-label"><label for="first-dir">${htmlMsg("onboarding.005")}</label>
            <button type="button" class="inline-link" data-pick hidden>${htmlMsg("settings.027")}</button>
          </div>
          <div class="first-input">
            <input id="first-dir" required type="text" autocomplete="off" spellcheck="false"
              placeholder="${htmlMsg("onboarding.002")}" aria-describedby="first-message">
            <button type="submit" class="btn primary" disabled>${htmlMsg("onboarding.006")}</button>
          </div>
          <label class="first-analysis"><input type="checkbox" checked id="first-audio">
            ${htmlMsg("onboarding.007")}
          </label>
          <div role="status" id="first-message">${esc(error || trText("onboarding.001"))}</div>
        </form>
        <div class="first-links">
          <button type="button" class="inline-link" data-manage>${htmlMsg("onboarding.008")}</button>
          <button type="button" class="inline-link" data-settings>${htmlMsg("onboarding.009")}</button>
          <a class="inline-link" href="${guideUrl()}" target="_blank" rel="noopener">${htmlMsg("settings.045")}</a>
        </div>
      </div>
      <div class="first-art" aria-hidden="true">
        <div class="first-record"></div>
        <div class="first-sleeve">
          <b>Encore</b><i>01</i><div></div>
          <small>LOCAL LIBRARY &nbsp; / &nbsp; STEREO</small>
        </div>
      </div>
    </section>`;
  const form = root.querySelector(".first-import");
  const button = form.querySelector("button[type=submit]");
  const field = form.querySelector("#first-dir");
  const analyze = form.querySelector("#first-audio");
  const message = form.querySelector("#first-message");
  reveal(root, ".first-copy", { from: { translate: "-12px 0", opacity: .4 } });
  reveal(root, ".first-sleeve", { from: { translate: "0 22px", rotate: "7deg", opacity: .1 }, duration: 440 });
  reveal(root, ".first-record", { from: { translate: "-24% 21%", rotate: "-51deg" }, duration: 730, delay: 90 });
  root.querySelector("[data-settings]").onclick = onOpenSettings;
  root.querySelector("[data-manage]").onclick = onOpenManage;
  let settings;
  try {
    const status = await api("/api/control/status");
    if (!form.isConnected) return;
    settings = status.settings;
    bindDirectoryPicker(form.querySelector("[data-pick]"), field, status.can_pick_directory);
    if (!field.value) field.value = settings.directory;
    analyze.disabled = analyze.hidden = !status.ffmpeg;
    analyze.checked = status.ffmpeg;
    analyze.closest("label").hidden = !status.ffmpeg;
    if (["running", "stopping"].includes(status.job.state)) {
      message.textContent = trText("onboarding.010");
      button.textContent = trText("onboarding.011");
      button.onclick = (event) => { event.preventDefault(); onOpenManage(); };
    } else if (!status.ffmpeg) {
      message.textContent = trText("onboarding.012");
    }
    button.disabled = Boolean(error);
  } catch (err) {
    message.textContent = err.message;
    button.textContent = trText("app.016");
    button.disabled = false;
    button.onclick = (event) => { event.preventDefault(); location.reload(); };
    return;
  }
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (button.disabled) return;
    button.disabled = true;
    try {
      const directory = field.value.trim().replace(/^["']|["']$/g, "");
      const saved = await api("/api/control/settings", {
        method: "POST", body: JSON.stringify({ ...settings, directory }),
      });
      await api("/api/control/start", {
        method: "POST", body: JSON.stringify({ kind: "scan", directory: saved.settings.directory, metadata_only: !analyze.checked }),
      });
      if (form.isConnected) onOpenManage();
    } catch (err) {
      message.textContent = err.message;
      field.focus();
    } finally {
      button.disabled = false;
    }
  };
}

let scenes;
onLanguage(() => { scenes = {
  map: ["Astra", trText("index.009"), trText("onboarding.013")],
  roam: ["Neon", trText("index.010"), trText("onboarding.014")],
  bridge: ["Bridge", trText("index.011"), trText("onboarding.015")],
  query: ["Find", trText("index.013"), trText("onboarding.016")],
  crate: ["Crate", trText("index.008"), trText("onboarding.017")],
  showcase: ["Almanac", trText("index.012"), trText("onboarding.018")],
}; });

export function needsTracks(view, count) {
  return Object.hasOwn(scenes, view) && count < (view === "bridge" ? 2 : 1);
}

export function showCollectionPrompt(root, name, playlist, canExpand, proceed, manage) {
  const [mark, title, hint] = scenes[name];
  const message = !playlist ? esc(hint) : name === "bridge"
    ? htmlMsg("onboarding.019", esc(playlist.name))
    : htmlMsg("onboarding.020", esc(playlist.name));
  root.dataset.scene = name;
  root.innerHTML = `<div class="collection-prompt">
    <h1><i lang="en" aria-hidden="true">${mark}</i>${title}</h1>
    <p>${message}</p>
    <div>
      <button type="button" class="btn primary">${canExpand ? trText("onboarding.021") : trText("onboarding.022")}</button>
      <button type="button" class="btn">${htmlMsg("index.016")}</button>
    </div>
  </div>`;
  root.querySelector(".primary").onclick = proceed;
  root.querySelector(".btn:last-child").onclick = manage;
  reveal(root, "h1, p, .collection-prompt > div", { step: 45, limit: 3 });
}
