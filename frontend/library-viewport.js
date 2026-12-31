// The spacer covers the full result set. Only paint the rows near the viewport.
export class LibraryViewport {
  constructor(root, build, discard) {
    this.root = root;
    this.build = build;
    this.discard = discard;
    this.scroller = root.closest(".app-main");
    this.observer = new ResizeObserver(() => this.layout());
    this.scroller.addEventListener("scroll", () => {
      if (!this.active || this.frame) return;
      this.frame = requestAnimationFrame(() => {
        this.frame = 0;
        this.update();
      });
    }, { passive: true });
  }

  get active() {
    return this.body?.isConnected && this.root.classList.contains("active");
  }

  mount(count, size, restore, compact = false) {
    this.observer.disconnect();
    this.count = count;
    this.target = null;
    this.size = size;
    this.listPitch = compact ? 44 : 60;
    this.dock = this.root.querySelector(".lib-filter-dock");
    this.panel = this.dock.querySelector("#lib-rule-panel");
    this.body = this.root.querySelector("#lib-table-body");
    this.body.firstElementChild.replaceChildren();
    this.header = this.root.querySelector(".lib-table-head");
    this.rail = this.root.querySelector("#lib-jump-rail");
    this.buttons = Array.from(this.rail.querySelectorAll("button"));
    this.activeButton = null;
    this.width = 0;
    this.from = this.end = 0;
    this.restore = restore;
    this.layout();
    this.observer.observe(this.dock);
    this.observer.observe(this.header);
    this.observer.observe(this.body);
    this.observer.observe(this.scroller);
  }

  // Remember a song, not a pixel distance tied to the previous column count.
  // Keep the inspected sleeve under the pointer when docking the inspector.
  position() {
    if (!this.width || !this.count || (this.offset < 0 && !this.target)) return this.scroller.scrollTop;
    let index = this.target?.index ?? this.first;
    const item = this.body.querySelector("[data-track-id]:focus-within, .is-inspected");
    const y = i => Math.floor(i / this.columns) * this.pitch - this.offset;
    if (item && !this.target) {
      const i = this.from + Array.prototype.indexOf.call(item.parentElement.children, item);
      if (y(i) >= -6 && y(i) < this.scroller.clientHeight - this.inset) index = i;
    }
    return { index, delta: y(index), highlight: !!this.target };
  }

  layout() {
    if (!this.active) return;
    const width = this.body.clientWidth;
    if (!width) return;
    const dock = getComputedStyle(this.dock).position === "sticky" ? this.dock.offsetHeight : 0;
    const head = getComputedStyle(this.header).position === "sticky" ? this.header.offsetHeight : 0;
    const inset = dock + head + (getComputedStyle(this.rail).flexDirection === "row" ? this.rail.offsetHeight : 0);
    if (this.width === width && this.lastSize === this.size && this.inset === inset) {
      this.update();
      return;
    }
    const position = this.width ? this.position() : this.restore;
    if (this.dockHeight !== dock) {
      this.dockHeight = dock;
      this.root.style.setProperty("--lib-dock-height", dock + "px");
    }
    this.inset = inset;
    this.width = width;
    this.lastSize = this.size;
    const gap = 18;
    this.columns = this.size ? Math.max(1, Math.floor((width + gap) / (this.size + gap))) : 1;
    const artSize = (width + gap) / this.columns - gap;
    this.pitch = this.size ? Math.ceil(artSize) + 98 : this.listPitch;
    this.body.style.setProperty("--cols", this.columns);
    this.body.style.setProperty("--row-pitch", this.pitch + "px");
    this.body.style.setProperty("--wall-gap", gap + "px");
    this.body.style.height = this.count ? Math.ceil(this.count / this.columns) * this.pitch + "px" : "";
    if (position != null && typeof position === "object" && this.count) {
      this._align(Math.min(position.index, this.count - 1), position.delta, position.highlight);
    } else if (typeof position === "number") {
      this.scroller.scrollTop = position;
    }
    this.update();
  }

