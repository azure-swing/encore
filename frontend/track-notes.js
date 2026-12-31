import { trText, htmlMsg } from "./i18n.js";
import { api, esc, toast } from "./utils.js";

// The inspector and roam can each be rebuilt (or left) before a save returns.
// Keep the user's edits in this tab and serialize writes per song.
const edits = new Map();
const limit = 300; // Same Unicode code point limit as UserStore.update_track_note.
const changes = new EventTarget();
const stars = new Map();
const pendingStars = new Set();

export function onTrackSaved(listener) {
  changes.addEventListener("save", e => listener(e.detail));
}

// Update only the field that was submitted. A heart, a star and a note can
// be saved concurrently and their responses need not arrive in that order.
export async function updateTrack(id, fields) {
  const { user, annotated_count } = await api(`/api/user/track/${id}`, {
    method: "POST", body: JSON.stringify(fields),
  });
  changes.dispatchEvent(new CustomEvent("save", { detail: { id, fields, count: annotated_count } }));
  return user;
}

function paintStar(button, active) {
  button.classList.toggle("active-star", active);
  button.setAttribute("aria-pressed", String(active));
  button.querySelector("svg").setAttribute("fill", active ? "currentColor" : "none");
  button.title = active ? trText("track-notes.001") : trText("track-notes.002");
}

export function bindImportant(button, track) {
  if (!button) return;
  const id = track.id;
  const saved = stars.get(id);
  if (saved && track.user?.updated_at > saved.updated_at) stars.delete(id);
  button.dataset.starId = id;
  paintStar(button, stars.get(id)?.important ?? Boolean(track.user?.important));
  button.onclick = async () => {
    if (pendingStars.has(id)) return;
    pendingStars.add(id);
    try {
      const user = await updateTrack(id, { important: button.getAttribute("aria-pressed") !== "true" });
      stars.set(id, { important: user.important, updated_at: user.updated_at });
      document.querySelectorAll(`[data-star-id="${id}"]`).forEach(el => paintStar(el, user.important));
      toast(user.important ? trText("track-notes.003") : trText("track-notes.004"));
    } catch (err) {
      toast(err.message || trText("track-notes.005"));
    } finally {
      pendingStars.delete(id);
    }
  };
}

export function noteEditor(id, track, placeholder) {
  const edit = edits.get(track.id);
  if (edit?.savedAt && !edit.dirty && track.user?.updated_at > edit.savedAt) edits.delete(track.id);
  const value = edits.get(track.id)?.text ?? track.user?.note ?? "";
  return `<div class="track-note" data-note-track="${track.id}">
    <div class="note-heading">
      <label class="profile-block-title" for="${id}">${htmlMsg("manage.101")}</label>
      <span class="note-status" role="status"></span>
      <button class="inline-link" type="button" hidden>${htmlMsg("manage.037")}</button>
      <span class="note-length tnum"></span>
    </div>
    <textarea class="note-textarea" id="${id}" placeholder="${esc(placeholder)}">${esc(value)}</textarea>
  </div>`;
}

function updateStatus(id) {
  const edit = edits.get(id);
  document.querySelectorAll(`[data-note-track="${id}"]`).forEach(el => {
    const size = Array.from(edit?.text ?? el.querySelector("textarea").value).length;
    const excess = size > limit;
    el.classList.toggle("has-error", Boolean(excess || edit?.failed));
    el.querySelector(".note-length").textContent = `${size} / ${limit}`;
    el.querySelector("button").hidden = !edit?.failed || excess;
    el.querySelector(".note-status").textContent = excess ? trText("track-notes.006")
      : edit?.failed ? trText("track-notes.007") : edit?.busy ? trText("manage.040") : edit?.dirty ? trText("track-notes.008") : edit ? trText("track-notes.009") : "";
  });
}

async function save(id) {
  const edit = edits.get(id);
  if (!edit?.dirty || edit.busy || Array.from(edit.text).length > limit) return;
  const note = edit.text;
  clearTimeout(edit.timer);
  edit.busy = true;
  edit.failed = false;
  updateStatus(id);
  try {
    const user = await updateTrack(id, { note });
    if (edit.text === note) {
      edit.dirty = false;
      edit.savedAt = user.updated_at;
    }
  } catch (err) {
    edit.failed = edit.text === note;
    if (edit.failed) toast(err.message || trText("track-notes.010"));
  } finally {
    edit.busy = false;
    updateStatus(id);
    if (edit.text !== note) save(id);
  }
}

export function bindNote(container, id) {
  const el = container.querySelector(".track-note");
  if (!el) return;
  const input = el.querySelector("textarea");
  const change = () => {
    const edit = edits.get(id) || {};
    clearTimeout(edit.timer);
    Object.assign(edit, { text: input.value, dirty: true, failed: false });
    edits.set(id, edit);
    document.querySelectorAll(`[data-note-track="${id}"] textarea`).forEach(other => {
      if (other !== input) other.value = edit.text;
    });
    edit.timer = setTimeout(() => save(id), 550);
    updateStatus(id);
  };
  input.addEventListener("input", e => { if (!e.isComposing) change(); });
  input.addEventListener("compositionend", change);
  input.addEventListener("blur", () => save(id));
  el.querySelector("button").onclick = () => save(id);
  updateStatus(id);
}
