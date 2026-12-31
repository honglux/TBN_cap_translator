// Elder-friendly 2–4 character Chinese labels overlaid on TBN+ poster cards:
//   * the 19 hand-tuned Live Channels on Home, View All (/p/wUwJ86KF) and channel-switcher cards
//     (unchanged, highest priority, never overwritten by AI);
//   * dynamic Home Top-3 non-featured shelves cards (specs/002-dynamic-card-titles): cached/pinned
//     titles render immediately, untranslated Top-3 cards are batched once per 300 ms settle and
//     handed to the background [TBN-Title] coordinator; already-cached dynamic titles also render
//     passively on other browse pages (e.g. /p/… grids) without triggering AI requests.
//
// Labels are appended inside the poster container as absolutely-positioned, pointer-events:none
// text, so clicks, hover scaling and the top-right "● LIVE" pill are untouched.
import { lookupChannelLabel } from "../shared/channel_labels.js";
import {
  buildCardKey, extractCardTitleEn, isValidCardKey, parseCardRoute, sanitizeTitleZh,
} from "../shared/title_protocol.js";

export const CARD_LABEL_CLASS = "tbnsub-card-label";
export const CARD_LABEL_TEXT_CLASS = "tbnsub-card-label-text";
export const CARD_LABEL_LIVE_CLASS = "tbnsub-card-label-live";
export const CARD_HOST_CLASS = "tbnsub-card-host";
/** Shelf titles that identify the Live Channels row even for newly added live channels. */
const LIVE_SHELF_TITLE = /^live(?:\s+channels?|\s+tv|\s+streams?)?$/i;
export const isLiveShelfTitle = (title) => LIVE_SHELF_TITLE.test(String(title || "").replace(/\s+/g, " ").trim());
/** Regions whose card links are navigation, players or hero banners — never poster cards. */
export const EXCLUDED_CARD_SELECTOR = [
  ".jwplayer", "header", "nav", "footer",
  '[class*="_featured_"]', '[class*="_hero_"]', '[class*="_banner_"]',
].join(", ");

/** The 300 ms settle window that collects all Top-3 rows into one submission (research.md R6). */
export const TITLE_SUBMIT_DEBOUNCE_MS = 300;
/** Home shows at most this many non-featured shelves (FR-001). */
export const HOME_TOP_ROWS = 3;

const SHELF_SELECTOR = 'div[class*="_shelfContainer_"]';
const SHELF_FALLBACK_SELECTOR = 'div[class*="_shelf_"]';
const CARD_LINK_SELECTOR = 'a[href*="/m/"], a[href*="/m"], a[href*="/s/"], a[href*="/p/"], a[href*="/c/"]';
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

const classTextOf = (el) => String((el && el.className)
  || (el && el.getAttribute && el.getAttribute("class")) || "");

const isFeaturedClass = (el) => /_(?:featured|hero|banner)_/.test(classTextOf(el));

function isFeaturedShelf(el) {
  if (!el || isFeaturedClass(el)) return Boolean(el);
  if (el.querySelector) {
    try {
      return Boolean(el.querySelector('[class*="_featured_"]'));
    } catch {
      return false;
    }
  }
  return false;
}

/** Read the English title clues of one card anchor without depending on a live layout. */
function readAnchorFields(anchor, href = "") {
  const safeQuery = (selector) => {
    try {
      return anchor && anchor.querySelector ? anchor.querySelector(selector) : null;
    } catch {
      return null;
    }
  };
  const attr = (node, name) => (node && node.getAttribute ? node.getAttribute(name) || "" : "");
  const button = safeQuery('[role="button"][title]') || safeQuery("[title]");
  const image = safeQuery("img[alt]") || safeQuery("img");
  const aria = safeQuery('[role="button"][aria-label]') || safeQuery("[aria-label]");
  const title = attr(button, "title") || attr(anchor, "title");
  const alt = attr(image, "alt");
  const ariaLabel = attr(aria, "aria-label") || attr(anchor, "aria-label");
  const resolvedHref = href || attr(anchor, "href") || (anchor && anchor.href) || "";
  return { title, alt, ariaLabel, href: resolvedHref };
}

