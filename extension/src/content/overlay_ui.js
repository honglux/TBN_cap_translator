// Everything the viewer sees inside the player: the Chinese subtitle line, a small notice, the
// floating control bar (needed in the standalone app window, where there is no toolbar button), and
// the collapsible HUD. No translation logic lives here.
import { DISPLAY_MODE_LABELS, DISPLAY_MODES } from "../shared/constants.js";

const LAYER_ID = "tbnsub-layer";

export class OverlayUi {
  /**
   * @param handlers { onToggleTranslation, onCycleDisplayMode, onNewProgram, onCompact, onSettings,
   *                   onToggleHud, onExportLogs }
   */
  constructor(handlers = {}) {
    this.handlers = handlers;
    this.host = null;
    this.layer = null;
    this.sub = null;
    this.enLine = null;
    this.notice = null;
    this.noticeTimer = null;
    this.state = null;
    this.hudVisible = false;
    this.hudLines = [];
    this.current = null;
    this.barTimer = null;
    this.layoutMode = "rollup";
    this.rollupRows = 2;
    this.rows = []; // the roll-up stack: { key, cueId, zhText } oldest first
    this.hideNative = false; // native captions stay visible until the first Chinese line arrives
  }

  /** Mount inside the player element (and move along into the fullscreen element). */
  mount(host) {
    if (!host) return;
    this.host = host;
    if (!this.layer) this.build();
    if (this.hud) this.hud.hidden = !this.hudVisible; // the setting may predate the mount
    if (this.layer.parentElement !== this.mountPoint()) this.mountPoint().appendChild(this.layer);
    this.applyNativeCaptionHiding();
  }

  /** The player while windowed, the fullscreen element while fullscreen. */
  mountPoint() {
    const full = document.fullscreenElement;
    if (full && (full === this.host || full.contains(this.host) || this.host.contains(full))) return full;
    return this.host;
  }

  /** Follow a fullscreen change (called from the content script on fullscreenchange). */
  refollow() {
    if (this.layer && this.host && this.layer.parentElement !== this.mountPoint()) {
      this.mountPoint().appendChild(this.layer);
    }
  }

  unmount() {
    if (this.layer && this.layer.parentElement) this.layer.parentElement.removeChild(this.layer);
    this.layer = null;
    this.sub = null;
  }

  build() {
    const layer = document.createElement("div");
    layer.id = LAYER_ID;
    layer.setAttribute("aria-live", "polite");

    const sub = document.createElement("div");
    sub.className = "tbnsub-sub";
    sub.hidden = true;
    const zh = document.createElement("span");
    zh.className = "tbnsub-zh";
    const en = document.createElement("span");
    en.className = "tbnsub-en";
    const rows = document.createElement("div");
    rows.className = "tbnsub-rows";
    rows.hidden = true;
    sub.append(zh, en, rows);

    const notice = document.createElement("div");
    notice.className = "tbnsub-notice";

    const bar = document.createElement("div");
    bar.className = "tbnsub-bar";
    const button = (label, action, title) => {
      const element = document.createElement("button");
      element.type = "button";
      element.textContent = label;
      element.title = title || label;
      element.dataset.action = action;
      element.addEventListener("click", (event) => {
        event.stopPropagation();
        this.trigger(action);
      });
      return element;
    };
    this.toggleButton = button("翻译 开", "toggle-translation", "开关翻译（Alt+Shift+T）");
    this.modeButton = button("纯中文", "cycle-display-mode", "切换显示模式（Alt+Shift+M）");
    this.stateLabel = document.createElement("span");
    this.stateLabel.className = "tbnsub-state";
    this.hudButton = button("HUD", "toggle-hud", "调试面板（Alt+Shift+H）");
    bar.append(
      this.toggleButton, this.modeButton, this.stateLabel, this.hudButton,
      button("压缩", "compact-context", "压缩会话上下文（Alt+Shift+C）"),
      button("设置", "settings", "打开设置页"),
    );
    // Clicks on the bar belong to the bar, not to the player underneath.
    for (const kind of ["mousedown", "mouseup", "click", "dblclick"]) {
      bar.addEventListener(kind, (event) => event.stopPropagation());
    }

    const hud = document.createElement("div");
    hud.className = "tbnsub-hud";
    hud.hidden = true;
    const head = document.createElement("div");
    head.className = "tbnsub-hud-head";
    const title = document.createElement("span");
    title.textContent = "TBN 字幕 HUD";
    const tools = document.createElement("span");
    const exportButton = document.createElement("button");
    exportButton.type = "button";
    exportButton.textContent = "导出日志";
    exportButton.addEventListener("click", (event) => {
      event.stopPropagation();
      this.trigger("export-logs");
    });
    tools.append(exportButton);
    head.append(title, tools);
    const body = document.createElement("div");
    body.className = "tbnsub-hud-body";
    hud.append(head, body);
    this.hudBody = body;

    layer.append(sub, notice, bar, hud);
    this.layer = layer;
    this.sub = sub;
    this.zhLine = zh;
    this.enLine = en;
    this.rowsBox = rows;
    this.noticeEl = notice;
    this.bar = bar;
    this.hud = hud;
  }

