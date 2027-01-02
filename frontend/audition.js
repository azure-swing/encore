import { trText } from "./i18n.js";
import { player } from "./player.js";

// Use the temporary preview channel. A/B switches must never replace the current queue.
class Audition {
  constructor(transport) {
    this.player = transport;
    this.track = null;
    this.start = null;
    transport.previewAudio.addEventListener("playing", () => {
      if (this.track && this.start === null && !transport._pendingPreviewTrack && transport.isAmbientPlaying(this.track.id)) {
        this.start = transport.previewAudio.currentTime;
      }
    });
    transport.previewAudio.addEventListener("timeupdate", () => {
      if (this.track && this.start !== null && transport.previewAudio.currentTime >= this.start + 12) this.stop();
    });
    transport.onAmbientChange(active => {
      if (this.track && (active == null || Number(active.id) !== Number(this.track.id))) {
        this.track = null;
        this.start = null;
        this.sync();
      }
    });
  }

  toggle(track) {
    if (!track) return;
    const same = this.track?.id === track.id;
    this.stop(same);
    if (same) return;
    this.track = track;
    this.start = null;
    this.player.startAmbientPreview(track, { volumeRatio: .72, fadeInMs: 150 });
    this.sync();
  }

  stop(fade = true) {
    if (!this.track) return;
    const track = this.track;
    const own = this.player.isAmbientPlaying(track.id);
    this.track = null;
    this.start = null;
    if (own) this.player.stopAmbientPreview({ fade });
    this.sync();
  }

  sync() {
    for (const el of document.querySelectorAll("[data-audition]")) {
      const active = this.track?.id === Number(el.dataset.audition);
      el.setAttribute("aria-pressed", active);
      const label = el.querySelector("[data-audition-label]");
      if (label) label.textContent = active ? trText("audition.001")
        : label.hasAttribute("data-duration-label") ? trText("find.preview") : trText("audition.002");
    }
  }
}

export const audition = new Audition(player);