/** Nearest shelf heading under a shelf container (optional semantic hint for the translator). */
function extractShelfTitle(shelf) {
  if (!shelf || !shelf.querySelector) return "";
  let heading = null;
  try {
    heading = shelf.querySelector('h2[class*="_title_"]') || shelf.querySelector('[class*="_title_"]');
  } catch {
    heading = null;
  }
  const text = heading && heading.textContent ? String(heading.textContent).replace(/\s+/g, " ").trim() : "";
  return text.slice(0, 80);
}

/** The first HOME_TOP_ROWS non-featured Home shelves, in DOM order (research.md R1). */
function homeTopShelves(doc) {
  const root = doc && (doc.documentElement || doc.body || doc);
  if (!root || !root.querySelectorAll) return [];
  let shelves = [];
  try {
    shelves = Array.from(root.querySelectorAll(SHELF_SELECTOR)).filter((el) => !isFeaturedShelf(el));
  } catch {
    shelves = [];
  }
  if (!shelves.length) {
    let all = [];
    try {
      all = Array.from(root.querySelectorAll(SHELF_FALLBACK_SELECTOR)).filter((el) => !isFeaturedShelf(el));
    } catch {
      all = [];
    }
    const pool = new Set(all);
    shelves = all.filter((el) => {
      let parent = el.parentNode;
      while (parent) {
        if (pool.has(parent)) return false;
        parent = parent.parentNode;
      }
      return true;
    });
  }
  return shelves.slice(0, HOME_TOP_ROWS);
}

/**
 * Extract every poster card of the Home Page's top 3 non-featured shelves as ProgramCardItem
 * descriptors (data-model.md §1) enriched with the DOM `anchor`/`host` used for labelling.
 * Hero banners, Row 4+, nav/header/footer and the player are never included.
 */
export function extractHomeTopShelfCards(doc, { viewportWidth = 0, lookup = lookupChannelLabel } = {}) {
  const cards = [];
  for (const [shelfIndex, shelf] of homeTopShelves(doc).entries()) {
    const rowIndex = shelfIndex + 1;
    const shelfTitle = extractShelfTitle(shelf);
    let anchors = [];
    try {
      anchors = Array.from(shelf.querySelectorAll("a"));
    } catch {
      anchors = [];
    }
    for (const anchor of anchors) {
      const href = (anchor.getAttribute && anchor.getAttribute("href")) || anchor.href || "";
      if (!href) continue;
      if (anchor.closest && anchor.closest(EXCLUDED_CARD_SELECTOR)) continue;
      if (anchor.matches && anchor.matches(EXCLUDED_CARD_SELECTOR)) continue;
      const poster = anchor.querySelector ? anchor.querySelector('[class*="_poster_"]') : null;
      const image = poster || (anchor.querySelector ? anchor.querySelector("img") : null);
      if (!image) continue; // text link / "View All" header: not a poster card
      if (anchor.querySelector && anchor.querySelector('[class*="_featured_"]')) continue;
      const rect = anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : null;
      if (rect && rect.width > 0) {
        if (rect.width < MIN_CARD_WIDTH || rect.height < MIN_CARD_HEIGHT) continue;
        // Wide non-featured cards (e.g. a 2-item Inline Feature row) stay in scope: the row itself
        // already excludes the featured Hero banner.
        if (viewportWidth > 0 && rect.width > viewportWidth * 0.95) continue;
      }
      const fields = readAnchorFields(anchor, href);
      const titleEn = extractCardTitleEn(fields);
      const cardKey = buildCardKey(fields.href, titleEn);
      if (!titleEn || !cardKey) continue; // no English clue at all: skip, never send an empty request
      const route = parseCardRoute(fields.href);
      const pinned = typeof lookup === "function" ? lookup(fields.href) : null;
      cards.push({
        cardKey,
        mediaId: (route && route.mediaId) || (pinned ? pinned.mediaId : ""),
        slug: (route && route.slug) || (pinned ? pinned.slug : ""),
        titleEn,
        shelfTitle,
        cardKind: pinned ? "live" : (route ? route.cardKind : "unknown"),
        rowIndex,
        anchor,
        host: poster || anchor,
        href: fields.href,
      });
    }
  }
  return cards;
}