  trigger(action) {
    const handler = this.handlers[action];
    if (handler) handler();
  }

  /**
   * Show a Chinese subtitle (or the original English in the en-only mode).
   * In `rollup` + `zh-only` the line joins a bottom-anchored stack; every other case shows one pair.
   */
  showLine({ cueId = null, zhText, enText, mode }) {
    if (!this.sub) return;
    const displayMode = mode || "zh-only";
    if (displayMode === "en-only") {
      this.clearLine();
      return;
    }
    if (!zhText) {
      this.clearLine();
      return;
    }
    if (this.layoutMode === "rollup" && displayMode === "zh-only") {
      this.sub.classList.add("tbnsub-rollup");
      this.sub.hidden = false;
      this.zhLine.hidden = true;
      this.enLine.hidden = true;
      this.rowsBox.hidden = false;
      // The 200 ms repaint feeds the same line over and over: only a new line enters the stack.
      const last = this.rows[this.rows.length - 1];
      const same = Boolean(last) && (cueId !== null && cueId !== undefined
        ? last.cueId === cueId
        : last.zhText === zhText);
      if (!same) {
        this.rows = pushRollupRows(this.rows, { cueId, zhText }, this.rollupRows);
        this.renderRows();
      }
      this.current = { main: zhText, second: "", cueId };
      return;
    }
    // Pop-on (or bilingual, which already occupies two visual rows): a single pair, no stack.
    this.sub.classList.remove("tbnsub-rollup");
    this.rows = [];
    this.rowsBox.hidden = true;
    this.rowsBox.textContent = "";
    this.zhLine.hidden = false;
    let main = zhText;
    let second = "";
    if (displayMode === "bilingual") second = enText || "";
    if (this.current && this.current.main === main && this.current.second === second) return;
    this.zhLine.textContent = main;
    this.enLine.textContent = second;
    this.enLine.hidden = !second;
    this.sub.hidden = false;
    this.current = { main, second, cueId };
  }

  /** Draw the roll-up stack: older rows dimmed, the newest row in full brightness. */
  renderRows() {
    if (!this.rowsBox) return;
    const limit = this.rollupRows;
    const visible = this.rows.slice(-limit);
    this.rowsBox.textContent = "";
    visible.forEach((row, index) => {
      const element = document.createElement("div");
      const isCurrent = index === visible.length - 1;
      element.className = "tbnsub-row " + (isCurrent ? "tbnsub-row-curr" : "tbnsub-row-prev");
      element.textContent = row.zhText;
      this.rowsBox.appendChild(element);
    });
  }

  clearLine() {
    if (!this.sub) return;
    this.sub.hidden = true;
    this.sub.classList.remove("tbnsub-rollup");
    this.current = null;
    this.rows = [];
    if (this.rowsBox) {
      this.rowsBox.textContent = "";
      this.rowsBox.hidden = true;
    }
    if (this.zhLine) this.zhLine.hidden = false;
  }

  /** A short Chinese message above the subtitles (skipped backlog, service state). */
  notify(messageZh, seconds = 3) {
    if (!this.noticeEl || !messageZh) return;
    this.noticeEl.textContent = messageZh;
    this.noticeEl.classList.add("tbnsub-visible");
    clearTimeout(this.noticeTimer);
    this.noticeTimer = setTimeout(() => this.noticeEl.classList.remove("tbnsub-visible"), Math.max(1, seconds) * 1000);
  }

  /** Reflect the configuration on the bar. */
  setState(state) {
    this.state = state;
    if (!this.bar) return;
    if (this.toggleButton) {
      this.toggleButton.textContent = state.enabled ? "翻译 开" : "翻译 关";
      this.toggleButton.classList.toggle("tbnsub-on", Boolean(state.enabled));
    }
    if (this.modeButton) this.modeButton.textContent = DISPLAY_MODE_LABELS[state.displayMode] || DISPLAY_MODE_LABELS["zh-only"];
    if (this.stateLabel) {
      const text = state.statusText || "";
      this.stateLabel.textContent = text;
      this.stateLabel.classList.toggle("tbnsub-bad", Boolean(state.statusBad));
    }
    // Never blind-hide the native captions: a caption-less channel (or a cold start) must keep them.
    this.hideNative = Boolean(state.enabled) && state.displayMode !== "en-only" && Boolean(state.hasChineseOutput);
    this.applyNativeCaptionHiding();
    this.applyStyle(state.style || {});
  }