  _align(index, delta, highlight) {
    const y = this.body.getBoundingClientRect().top - this.scroller.getBoundingClientRect().top;
    this.scroller.scrollTop += y + Math.floor(index / this.columns) * this.pitch - this.inset - delta;
    this.target = highlight ? { index, scroll: this.scroller.scrollTop } : null;
  }

  jump(index) {
    if (!this.active || !this.count) return;
    this._align(index, 4, true);
    this.update();
  }

  fitPanel() {
    if (!this.panel || this.panel.hidden || !this.active) return;
    const space = this.scroller.getBoundingClientRect().bottom - this.dock.getBoundingClientRect().bottom;
    const room = Math.max(154, Math.floor(space - 18)) + "px";
    if (this.panel.style.getPropertyValue("--lib-panel-room") !== room) {
      this.panel.style.setProperty("--lib-panel-room", room);
    }
  }

  // Reuse overlapping rows. Replacing the whole window loses keyboard focus,
  // restarts cover decoding and interrupts a hover preview on every page turn.
  _paint(from, end) {
    const el = this.body.firstElementChild;
    el.style.top = Math.floor(from / this.columns) * this.pitch + "px";
    if (end <= this.from || from >= this.end) {
      this.discard(el);
      el.replaceChildren(this.build(from, end));
    } else {
      while (this.from < from) {
        this.discard(el.firstElementChild);
        el.firstElementChild.remove();
        this.from++;
      }
      while (this.end > end) {
        this.discard(el.lastElementChild);
        el.lastElementChild.remove();
        this.end--;
      }
      if (from < this.from) el.prepend(this.build(from, this.from));
      if (end > this.end) el.append(this.build(this.end, end));
    }
    this.from = from;
    this.end = end;
  }

  update() {
    if (!this.active || !this.width) return;
    this.fitPanel();
    const top = this.scroller.getBoundingClientRect().top - this.body.getBoundingClientRect().top;
    this.offset = top + this.inset;
    const firstRow = Math.max(0, Math.floor((this.offset + 6) / this.pitch));
    this.first = firstRow * this.columns;
    const rows = Math.ceil(this.scroller.clientHeight / this.pitch) + 1;
    const chunk = this.size ? 3 : Math.max(6, Math.ceil(rows / 2));
    const start = Math.max(0, Math.floor(firstRow / chunk) * chunk - chunk);
    const end = Math.min(this.count, (start + rows + chunk * 3) * this.columns);
    const from = start * this.columns;
    if (this.from !== from || this.end !== end || !this.body.firstElementChild.childElementCount) {
      this._paint(from, end);
    } else if (this.body.firstElementChild.style.top !== start * this.pitch + "px") {
      this.body.firstElementChild.style.top = start * this.pitch + "px";
    }
    if (this.target && Math.abs(this.scroller.scrollTop - this.target.scroll) > 3) {
      this.target = null;
      this.body.querySelector(".jump-target")?.classList.remove("jump-target");
    }
    if (this.target) {
      const chosen = this.body.firstElementChild.children[this.target.index - this.from];
      if (chosen && !chosen.classList.contains("jump-target")) {
        this.body.querySelector(".jump-target")?.classList.remove("jump-target");
        chosen.classList.add("jump-target");
      }
    }
    const current = this.target?.index ?? this.first;
    const button = this.buttons.findLast(btn => Number(btn.dataset.jumpIndex) <= current);
    if (button !== this.activeButton) {
      this.activeButton?.removeAttribute("aria-current");
      button?.setAttribute("aria-current", "location");
      this.activeButton = button;
      if (button && this.rail.scrollHeight > this.rail.clientHeight) {
        const y = button.offsetTop - this.rail.scrollTop;
        if (y < 0 || y + button.offsetHeight > this.rail.clientHeight) this.rail.scrollTop += y - this.rail.clientHeight / 2;
      }
    }
  }
}