function dynamicEntryOf(dynamicTitles, cardKey) {
  if (!dynamicTitles || !cardKey) return null;
  if (dynamicTitles instanceof Map) return dynamicTitles.get(cardKey) || null;
  return dynamicTitles[cardKey] || null;
}

function normalizeDynamicTitleMap(source) {
  const map = new Map();
  if (!source || typeof source !== "object") return map;
  const entries = source.entries && typeof source.entries === "object" ? source.entries : source;
  const pairs = Array.isArray(entries)
    ? entries.map((entry) => [entry && entry.cardKey, entry])
    : Object.entries(entries);
  for (const [rawKey, rawEntry] of pairs) {
    if (!rawEntry || typeof rawEntry !== "object") continue;
    const cardKey = String(rawKey || rawEntry.cardKey || "").trim();
    if (!isValidCardKey(cardKey)) continue;
    const zh = sanitizeTitleZh(rawEntry.zh);
    if (!zh) continue;
    map.set(cardKey, {
      cardKey,
      zh,
      titleEn: typeof rawEntry.titleEn === "string" ? rawEntry.titleEn.slice(0, 160) : "",
      shelfTitle: typeof rawEntry.shelfTitle === "string" ? rawEntry.shelfTitle.slice(0, 80) : "",
      source: rawEntry.source === "pinned" || rawEntry.source === "manual" ? rawEntry.source : "ai",
      updatedAtIso: typeof rawEntry.updatedAtIso === "string" ? rawEntry.updatedAtIso.slice(0, 40) : "",
    });
  }
  return map;
}

/**
 * Pure card test. A Live Channel card resolves to its pinned hand-tuned label (exactly as before).
 * With `dynamicTitles` supplied, any other poster card whose stable cardKey has a cached entry
 * resolves to that 1–4 character Chinese title. Returns { match, host, labelZh, cardKey, mediaId,
 * pinned } or null.
 */
