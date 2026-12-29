import { api, bindDirectoryPicker, esc } from "./utils.js";

// A sleeve and a vinyl disc share the same paper cut-out in light and dark mode.
export async function showImport(root, { onOpenManage, onOpenSettings, getMeta }) {
  const error = getMeta()?.index_error;
  root.innerHTML = `
    <section class="first-listen">
      <div class="first-copy">
        <div class="first-label">ENCORE &nbsp;/&nbsp; SIDE A</div>
        <h1>从你的歌开始<span>。</span></h1>
        <p>选一个音乐文件夹。扫描完成后，就能搜索、播放和收藏。</p>
        <form class="first-import">
          <div class="folder-label"><label for="first-dir">本机音乐目录</label>
            <button type="button" class="inline-link" data-pick hidden>选择文件夹…</button>
          </div>
          <div class="first-input">
            <input id="first-dir" required type="text" autocomplete="off" spellcheck="false"
              placeholder="粘贴音乐文件夹的完整路径" aria-describedby="first-message">
            <button type="submit" class="btn primary" disabled>扫描入库 ↗</button>
          </div>
          <label class="first-analysis"><input type="checkbox" checked id="first-audio">
            同时在本机生成音高线和副歌试听位置
          </label>
          <div role="status" id="first-message">${esc(error || "扫描不需要密钥，不上传音频，也不移动原文件。")}</div>
        </form>
        <div class="first-links">
          <button type="button" class="inline-link" data-manage>查看任务进度</button>
          <button type="button" class="inline-link" data-settings>目录与分析设置</button>
          <a class="inline-link" href="/guide" target="_blank" rel="noopener">使用手册 ↗</a>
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
      message.textContent = "曲库任务正在进行，可以在曲库管理中查看进度。";
      button.textContent = "查看任务";
      button.onclick = (event) => { event.preventDefault(); onOpenManage(); };
    } else if (!status.ffmpeg) {
      message.textContent = "未找到 FFmpeg。可以先入库，以后再次扫描就能补齐本地音频分析。";
    }
    button.disabled = Boolean(error);
  } catch (err) {
    message.textContent = err.message;
    button.textContent = "重新连接";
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
