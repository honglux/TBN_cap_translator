// Pure helpers of the dynamic card-title protocol (specs/002-dynamic-card-titles/contracts/
// title-translation.md §3–§4, data-model.md §1–§3). No DOM, no chrome APIs and no network here:
// the content script, the service worker and the Node tests share these exact functions.

/** Maximum cards sent in one [TBN-Title] turn (data-model.md §5). */
export const MAX_TITLE_BATCH_SIZE = 40;
/** Maximum stored AI-translated dynamic entries before oldest ones are evicted (data-model.md §3). */
export const MAX_DYNAMIC_TITLE_ENTRIES = 2000;
/** The exact placeholder ZH title a refusal must use; it is never persisted or displayed. */
export const REFUSAL_TITLE_ZH = "无法翻译";

const CARD_KEY = /^(?:m:[A-Za-z0-9]{6,16}|s:[A-Za-z0-9]{6,16}|p:[A-Za-z0-9]{6,16}|c:[a-z0-9-]{1,64}|t:[a-z0-9]{1,64})$/;
const HAN_ONLY = /^[\p{Script=Han}]+$/u;
const HAS_HAN = /\p{Script=Han}/u;
const ID_SEGMENT = /^[A-Za-z0-9]{6,16}$/;
const SLUG_SEGMENT = /^[A-Za-z0-9-]+$/;
const TITLE_EN_MAX = 160;
const SHELF_MAX = 80;
const SOURCE_VALUES = Object.freeze(["pinned", "ai", "manual"]);

/** True when `cardKey` matches the exact ProgramCardItem.cardKey format (data-model.md §1). */
export const isValidCardKey = (cardKey) => typeof cardKey === "string" && CARD_KEY.test(cardKey);

const stripTrailingSlash = (value) => value.replace(/\/+$/, "");

const cleanSlug = (value) => String(value ?? "").trim().toLowerCase().replace(/[^a-z0-9-]/g, "").slice(0, 80);