  /**
   * The player's own captions are covered only while the extension draws its own line. Turning
   * translation off, or switching to 原英文, gives the native captions straight back.
   */
  applyNativeCaptionHiding() {
    const hide = this.hideNative === true; // only after the first Chinese line was actually rendered
    if (this.host && this.host.classList) this.host.classList.toggle("tbnsub-hide-native", hide);
    if (!hide) this.clearLine();
  }

  /** Subtitle typography from ExtensionConfig (data-model.md §6). */
  applyStyle(style) {
    if (!this.layer) return;
    const layoutMode = style.layoutMode === "popon" ? "popon" : "rollup";
    const rollupRows = Math.min(3, Math.max(2, Number(style.rollupRows) || 2));
    if (layoutMode !== this.layoutMode || rollupRows !== this.rollupRows) {
      const modeChanged = layoutMode !== this.layoutMode;
      this.layoutMode = layoutMode;
      this.rollupRows = rollupRows;
      // A shrunk stack (2 rows, or a switch to pop-on) is redrawn at once, oldest rows dropped.
      this.rows = this.rows.slice(-rollupRows);
      if (modeChanged) this.current = null; // force showLine() to repaint into the newly active DOM branch
      if (layoutMode === "popon") {
        this.sub.classList.remove("tbnsub-rollup");
        this.rows = [];
        this.rowsBox.hidden = true;
        this.rowsBox.textContent = "";
      } else if (this.rows.length && this.sub && !this.sub.hidden) {
        this.renderRows();
      }
    }
    this.layer.classList.toggle("tbnsub-size-fixed", style.sizeMode === "fixed");
    if (style.fontScale !== undefined) this.layer.style.setProperty("--tbnsub-scale", String(style.fontScale));
    if (style.fontSizePx) this.layer.style.setProperty("--tbnsub-font", style.fontSizePx + "px");
    if (style.backdropOpacity !== undefined) this.layer.style.setProperty("--tbnsub-backdrop", String(style.backdropOpacity));
    if (style.lineHeight) this.layer.style.setProperty("--tbnsub-line", String(style.lineHeight));
    if (style.bottomMarginPct !== undefined) this.layer.style.setProperty("--tbnsub-bottom", style.bottomMarginPct + "%");
  }

  /** Next display mode in the cycle zh-only → bilingual → en-only → zh-only. */
  static nextDisplayMode(mode) {
    const index = DISPLAY_MODES.indexOf(mode);
    return DISPLAY_MODES[(index + 1) % DISPLAY_MODES.length];
  }

  setHudVisible(visible) {
    this.hudVisible = Boolean(visible);
    if (this.hud) this.hud.hidden = !this.hudVisible;
  }

  /** Refresh the HUD text; `lines` is [{ text, tone }] with tone "", "warn" or "error". */
  setHud(lines) {
    this.hudLines = lines;
    if (!this.hudBody || !this.hudVisible) return;
    this.hudBody.textContent = "";
    for (const line of lines) {
      const row = document.createElement("div");
      row.textContent = line.text;
      if (line.tone) row.className = "tbnsub-" + line.tone;
      this.hudBody.appendChild(row);
    }
  }

  /** Show the control bar for a moment (pointer near the player corner, or a shortcut was used). */
  revealBar(ms = 4000) {
    if (!this.layer) return;
    this.layer.classList.add("tbnsub-bar-open");
    clearTimeout(this.barTimer);
    this.barTimer = setTimeout(() => this.layer && this.layer.classList.remove("tbnsub-bar-open"), ms);
  }

  destroy() {
    clearTimeout(this.noticeTimer);
    clearTimeout(this.barTimer);
    this.unmount();
  }
}

/**
 * Push one entry onto the roll-up stack, returning a new array (the caller's array is untouched):
 * the same cue id — or the same text when there is no id — replaces the newest row instead of
 * stacking twice, and rows beyond `maxRows` are evicted oldest first.
 */
export function pushRollupRows(rows, entry, maxRows = 2) {
  const limit = Math.min(3, Math.max(1, Math.trunc(Number(maxRows) || 2)));
  const list = Array.isArray(rows) ? rows.slice() : [];
  const zhText = String((entry && entry.zhText) || "");
  if (!zhText) return list;
  const hasId = entry && entry.cueId !== undefined && entry.cueId !== null;
  const key = hasId ? "id:" + entry.cueId : "zh:" + zhText;
  const next = { key, cueId: hasId ? entry.cueId : null, zhText };
  const last = list[list.length - 1];
  if (last && last.key === key) list[list.length - 1] = next;
  else list.push(next);
  while (list.length > limit) list.shift();
  return list;
}
