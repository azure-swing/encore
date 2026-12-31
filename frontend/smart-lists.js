import { trText, htmlMsg } from "./i18n.js";
import { api, esc, toast } from "./utils.js";
import { conditionLabel, SoundFilters } from "./sound-filters.js";
import { refreshFavorites } from "./favorites.js";
import { quadIdOf, quadLabelOf } from "./palette.js";

const endpoint = "/api/user/smart";
const fields = ["type", "id", "choice_id", "value", "label", "canonical_name", "category", "min", "max", "confidence", "cutoff", "negate", "cluster_id"];
const rule = entry => Object.fromEntries(fields.filter(key => entry[key] != null).map(key => [key, entry[key]]));

export function captureRules(lib) {
  return {
    version: 1, playlist: lib.getPlaylist()?.id ?? null,
    search: lib.search, saved: lib.filterMode === "fav", sort: lib.sort,
    quad: quadIdOf(lib.quadFilter) || null, brush: lib.brushRect, spices: [...lib.spiceFilter],
    entries: lib.sound.entries.map(rule),
  };
}

// Resolve into a temporary filter before changing the visible scope. Failed reads
// must not turn a restricted list into an accidental full-library selection.
export async function prepareRules(app, state) {
  const lib = app.libraryView;
  const pl = state.playlist == null ? null : app.sidebarPlaylists.find(p => p.id === state.playlist);
  if (state.playlist != null && !pl) throw new Error(trText("smart-lists.001"));
  const resolvedQuad = state.quad ? quadLabelOf(state.quad) : null;
  if (state.version !== 1 || typeof state.search !== "string" || !Array.isArray(state.entries) ||
      !Array.isArray(state.spices) ||
      !state.spices.every(v => /^[1-4]:-?1$/.test(v)) ||
      (state.quad && !resolvedQuad) ||
      (state.brush && !["v0","v1","e0","e1"].every(k => Number.isFinite(state.brush[k])))) {
    throw new Error(trText("smart-lists.002"));
  }
  const entries = state.entries.map(raw => {
    const c = rule(raw);
    if (!["choice","tag","score","bpm","favorite","cluster"].includes(c.type)) throw new Error(trText("smart-lists.003"));
    if (["min","max","cutoff","confidence"].some(key => key in c && !Number.isFinite(c[key]))) {
      throw new Error(trText("smart-lists.004"));
    }
    if (c.type === "cluster") {
      const target = c.canonical_name || c.label;
      const clusters = app.meta.clusters.filter(group =>
        (group.canonical_name && group.canonical_name === target) || group.name === target || group.name === c.label
      );
      const group = clusters.find(group => group.id === c.cluster_id) || (clusters.length === 1 && clusters[0]);
      if (!group) throw new Error(trText("smart-lists.005"));
      return {
        ...c, id: "cluster:" + group.id, cluster_id: group.id,
        label: group.name, canonical_name: group.canonical_name || group.name,
        category: trText("library.060"), color: group.color,
      };
    }
    return c;
  });
  const sound = new SoundFilters({ getMeta: () => app.meta });
  await Promise.all([sound.replace(entries), state.saved && refreshFavorites()]);
  return () => {
    app._setActivePlaylist(pl);
    lib.sound.reset();
    lib.sound.entries = sound.entries;
    Object.assign(lib, { search: state.search, sort: String(state.sort || "default"),
      filterMode: state.saved ? "fav" : "all", quadFilter: resolvedQuad,
      brushRect: state.brush, spiceFilter: new Set(state.spices), rulesOpen: false });
  };
}

export class SmartLists {
  constructor(app) {
    this.app = app;
    this.items = [];
    this.request = 0;
    this.root = document.getElementById("sidebar-smart");
    this.root.onclick = e => {
      const button = e.target.closest("[data-smart]");
      if (!button) return;
      const item = this.items.find(i => i.id === Number(button.dataset.smart));
      if (button.hasAttribute("data-edit")) this.edit(item);
      else this.open(item);
    };
  }

  async load() {
    try {
      this.items = (await api(endpoint)).items;
      this.render();
    } catch (err) { toast(err.message); }
  }

  render() {
    this.root.hidden = !this.items.length;
    this.root.innerHTML = this.items.map(i => `<div class="smart-row">
      <button class="sidebar-pl-item" data-smart="${i.id}" title="${htmlMsg("smart-lists.006", esc(i.name))}">
        <span class="smart-mark" aria-hidden="true">✧</span><span class="sidebar-pl-name">${esc(i.name)}</span></button>
      <button class="smart-edit" data-smart="${i.id}" data-edit title="${htmlMsg("smart-lists.007")}" aria-label="${htmlMsg("smart-lists.008", esc(i.name))}">•••</button></div>`).join("");
    this.sync();
  }

