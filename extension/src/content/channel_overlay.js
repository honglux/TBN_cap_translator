// Elder-friendly 2–4 character Chinese labels overlaid on the TBN+ Live Channels poster cards
// (Homepage shelf, View All grid /p/wUwJ86KF, and channel-switcher cards outside the player).
//
// The cards are <a class="_cardLink_…" href="/m/<mediaId>/<slug>?…"> wrapping a
// <div class="_poster_… _aspect169_…">. The label is appended inside that poster container as
// absolutely-positioned, pointer-events:none text, so clicks, hover scaling and the top-right
// "● LIVE" pill are untouched. It never hides or reshapes the card and never puts `container-type`
// on TBN+'s aspect-ratio box (that would collapse its padding-bottom height).
import { lookupChannelLabel } from "../shared/channel_labels.js";

export const CARD_LABEL_CLASS = "tbnsub-card-label";
export const CARD_LABEL_TEXT_CLASS = "tbnsub-card-label-text";
export const CARD_HOST_CLASS = "tbnsub-card-host";
/** Regions whose /m/ links are navigation, players or hero banners — never channel cards. */
export const EXCLUDED_CARD_SELECTOR = [
  ".jwplayer", "header", "nav", "footer",
  '[class*="_featured_"]', '[class*="_hero_"]', '[class*="_banner_"]',
].join(", ");

const MIN_CARD_WIDTH = 100;
const MIN_CARD_HEIGHT = 60;
/** Anything wider than this share of the viewport is a hero/banner, not a grid card. */
const HERO_WIDTH_RATIO = 0.58;
const DEBOUNCE_MS = 100;

/** First direct child of `host` that is our own label element. */
function directLabel(host) {
  const children = host && host.children ? host.children : [];
  for (const child of children) {
    if (child && child.classList && child.classList.contains(CARD_LABEL_CLASS)) return child;
  }
  return null;
}

/**
 * Pure card test: is this anchor a real Live Channels poster card, and if so what does it get?
 * Returns { match, host } (host = the poster box, falling back to the anchor) or null.
 */
export function pickCardLabelTarget(anchor, { viewportWidth = 0, lookup = lookupChannelLabel } = {}) {
  if (!anchor) return null;
  const href = anchor.getAttribute ? anchor.getAttribute("href") : anchor.href;
  const match = lookup(href);
  if (!match) return null;

  const excluded = (anchor.closest && anchor.closest(EXCLUDED_CARD_SELECTOR))
    || (anchor.matches && anchor.matches(EXCLUDED_CARD_SELECTOR));
  if (excluded) return null;

  const poster = anchor.querySelector ? anchor.querySelector('[class*="_poster_"]') : null;
  const image = poster || (anchor.querySelector ? anchor.querySelector("img") : null);
  if (!image) return null; // a text-only /m/ link (breadcrumb, button) is not a card
  if (anchor.querySelector && anchor.querySelector('[class*="_featured_"]')) return null; // featured hero card

  const rect = anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : null;
  if (rect && rect.width > 0) {
    if (rect.width < MIN_CARD_WIDTH || rect.height < MIN_CARD_HEIGHT) return null;
    if (viewportWidth > 0 && rect.width > viewportWidth * HERO_WIDTH_RATIO) return null;
  }
  return { match, host: poster || anchor };
}

export class ChannelLabelOverlay {
  constructor({
    doc = typeof document !== "undefined" ? document : null,
    win = typeof window !== "undefined" ? window : null,
    lookup = lookupChannelLabel,
    debounceMs = DEBOUNCE_MS,
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (id) => clearTimeout(id),
    ObserverCtor = null,
  } = {}) {
    this.doc = doc;
    this.win = win;
    this.lookup = lookup;
    this.debounceMs = debounceMs;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.ObserverCtor = ObserverCtor;
    this.enabled = false;
    this.observer = null;
    this.timer = null;
    this.scanning = false;
    this.labels = new Map(); // anchor -> { host, label }
    this.hosts = new Set(); // hosts we added .tbnsub-card-host to
  }

  /** Turn the labels on (scan + observe) or off (remove everything, disconnect). */
  setEnabled(enabled) {
    const want = enabled !== false;
    if (want === this.enabled) return;
    this.enabled = want;
    if (want) {
      this.observe();
      this.scan();
    } else {
      this.teardown();
    }
  }

  /** Full cleanup: stop observing, cancel any pending scan, remove every label and host class. */
  stop() {
    this.enabled = false;
    this.teardown();
  }

  teardown() {
    if (this.observer) {
      try {
        this.observer.disconnect();
      } catch {
        // already disconnected
      }
      this.observer = null;
    }
    this.cancelTimer();
    this.clearAll();
  }

  observe() {
    if (this.observer || !this.doc) return;
    const Observer = this.ObserverCtor
      || (typeof MutationObserver !== "undefined" ? MutationObserver : null);
    if (!Observer) return;
    this.observer = new Observer((records) => this.onMutations(records));
    const target = this.doc.documentElement || this.doc.body || this.doc;
    if (target && this.observer.observe) this.observer.observe(target, { childList: true, subtree: true });
  }

  onMutations(records) {
    if (!this.enabled) return;
    let relevant = false;
    for (const record of records || []) {
      if (!this.isSelfMutation(record)) {
        relevant = true;
        break;
      }
    }
    if (relevant) this.scheduleScan();
  }

