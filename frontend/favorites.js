import { trText } from "./i18n.js";
import { reveal } from "./motion.js";
import { updateTrack } from "./track-notes.js";
import { api, toast } from "./utils.js";

// Buttons in the player, the library and a detail pane can refer to the same
// track through different objects. Only a confirmed user-store write changes it.
export const favoriteIds = new Set();
const changes = new EventTarget();
const pending = new Set();
let loaded = false;
let loading = null;
let version = 0;

export function onFavoritesChange(listener) {
  changes.addEventListener("change", event => listener(event.detail));
}

function paint(button) {
  const id = Number(button.dataset.favId);
  const active = favoriteIds.has(id);
  button.title = active ? trText("favorites.001") : trText("index.028");
  button.setAttribute("aria-label", button.title);
  button.setAttribute("aria-pressed", String(active));
  button.setAttribute("aria-busy", String(pending.has(id)));
  button.classList.toggle("active-heart", active);
  button.querySelector("svg")?.setAttribute("fill", active ? "currentColor" : "none");
}

function notify(id) {
  document.querySelectorAll(id == null ? "[data-fav-id]" : `[data-fav-id="${id}"]`).forEach(paint);
  changes.dispatchEvent(new CustomEvent("change", { detail: id }));
}

export function refreshFavorites() {
  if (loading) return loading;
  const stamp = version;
  loading = api("/api/user/favorites?ids_only=true").then(({ ids, items }) => {
    if (stamp !== version) return;
    const next = ids ?? items.filter(t => t.user?.favorite).map(t => t.id);
    loaded = true;
    if (next.length === favoriteIds.size && next.every(id => favoriteIds.has(id))) return;
    favoriteIds.clear();
    next.forEach(id => favoriteIds.add(id));
    notify();
  }).finally(() => { loading = null; });
  return loading;
}

export function favoriteButton(id, tile = false) {
  return `<button type="button" data-no-preview class="${tile ? "lib-tile-fav" : "lib-icon-act"}" data-fav-id="${id}">
    <svg viewBox="0 0 24 24" width="17" height="17" fill="none" stroke="currentColor" stroke-width="1.75" aria-hidden="true"><path d="M12 21s-7-4.5-9.2-9C1.3 8.5 3.4 5 7 5c2.1 0 3.7 1.1 5 2.7C13.3 6.1 14.9 5 17 5c3.6 0 5.7 3.5 4.2 7-2.2 4.5-9.2 9-9.2 9Z"/></svg>
  </button>`;
}

export function bindRowFavorites(root) {
  root.querySelectorAll("[data-fav-id]").forEach(el => bindFavorite(el, Number(el.dataset.favId)));
}

export function bindFavorite(button, id) {
  if (!button) return;
  button.dataset.favId = id;
  paint(button);
  button.onclick = event => {
    event.stopPropagation();
    toggleFavorite(id);
  };
}

export async function toggleFavorite(id) {
  if (pending.has(id)) return;
  pending.add(id);
  const buttons = () => document.querySelectorAll(`[data-fav-id="${id}"]`);
  buttons().forEach(paint);
  let saved;
  try {
    if (!loaded) await refreshFavorites();
    const user = await updateTrack(id, { favorite: !favoriteIds.has(id) });
    saved = user.favorite;
  } catch (err) {
    toast(err.message || trText("favorites.002"));
    return;
  } finally {
    pending.delete(id);
    buttons().forEach(paint);
  }
  version++;
  if (saved) favoriteIds.add(id);
  else favoriteIds.delete(id);
  notify(id);
  if (saved) buttons().forEach(button => reveal(button, "svg", {
    from: [{ scale: 1 }, { scale: 1.25 }, { scale: 1 }], duration: 310, easing: "ease-out",
  }));
  toast(saved ? trText("favorites.003") : trText("favorites.004"));
}