  sync() {
    this.app.syncNavigation();
    const lib = this.app.libraryView;
    const active = this.app.currentView === "library" && this.active;
    const current = active ? JSON.stringify(captureRules(lib)) : "";
    this.root.querySelectorAll(".smart-row").forEach((el, i) => {
      const match = active === this.items[i].id;
      el.classList.toggle("selected", match);
      el.classList.toggle("modified", match && current !== JSON.stringify(this.items[i].rules));
      el.querySelector("button").setAttribute("aria-pressed", String(match));
      if (match) el.querySelector("button").setAttribute("aria-current", "page");
      else el.querySelector("button").removeAttribute("aria-current");
    });
  }

  async open(item) {
    const request = ++this.request;
    try {
      const apply = await prepareRules(this.app, item.rules);
      if (request !== this.request) return;
      this.app.navigation?.mark();
      apply();
      this.active = item.id;
      this.app.scrollPositions.delete("library");
      this.app.switchView("library");
    } catch (err) { if (request === this.request) toast(err.message); }
  }

  saveQuery(query) {
    this.edit(null, false, {
      version: 1, playlist: query.activePlaylist?.id ?? null,
      search: query.text, saved: false, sort: query.sort, quad: null, brush: null,
      spices: [], entries: query.sound.entries.map(rule),
    });
  }

  edit(item = null, fromLibrary = false, fromQuery = null) {
    const lib = this.app.libraryView;
    const rules = fromQuery || (fromLibrary ? captureRules(lib) : item.rules);
    const pl = this.app.sidebarPlaylists.find(p => p.id === rules.playlist);
    const labels = [rules.playlist != null ? pl?.name || trText("smart-lists.009") : trText("spotlight.001"), rules.saved && trText("index.028"),
      rules.search, quadLabelOf(rules.quad) || rules.quad, rules.brush && trText("smart-lists.010"), rules.spices.length && trText("smart-lists.011"),
      ...rules.entries.map(conditionLabel)].filter(Boolean);
    const dialog = document.createElement("dialog");
    dialog.className = "list-editor";
    dialog.setAttribute("aria-labelledby", "smart-title");
    dialog.innerHTML = `<form><h2 id="smart-title">${fromLibrary || fromQuery ? trText("library.074") : trText("smart-lists.007")}</h2>
      <p>${htmlMsg("smart-lists.018")}</p>
      <div class="smart-tags">${labels.map(s => `<span>${esc(s)}</span>`).join("")}</div>
      <input required maxlength="64" aria-label="${htmlMsg("smart-lists.016")}" placeholder="${htmlMsg("smart-lists.017")}" value="${esc(item?.name || "")}">
      <p role="alert"></p><footer>
      ${item && !fromLibrary ? `<button class="inline-link" type="button" data-remove>${htmlMsg("smart-lists.012")}</button>` : ""}
      ${item && fromLibrary ? `<button class="inline-link" type="button" data-copy>${htmlMsg("smart-lists.013")}</button>` : ""}
      <button class="btn ghost sm" type="button" data-cancel>${htmlMsg("sound-filters.079")}</button>
      <button class="btn primary sm" type="submit">${item && fromLibrary ? trText("smart-lists.014") : trText("smart-lists.015")}</button></footer></form>`;
    document.body.append(dialog);
    const input = dialog.querySelector("input");
    const error = dialog.querySelector('[role="alert"]');
    const submit = async (remove, copy = false) => {
      const name = input.value.trim();
      if (!remove && !name) { error.textContent = trText("smart-lists.019"); return; }
      const id = copy ? null : item?.id;
      const buttons = [...dialog.querySelectorAll("button")];
      buttons.forEach(b => b.disabled = true);
      try {
        if (remove) await api(endpoint + "/" + id, { method: "DELETE" });
        else {
          const saved = await api(endpoint, { method: "POST", body: JSON.stringify({ id, name, rules }) });
          if (fromLibrary) this.active = saved.id;
        }
        if (remove && id === this.active) this.active = null;
        dialog.close();
        await this.load();
        if (lib.root.classList.contains("active")) lib.render(lib.viewport.position());
        toast(remove ? trText("smart-lists.020") : trText("smart-lists.021"));
      } catch (err) { error.textContent = err.message; }
      finally { buttons.forEach(b => b.disabled = false); }
    };
    dialog.querySelector("[data-cancel]").onclick = () => dialog.close();
    dialog.querySelector("[data-copy]")?.addEventListener("click", () => submit(false, true));
    dialog.querySelector("[data-remove]")?.addEventListener("click", e => {
      if (e.currentTarget.dataset.confirm) return submit(true);
      e.currentTarget.dataset.confirm = "1";
      e.currentTarget.textContent = trText("smart-lists.022");
    });
    dialog.querySelector("form").onsubmit = e => {
      e.preventDefault();
      submit(false);
    };
    dialog.onclose = () => dialog.remove();
    dialog.showModal();
    input.select();
  }
}