  /** Our own label insertions/removals are not a reason to scan again (they would loop). */
  isSelfMutation(record) {
    if (!record) return true;
    const isOwn = (node) => Boolean(node && (
      (node.classList && (node.classList.contains(CARD_LABEL_CLASS) || node.classList.contains(CARD_LABEL_TEXT_CLASS)))
      || (node.closest && node.closest("." + CARD_LABEL_CLASS))
    ));
    if (record.target && isOwn(record.target)) return true;
    const nodes = [...(record.addedNodes || []), ...(record.removedNodes || [])];
    if (!nodes.length) return false;
    return nodes.every(isOwn);
  }

  scheduleScan() {
    if (!this.enabled || this.timer !== null) return;
    this.timer = this.setTimer(() => {
      this.timer = null;
      if (this.enabled) this.scan();
    }, this.debounceMs);
  }

  cancelTimer() {
    if (this.timer !== null) {
      this.clearTimer(this.timer);
      this.timer = null;
    }
  }

  /** One pass over every /m/ link in the document. */
  scan() {
    if (!this.enabled || !this.doc || this.scanning) return;
    this.scanning = true;
    try {
      const viewportWidth = this.win && Number.isFinite(Number(this.win.innerWidth)) ? Number(this.win.innerWidth) : 0;
      const anchors = this.doc.querySelectorAll ? Array.from(this.doc.querySelectorAll('a[href*="/m/"]')) : [];
      const active = new Set();
      for (const anchor of anchors) {
        const hit = pickCardLabelTarget(anchor, { viewportWidth, lookup: this.lookup });
        if (!hit) continue;
        active.add(anchor);
        this.apply(anchor, hit);
      }
      this.cleanupStale(active);
    } finally {
      this.scanning = false;
    }
  }

  apply(anchor, { match, host }) {
    if (!host) return;
    this.maybeMarkHost(host);
    let label = directLabel(host);
    let textEl = label && label.querySelector ? label.querySelector("." + CARD_LABEL_TEXT_CLASS) : null;
    if (label && textEl && label.getAttribute("data-tbnsub-mediaid") === match.mediaId
      && textEl.textContent === match.labelZh) {
      this.labels.set(anchor, { host, label });
      return; // already exactly right: do not touch the DOM
    }
    if (!label) {
      label = this.doc.createElement("div");
      label.className = CARD_LABEL_CLASS;
      label.setAttribute("aria-hidden", "true");
      textEl = this.doc.createElement("span");
      textEl.className = CARD_LABEL_TEXT_CLASS;
      label.appendChild(textEl);
      host.appendChild(label);
    } else if (!textEl) {
      textEl = this.doc.createElement("span");
      textEl.className = CARD_LABEL_TEXT_CLASS;
      label.textContent = "";
      label.appendChild(textEl);
    }
    if (label.getAttribute("data-tbnsub-mediaid") !== match.mediaId) {
      label.setAttribute("data-tbnsub-mediaid", match.mediaId);
    }
    if (textEl.textContent !== match.labelZh) textEl.textContent = match.labelZh;
    this.labels.set(anchor, { host, label });
  }

  /** Add .tbnsub-card-host only when the container has no positioning of its own. */
  maybeMarkHost(host) {
    if (!host || !host.classList) return;
    if (host.classList.contains(CARD_HOST_CLASS)) {
      this.hosts.add(host);
      return;
    }
    const style = this.win && typeof this.win.getComputedStyle === "function"
      ? this.win.getComputedStyle(host) : null;
    if (style && style.position === "static") {
      host.classList.add(CARD_HOST_CLASS);
      this.hosts.add(host);
    }
  }

  cleanupStale(activeAnchors) {
    for (const [anchor, entry] of [...this.labels.entries()]) {
      if (activeAnchors.has(anchor)) continue;
      this.removeLabel(anchor, entry);
    }
    // Any label that is not one of ours any more (e.g. left behind by a moved node) goes too.
    const docLabels = this.doc.querySelectorAll ? Array.from(this.doc.querySelectorAll("." + CARD_LABEL_CLASS)) : [];
    for (const label of docLabels) {
      let known = false;
      for (const entry of this.labels.values()) {
        if (entry.label === label) {
          known = true;
          break;
        }
      }
      if (known) continue;
      const parent = label.parentNode;
      if (parent && parent.removeChild) parent.removeChild(label);
      if (parent) this.releaseHost(parent);
    }
    for (const host of [...this.hosts]) {
      if (!directLabel(host)) this.releaseHost(host);
    }
  }

  removeLabel(anchor, entry) {
    this.labels.delete(anchor);
    const label = entry.label;
    if (label && label.parentNode && label.parentNode.removeChild) label.parentNode.removeChild(label);
    this.releaseHost(entry.host);
  }

  releaseHost(host) {
    if (!host || !host.classList) return;
    if (directLabel(host)) return; // another label still lives here
    if (host.classList.contains(CARD_HOST_CLASS)) {
      host.classList.remove(CARD_HOST_CLASS);
      this.hosts.delete(host);
    }
  }

  clearAll() {
    if (!this.doc) {
      this.labels.clear();
      this.hosts.clear();
      return;
    }
    for (const [anchor, entry] of [...this.labels.entries()]) this.removeLabel(anchor, entry);
    const stray = this.doc.querySelectorAll ? Array.from(this.doc.querySelectorAll("." + CARD_LABEL_CLASS)) : [];
    for (const label of stray) {
      const parent = label.parentNode;
      if (parent && parent.removeChild) parent.removeChild(label);
      if (parent) this.releaseHost(parent);
    }
    for (const host of [...this.hosts]) {
      if (host.classList) host.classList.remove(CARD_HOST_CLASS);
    }
    this.hosts.clear();
    this.labels.clear();
  }
}
