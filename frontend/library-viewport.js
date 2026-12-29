// The spacer covers the full result set. Only paint the rows near the viewport.
export class LibraryViewport {
  constructor(root, paint) {
    this.root = root;
    this.paint = paint;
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
    this.listPitch = compact ? 45 : 61;
    this.dock = this.root.querySelector(".lib-filter-dock");
    this.body = this.root.querySelector("#lib-table-body");
    this.header = this.root.querySelector(".lib-table-head");
    this.rail = this.root.querySelector("#lib-jump-rail");
    this.buttons = Array.from(this.rail.querySelectorAll("button"));
    this.activeButton = null;
    this.width = 0;
    this.start = -1;
    this.restore = restore;
    this.layout();
    this.observer.observe(this.dock);
    this.observer.observe(this.header);
    this.observer.observe(this.body);
    this.observer.observe(this.scroller);
  }

  layout() {
    if (!this.active) return;
    const width = this.body.clientWidth;
    if (!width) return;
    const dockHeight = getComputedStyle(this.dock).position === "sticky" ? this.dock.offsetHeight : 0;
    if (this.dockHeight !== dockHeight) {
      this.dockHeight = dockHeight;
      this.root.style.setProperty("--lib-dock-height", dockHeight + "px");
    }
    const headHeight = getComputedStyle(this.header).position === "sticky" ? this.header.offsetHeight : 0;
    this.inset = dockHeight + headHeight + (getComputedStyle(this.rail).flexDirection === "row" ? this.rail.offsetHeight : 0);
    if (this.width === width && this.lastSize === this.size) {
      this.update();
      return;
    }
    const prevIndex = this.width && (this.target || this.offset > 0) ? (this.target?.index ?? this.first) : 0;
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
    this.start = -1;
    if (this.restore != null) {
      this.scroller.scrollTop = this.restore;
      this.restore = null;
    } else if (prevIndex || this.target) {
      this.jump(prevIndex);
    }
    this.update();
  }

  jump(index) {
    if (!this.active || !this.count) return;
    const y = this.body.getBoundingClientRect().top - this.scroller.getBoundingClientRect().top;
    this.scroller.scrollTop += y + Math.floor(index / this.columns) * this.pitch - this.inset - 4;
    this.target = { index, scroll: this.scroller.scrollTop };
    this.update();
  }

  update() {
    if (!this.active || !this.width) return;
    const top = this.scroller.getBoundingClientRect().top - this.body.getBoundingClientRect().top;
    this.offset = top + this.inset;
    const firstRow = Math.max(0, Math.floor((this.offset + 6) / this.pitch));
    this.first = firstRow * this.columns;
    const rows = Math.ceil(this.scroller.clientHeight / this.pitch) + 1;
    const chunk = this.size ? 3 : 12;
    const start = Math.max(0, Math.floor(firstRow / chunk) * chunk - chunk);
    const end = Math.min(this.count, (start + rows + chunk * 3) * this.columns);
    if (this.start !== start || this.end !== end) {
      this.start = start;
      this.end = end;
      const windowEl = this.body.firstElementChild;
      windowEl.style.top = start * this.pitch + "px";
      this.paint(windowEl, start * this.columns, end);
    }
    if (this.target && Math.abs(this.scroller.scrollTop - this.target.scroll) > 3) {
      this.target = null;
      this.body.querySelector(".jump-target")?.classList.remove("jump-target");
    }
    if (this.target) {
      const chosen = this.body.firstElementChild.children[this.target.index - this.start * this.columns];
      this.body.querySelector(".jump-target")?.classList.remove("jump-target");
      chosen?.classList.add("jump-target");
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