export function pickCardLabelTarget(anchor, {
  viewportWidth = 0, lookup = lookupChannelLabel, dynamicTitles = null, allowWide = false, rowIndex = 0,
} = {}) {
  if (!anchor) return null;
  const href = anchor.getAttribute ? anchor.getAttribute("href") : anchor.href;
  const match = typeof lookup === "function" ? lookup(href) : null;

  const excluded = (anchor.closest && anchor.closest(EXCLUDED_CARD_SELECTOR))
    || (anchor.matches && anchor.matches(EXCLUDED_CARD_SELECTOR));
  if (excluded) return null;

  const poster = anchor.querySelector ? anchor.querySelector('[class*="_poster_"]') : null;
  const image = poster || (anchor.querySelector ? anchor.querySelector("img") : null);
  if (!image) return null; // a text-only link (breadcrumb, button) is not a card
  if (anchor.querySelector && anchor.querySelector('[class*="_featured_"]')) return null; // featured hero card

  const rect = anchor.getBoundingClientRect ? anchor.getBoundingClientRect() : null;
  if (rect && rect.width > 0) {
    if (rect.width < MIN_CARD_WIDTH || rect.height < MIN_CARD_HEIGHT) return null;
    if (!allowWide && viewportWidth > 0 && rect.width > viewportWidth * HERO_WIDTH_RATIO) return null;
  }
  const host = poster || anchor;
  if (match) {
    return {
      match,
      host,
      labelZh: match.labelZh,
      cardKey: `m:${match.mediaId}`,
      mediaId: match.mediaId,
      pinned: true,
    };
  }
  if (!dynamicTitles) return null;
  const fields = readAnchorFields(anchor, href);
  const titleEn = extractCardTitleEn(fields);
  const cardKey = buildCardKey(fields.href, titleEn);
  if (!cardKey) return null;
  const entry = dynamicEntryOf(dynamicTitles, cardKey);
  if (!entry || !entry.zh) return null;
  const route = parseCardRoute(fields.href);
  return {
    match: null,
    host,
    labelZh: entry.zh,
    cardKey,
    mediaId: route && route.mediaId ? route.mediaId : "",
    pinned: false,
    item: {
      cardKey,
      mediaId: route ? route.mediaId : "",
      slug: route ? route.slug : "",
      titleEn,
      shelfTitle: entry.shelfTitle || "",
      cardKind: route ? route.cardKind : "unknown",
      rowIndex,
    },
  };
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
    onMissingTitles = null,
    titleSubmitDebounceMs = TITLE_SUBMIT_DEBOUNCE_MS,
  } = {}) {
    this.doc = doc;
    this.win = win;
    this.lookup = lookup;
    this.debounceMs = debounceMs;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.ObserverCtor = ObserverCtor;
    this.onMissingTitles = onMissingTitles;
    this.titleSubmitDebounceMs = titleSubmitDebounceMs;
    this.enabled = false;
    this.observer = null;
    this.timer = null;
    this.missingTimer = null;
    this.scanning = false;
    this.labels = new Map(); // anchor -> { host, label }
    this.hosts = new Set(); // hosts we added .tbnsub-card-host to
    this.dynamicTitles = new Map(); // cardKey -> TranslatedTitleEntry (validated)
    this.pendingMissing = new Map(); // cardKey -> ProgramCardItem awaiting the 300 ms settle
    this.submittedKeys = new Set(); // cardKeys already submitted in this page session
  }

  /** Replace the cached dynamic titles (tbnSubTitleCache) and re-render immediately. */
  setDynamicTitles(source) {
    this.dynamicTitles = normalizeDynamicTitleMap(source);
    if (this.enabled) this.scan();
  }

  /** Allow the same cards to be submitted again (e.g. after the host config becomes usable). */
  resetSubmitted() {
    this.cancelMissingTimer();
    this.pendingMissing.clear();
    this.submittedKeys.clear();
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
    this.cancelMissingTimer();
    this.pendingMissing.clear();
    this.submittedKeys.clear();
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

  cancelMissingTimer() {
    if (this.missingTimer !== null) {
      this.clearTimer(this.missingTimer);
      this.missingTimer = null;
    }
  }

  isHome() {
    const loc = (this.win && this.win.location) || (this.doc && this.doc.location) || null;
    const pathname = loc && typeof loc.pathname === "string" ? loc.pathname : "";
    if (!pathname) return false;
    return pathname.replace(/\/+$/, "") === "";
  }

  scheduleMissing() {
    if (!this.enabled) return;
    this.cancelMissingTimer();
    this.missingTimer = this.setTimer(() => {
      this.missingTimer = null;
      this.emitMissing();
    }, this.titleSubmitDebounceMs);
  }

  emitMissing() {
    if (!this.enabled || !this.pendingMissing.size) {
      this.pendingMissing.clear();
      return;
    }
    const items = [...this.pendingMissing.values()];
    this.pendingMissing.clear();
    if (typeof this.onMissingTitles === "function") {
      try {
        this.onMissingTitles(items);
      } catch {
        // a browse overlay never breaks the page
      }
    }
  }

  queueMissing(card) {
    if (!card || !card.cardKey || this.submittedKeys.has(card.cardKey)) return false;
    this.submittedKeys.add(card.cardKey);
    this.pendingMissing.set(card.cardKey, {
      cardKey: card.cardKey,
      titleEn: card.titleEn,
      shelfTitle: card.shelfTitle || "",
      cardKind: card.cardKind || "unknown",
      mediaId: card.mediaId || "",
      slug: card.slug || "",
      rowIndex: card.rowIndex || 0,
    });
    this.scheduleMissing();
    return true;
  }

  /** One pass over the document: pinned 19 everywhere, Home Top-3 dynamic + missing collection. */
  scan() {
    if (!this.enabled || !this.doc || this.scanning) return;
    this.scanning = true;
    try {
      const viewportWidth = this.win && Number.isFinite(Number(this.win.innerWidth)) ? Number(this.win.innerWidth) : 0;
      const home = this.isHome();
      const active = new Set();
      const anchors = this.doc.querySelectorAll ? Array.from(this.doc.querySelectorAll(CARD_LINK_SELECTOR)) : [];

      // 1) Pinned 19 everywhere (unchanged behaviour); on non-Home pages also passively render
      //    already-cached dynamic titles on /p/… grids and other browse cards at zero AI cost.
      for (const anchor of anchors) {
        const hit = pickCardLabelTarget(anchor, {
          viewportWidth,
          lookup: this.lookup,
          dynamicTitles: home ? null : this.dynamicTitles,
        });
        if (!hit) continue;
        active.add(anchor);
        this.apply(anchor, { ...hit, isLive: Boolean(hit.pinned) });
      }

      // 2) Home Top-3 non-featured shelves: pinned + cached dynamic labels, collect untranslated.
      if (home) {
        const cards = extractHomeTopShelfCards(this.doc, { viewportWidth, lookup: this.lookup });
        for (const card of cards) {
          if (!card.anchor || !card.host) continue;
          const liveRow = isLiveShelfTitle(card.shelfTitle);
          const pinned = typeof this.lookup === "function" ? this.lookup(card.href) : null;
          if (pinned) {
            active.add(card.anchor);
            this.apply(card.anchor, {
              host: card.host, labelZh: pinned.labelZh, cardKey: `m:${pinned.mediaId}`, mediaId: pinned.mediaId,
              isLive: true,
            });
            continue;
          }
          const entry = this.dynamicTitles.get(card.cardKey);
          if (entry && entry.zh) {
            active.add(card.anchor);
            this.apply(card.anchor, {
              host: card.host, labelZh: entry.zh, cardKey: card.cardKey, mediaId: card.mediaId || "",
              isLive: liveRow,
            });
            continue;
          }
          this.queueMissing(card);
        }
      }
      this.cleanupStale(active);
    } finally {
      this.scanning = false;
    }
  }

  apply(anchor, { host, labelZh, cardKey = "", mediaId = "", isLive = false }) {
    if (!host || !labelZh) return;
    this.maybeMarkHost(host);
    let label = directLabel(host);
    let textEl = label && label.querySelector ? label.querySelector("." + CARD_LABEL_TEXT_CLASS) : null;
    const currentCardKey = label && label.getAttribute ? label.getAttribute("data-tbnsub-cardkey") || "" : "";
    const currentMediaId = label && label.getAttribute ? label.getAttribute("data-tbnsub-mediaid") || "" : "";
    const sameIdentity = cardKey ? currentCardKey === cardKey : (mediaId ? currentMediaId === mediaId : true);
    const wantLive = Boolean(isLive);
    const hasLive = Boolean(label && label.classList && label.classList.contains(CARD_LABEL_LIVE_CLASS));
    if (label && textEl && sameIdentity && hasLive === wantLive && textEl.textContent === labelZh) {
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
    if (label.classList) {
      if (wantLive) label.classList.add(CARD_LABEL_LIVE_CLASS);
      else label.classList.remove(CARD_LABEL_LIVE_CLASS);
    }
    if (cardKey && label.getAttribute("data-tbnsub-cardkey") !== cardKey) {
      label.setAttribute("data-tbnsub-cardkey", cardKey);
    }
    if (mediaId && label.getAttribute("data-tbnsub-mediaid") !== mediaId) {
      label.setAttribute("data-tbnsub-mediaid", mediaId);
    }
    if (textEl.textContent !== labelZh) textEl.textContent = labelZh;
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