function pathnameOf(href) {
  const value = String(href ?? "").trim();
  if (!value) return "";
  try {
    return new URL(value, "https://www.tbnplus.com").pathname;
  } catch {
    return value.split(/[?#]/)[0];
  }
}

function segmentsOf(pathname) {
  return stripTrailingSlash(String(pathname || "")).split("/").filter(Boolean);
}

/**
 * Parse a TBN+ card link into its stable, query-parameter-free route identity (data-model.md §1).
 * Recognises media (/m/<id>, /c/m/<id>), series (/s/<id>, /c/s/<id>, /c/sy/<id>), playlist
 * (/p/<id>) and collection (/c/<slug>) routes. Returns null for anything else (the caller then
 * falls back to a title-derived key with buildCardKey).
 */
export function parseCardRoute(href) {
  const pathname = pathnameOf(href);
  if (!pathname) return null;
  const segments = segmentsOf(pathname);
  if (!segments.length) return null;

  const mediaRoute = (id, slugSegment) => {
    if (!ID_SEGMENT.test(id)) return null;
    return {
      route: "media",
      cardKey: `m:${id}`,
      cardKind: "media",
      mediaId: id,
      slug: cleanSlug(slugSegment),
    };
  };
  const seriesRoute = (id, slugSegment) => {
    if (!ID_SEGMENT.test(id)) return null;
    return {
      route: "series",
      cardKey: `s:${id}`,
      cardKind: "series",
      mediaId: id,
      slug: cleanSlug(slugSegment),
    };
  };

  const [first, second, third, fourth] = segments;
  if (first === "m") return mediaRoute(second, third);
  if (first === "s") return seriesRoute(second, third);
  if (first === "p") {
    if (!ID_SEGMENT.test(second || "")) return null;
    return {
      route: "playlist",
      cardKey: `p:${second}`,
      cardKind: "link",
      mediaId: second,
      slug: cleanSlug(third),
    };
  }
  if (first === "c") {
    if (second === "m") return mediaRoute(third, fourth);
    if (second === "s" || second === "sy") return seriesRoute(third, fourth);
    if (second && SLUG_SEGMENT.test(second)) {
      const slug = cleanSlug(second);
      if (!slug || !/^[a-z0-9][a-z0-9-]{0,63}$/.test(slug)) return null;
      return {
        route: "collection",
        cardKey: `c:${slug.slice(0, 64)}`,
        cardKind: "link",
        mediaId: "",
        slug,
      };
    }
  }
  return null;
}

/**
 * Stable cardKey of a card link (data-model.md §1): query-parameter-free route identity when the
 * route carries a media/series/playlist/collection id, else `t:<normalized English title>`.
 * Returns "" when neither yields a usable key (such a card is skipped, never sent empty).
 */
export function buildCardKey(href, titleEn = "") {
  const route = parseCardRoute(href);
  if (route && isValidCardKey(route.cardKey)) return route.cardKey;
  const normalized = String(titleEn ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 64);
  if (!normalized) return "";
  const key = `t:${normalized}`;
  return isValidCardKey(key) ? key : "";
}

const normalizeWhitespace = (value) => String(value ?? "").replace(/\s+/g, " ").trim();

function titleFromSlug(href) {
  const segments = segmentsOf(pathnameOf(href));
  if (!segments.length) return "";
  let slugSegment = "";
  const [first, second, third, fourth] = segments;
  if (first === "m" || first === "s" || first === "p") slugSegment = third || "";
  else if (first === "c") slugSegment = (second === "m" || second === "s" || second === "sy") ? (fourth || "") : (second || "");
  else slugSegment = segments[segments.length - 1];
  if (!slugSegment) return "";
  let decoded = slugSegment;
  try {
    decoded = decodeURIComponent(slugSegment);
  } catch {
    decoded = slugSegment;
  }
  if (ID_SEGMENT.test(decoded) && !decoded.includes("-")) return "";
  return normalizeWhitespace(decoded.replace(/[-_]+/g, " "));
}

/**
 * Multi-source English title extraction (research.md R2). Priority:
 *   [role="button"][title] → img[alt] → [role="button"][aria-label] (strip "Play ") → URL slug.
 * Accepts a DOM anchor (`querySelector` present) or a plain `{ title, alt, ariaLabel, href }`.
 * Returns "" when no usable English clue exists.
 */
export function extractCardTitleEn(input) {
  let title = "";
  let alt = "";
  let ariaLabel = "";
  let href = "";
  if (typeof input === "string") {
    href = input;
  } else if (input && typeof input === "object") {
    if (typeof input.querySelector === "function") {
      const safeQuery = (selector) => {
        try {
          return input.querySelector(selector);
        } catch {
          return null;
        }
      };
      const button = safeQuery('[role="button"][title]') || safeQuery("[title]");
      const image = safeQuery("img[alt]") || safeQuery("img");
      const aria = safeQuery('[role="button"][aria-label]') || safeQuery("[aria-label]");
      title = button && button.getAttribute ? button.getAttribute("title") || "" : "";
      alt = image && image.getAttribute ? image.getAttribute("alt") || "" : "";
      ariaLabel = aria && aria.getAttribute ? aria.getAttribute("aria-label") || "" : "";
      href = input.getAttribute ? input.getAttribute("href") || input.href || "" : input.href || "";
    } else {
      title = input.title ?? "";
      alt = input.alt ?? "";
      ariaLabel = input.ariaLabel ?? input.aria ?? "";
      href = input.href ?? "";
    }
  }
  const candidates = [
    normalizeWhitespace(title),
    normalizeWhitespace(alt),
    normalizeWhitespace(String(ariaLabel || "").replace(/^play\s+/i, "")),
    titleFromSlug(href),
  ];
  for (const candidate of candidates) {
    if (candidate) return candidate.slice(0, TITLE_EN_MAX);
  }
  return "";
}

const SEGMENT_EDGE_QUOTES = /^[\s"'“”‘’「」『』《》〈〉]+|[\s"'“”‘’「」『』《》〈〉]+$/g;
const BRACKET_SEGMENTS = /[(（\[【][^)）\]】]*[)）\]】]/g;
const STRIP_PUNCTUATION = /[。，、！？；：.,!?;:\-—－·"'“”‘’「」『』《》〈〉()（）\[\]【】\s]/g;

/**
 * Deterministic sanitization of one Chinese card title (title-translation.md §3, FR-006):
 * trim; strip quotes, bracket commentary and punctuation; reject the refusal placeholder, empty
 * results, over-4-character strings and anything that is not purely 1..4 Han characters.
 * Never truncates long text into a broken fragment.
 */
export function sanitizeTitleZh(raw) {
  if (typeof raw !== "string") return "";
  let text = raw.replace(/[\r\n\t]+/g, " ").trim();
  if (!text) return "";
  if (!HAS_HAN.test(text) && /(?:cannot|can't|sorry|unable|refuse|error)/i.test(text)) return "";
  text = text.replace(BRACKET_SEGMENTS, "");
  const clean = text.replace(SEGMENT_EDGE_QUOTES, "").replace(STRIP_PUNCTUATION, "");
  if (!clean) return "";
  if (clean === REFUSAL_TITLE_ZH) return "";
  const chars = [...clean];
  if (chars.length < 1 || chars.length > 4) return "";
  if (!HAN_ONLY.test(clean)) return "";
  return clean;
}

/**
 * The user prompt of one title batch (title-translation.md §3). One compact JSON object per card
 * with the original `k` echoed back; duplicates are explicitly allowed.
 */
export function buildTitleBatchPrompt(items, { batchId = "title-0001", refFilePath = "" } = {}) {
  const list = Array.isArray(items) ? items : [];
  const lines = [`[TITLE-BATCH ${batchId} | 共 ${list.length} 条 | 每条1-4汉字 | 允许重复 | 仅输出NDJSON]`];
  if (refFilePath) lines.push(`参考文件：${refFilePath}`);
  for (const item of list) {
    if (!item || typeof item !== "object") continue;
    lines.push(JSON.stringify({
      k: String(item.cardKey ?? "").slice(0, 80),
      title: normalizeWhitespace(item.titleEn).slice(0, TITLE_EN_MAX),
      shelf: normalizeWhitespace(item.shelfTitle).slice(0, SHELF_MAX),
    }));
  }
  return lines.join("\n");
}

const stripFenceLines = (text) => String(text ?? "").replace(/\r\n/g, "\n").split("\n")
  .filter((line) => !/^\s*```/.test(line)).join("\n");

/**
 * Parse and validate one [TBN-Title] reply (title-translation.md §3):
 * NDJSON lines (optional ``` fences stripped; a single JSON array fallback tolerated), accepting
 * only keys belonging to the dispatched batch. `zh` goes through sanitizeTitleZh; duplicates across
 * distinct keys are preserved verbatim. Keys present with an invalid zh are `rejected`; allowed
 * keys never seen are `omitted`.
 * Returns { entries: Record<cardKey, { cardKey, zh }>, rejected: string[], omitted: string[] }.
 */
export function parseTitleBatchResponse(text, allowedKeys = null) {
  const allowed = allowedKeys === null || allowedKeys === undefined ? null
    : new Set(Array.isArray(allowedKeys) ? allowedKeys
      : allowedKeys instanceof Set ? [...allowedKeys] : Object.keys(allowedKeys));
  const entries = {};
  const rejected = new Set();
  const seen = new Set();

  const accept = (value) => {
    if (!value || typeof value !== "object" || Array.isArray(value)) return;
    const rawKey = value.k !== undefined ? value.k : value.cardKey;
    const key = typeof rawKey === "string" ? rawKey.trim() : "";
    if (!key || !isValidCardKey(key)) return;
    if (allowed && !allowed.has(key)) return;
    seen.add(key);
    const rawZh = value.zh !== undefined ? value.zh : value.titleZh;
    const zh = sanitizeTitleZh(rawZh);
    if (!zh) {
      if (!entries[key]) rejected.add(key);
      return;
    }
    rejected.delete(key);
    if (!entries[key]) entries[key] = { cardKey: key, zh };
  };

  const cleaned = stripFenceLines(text).trim();
  if (cleaned) {
    let wholeArray = null;
    if (cleaned.startsWith("[") && cleaned.endsWith("]")) {
      try {
        wholeArray = JSON.parse(cleaned);
      } catch {
        wholeArray = null;
      }
    }
    if (Array.isArray(wholeArray)) {
      for (const item of wholeArray) accept(item);
    } else {
      for (const rawLine of cleaned.split("\n")) {
        const line = rawLine.trim().replace(/^,|,$/g, "").trim();
        if (!line || line === "[" || line === "]") continue;
        let parsed;
        try {
          parsed = JSON.parse(line);
        } catch {
          continue; // prose or partial line: ignored
        }
        if (Array.isArray(parsed)) {
          for (const item of parsed) accept(item);
        } else {
          accept(parsed);
        }
      }
    }
  }
  const omitted = allowed ? [...allowed].filter((key) => !seen.has(key)) : [];
  return { entries, rejected: [...rejected], omitted };
}

const emptyStoreFile = (updatedAtIso = "") => ({
  version: 1,
  updatedAtIso,
  pinnedCount: 0,
  dynamicCount: 0,
  entries: {},
});

function normalizeEntryValue(cardKey, raw, fallbackStamp = "") {
  if (!raw || typeof raw !== "object") return null;
  if (!isValidCardKey(cardKey)) return null;
  const zh = sanitizeTitleZh(raw.zh);
  if (!zh) return null;
  const source = SOURCE_VALUES.includes(raw.source) ? raw.source : "ai";
  return {
    cardKey,
    zh,
    titleEn: typeof raw.titleEn === "string" ? raw.titleEn.replace(/\s+/g, " ").trim().slice(0, TITLE_EN_MAX) : "",
    shelfTitle: typeof raw.shelfTitle === "string" ? raw.shelfTitle.replace(/\s+/g, " ").trim().slice(0, SHELF_MAX) : "",
    source,
    updatedAtIso: typeof raw.updatedAtIso === "string" && raw.updatedAtIso.length <= 40
      ? raw.updatedAtIso : fallbackStamp,
  };
}

function entriesOf(source, fallbackStamp = "") {
  const out = new Map();
  if (!source) return out;
  const push = (cardKey, raw) => {
    const normalized = normalizeEntryValue(String(cardKey ?? "").trim(), raw, fallbackStamp);
    if (normalized && !out.has(normalized.cardKey)) out.set(normalized.cardKey, normalized);
  };
  if (Array.isArray(source)) {
    for (const item of source) {
      if (!item || typeof item !== "object") continue;
      push(item.cardKey, item);
    }
    return out;
  }
  if (typeof source === "object") {
    const map = source.entries && typeof source.entries === "object" ? source.entries : source;
    for (const [cardKey, raw] of Object.entries(map)) {
      if (!raw || typeof raw !== "object") continue;
      push(raw.cardKey || cardKey, raw);
    }
  }
  return out;
}

/**
 * Normalize a workspace/browser TitleTranslationStoreFile (data-model.md §3) from a parsed object
 * or a JSON string. Invalid entries are dropped; counts are recomputed from the entries.
 */
export function normalizeTitleStoreFile(raw) {
  let source = raw;
  if (typeof raw === "string") {
    try {
      source = JSON.parse(raw);
    } catch {
      return emptyStoreFile();
    }
  }
  if (!source || typeof source !== "object" || Array.isArray(source)) return emptyStoreFile();
  const updatedAtIso = typeof source.updatedAtIso === "string" ? source.updatedAtIso.slice(0, 40) : "";
  const entries = {};
  let pinnedCount = 0;
  let dynamicCount = 0;
  const rawEntries = source.entries;
  const list = Array.isArray(rawEntries)
    ? rawEntries.map((item) => [item && item.cardKey, item])
    : rawEntries && typeof rawEntries === "object" ? Object.entries(rawEntries) : [];
  for (const [cardKey, rawEntry] of list) {
    const normalized = normalizeEntryValue(String(cardKey ?? "").trim(), rawEntry, updatedAtIso);
    if (!normalized || entries[normalized.cardKey]) continue;
    entries[normalized.cardKey] = normalized;
    if (normalized.source === "pinned") pinnedCount += 1;
    else dynamicCount += 1;
  }
  return { version: 1, updatedAtIso, pinnedCount, dynamicCount, entries };
}

const isEvictable = (entry) => entry.source !== "pinned" && entry.source !== "manual";

function evictOldestAi(entriesMap) {
  const ai = [...entriesMap.values()].filter((entry) => entry.source === "ai");
  if (ai.length <= MAX_DYNAMIC_TITLE_ENTRIES) return;
  ai.sort((a, b) => {
    const ta = Date.parse(a.updatedAtIso);
    const tb = Date.parse(b.updatedAtIso);
    const va = Number.isFinite(ta) ? ta : 0;
    const vb = Number.isFinite(tb) ? tb : 0;
    if (va !== vb) return va - vb;
    return a.cardKey.localeCompare(b.cardKey);
  });
  const remove = ai.slice(0, ai.length - MAX_DYNAMIC_TITLE_ENTRIES);
  for (const entry of remove) entriesMap.delete(entry.cardKey);
}

/**
 * Merge pinned 19 + workspace file + browser cache + newly validated AI entries into one canonical
 * TitleTranslationStoreFile (data-model.md §2–§3, contract §4):
 *   - pinned entries always win and are never overwritten or evicted;
 *   - workspace entries take precedence over browser cache for the same cardKey (manual edits win);
 *   - `manual` entries are never overwritten by incoming AI entries nor evicted;
 *   - AI entries are capped at MAX_DYNAMIC_TITLE_ENTRIES (oldest updatedAtIso evicted first).
 */
export function mergeTitleEntries({
  pinned = [],
  workspace = {},
  cache = {},
  incoming = {},
  updatedAtIso = new Date().toISOString(),
} = {}) {
  const stamp = typeof updatedAtIso === "string" ? updatedAtIso.slice(0, 40) : "";
  const merged = new Map();

  const pinnedMap = entriesOf(pinned, stamp);
  for (const entry of pinnedMap.values()) {
    merged.set(entry.cardKey, { ...entry, source: "pinned" });
  }
  const workspaceMap = entriesOf(workspace, stamp);
  for (const entry of workspaceMap.values()) {
    if (pinnedMap.has(entry.cardKey)) continue;
    merged.set(entry.cardKey, entry);
  }
  const cacheMap = entriesOf(cache, stamp);
  for (const entry of cacheMap.values()) {
    if (pinnedMap.has(entry.cardKey) || merged.has(entry.cardKey)) continue;
    merged.set(entry.cardKey, entry);
  }
  const incomingMap = entriesOf(incoming, stamp);
  for (const entry of incomingMap.values()) {
    if (pinnedMap.has(entry.cardKey)) continue;
    const existing = merged.get(entry.cardKey);
    if (existing && existing.source === "manual") continue; // manual edits are never overwritten by AI
    merged.set(entry.cardKey, { ...entry, source: entry.source === "pinned" ? "ai" : entry.source });
  }

  evictOldestAi(merged);

  const entries = {};
  let pinnedCount = 0;
  let dynamicCount = 0;
  for (const entry of merged.values()) {
    entries[entry.cardKey] = entry;
    if (entry.source === "pinned") pinnedCount += 1;
    else dynamicCount += 1;
  }
  return { version: 1, updatedAtIso: stamp, pinnedCount, dynamicCount, entries };
}

/**
 * Human-readable UTF-8 JSON of a TitleTranslationStoreFile (data-model.md §3): the on-disk entry
 * values omit the map key (`cardKey` is the map key itself), matching the documented schema.
 */
export function serializeTitleStoreFile(file) {
  const normalized = normalizeTitleStoreFile(file);
  const entries = {};
  for (const [cardKey, entry] of Object.entries(normalized.entries)) {
    entries[cardKey] = {
      zh: entry.zh,
      titleEn: entry.titleEn,
      shelfTitle: entry.shelfTitle,
      source: entry.source,
      updatedAtIso: entry.updatedAtIso,
    };
  }
  return JSON.stringify({
    version: 1,
    updatedAtIso: normalized.updatedAtIso,
    pinnedCount: normalized.pinnedCount,
    dynamicCount: normalized.dynamicCount,
    entries,
  }, null, 2) + "\n";
}
