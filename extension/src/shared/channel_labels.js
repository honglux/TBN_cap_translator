// Elder-friendly 2–4 character Chinese labels for the 19 TBN+ Live Channels (wUwJ86KF).
//
// Each channel card on TBN+ is an <a href="/m/<mediaId>/<slug>?...">. The label is matched by the
// channel's exact mediaId (primary) and its lowercase URL slug (fallback), never by position, so
// reordering the shelf or the View All grid changes nothing. Pure data + pure functions: the
// content script and the Node tests use the same list.

export const LIVE_CHANNEL_LABELS = Object.freeze([
  Object.freeze({ mediaId: "yHJBlrke", slug: "tbn", labelZh: "综合主台" }),
  Object.freeze({ mediaId: "j52DkVy1", slug: "tbn-teaching-worship", labelZh: "讲道敬拜" }),
  Object.freeze({ mediaId: "tdD4p4SB", slug: "women-of-faith", labelZh: "姊妹讲道" }),
  Object.freeze({ mediaId: "70zJzfER", slug: "men-of-faith", labelZh: "弟兄讲道" }),
  Object.freeze({ mediaId: "icV9ZYa2", slug: "jentezen-franklin-channel", labelZh: "名牧讲道" }),
  Object.freeze({ mediaId: "Rh0OeBFM", slug: "better-together-tv", labelZh: "姊妹访谈" }),
  Object.freeze({ mediaId: "uU7GwpFX", slug: "dr-david-jeremiah-channel", labelZh: "解经讲道" }),
  Object.freeze({ mediaId: "HuHLCD6h", slug: "drive-thru-history-channel", labelZh: "圣经历史" }),
  Object.freeze({ mediaId: "OLPS65LV", slug: "gaither-gospel-hour", labelZh: "经典诗歌" }),
  Object.freeze({ mediaId: "ggpOYSEC", slug: "inspire", labelZh: "激励灵修" }),
  Object.freeze({ mediaId: "75en6TR2", slug: "positiv-movies", labelZh: "福音电影" }),
  Object.freeze({ mediaId: "Zog5LNPx", slug: "yippee-kids-tv", labelZh: "儿童圣经" }),
  Object.freeze({ mediaId: "uhdo8RnF", slug: "tbn-uk", labelZh: "英国主台" }),
  Object.freeze({ mediaId: "OKlLtovE", slug: "enlace", labelZh: "西语台" }),
  Object.freeze({ mediaId: "QUtyrd9v", slug: "tbn-africa", labelZh: "非洲台" }),
  Object.freeze({ mediaId: "6RqNnde2", slug: "ejtv", labelZh: "国际台" }),
  Object.freeze({ mediaId: "xzP825Cv", slug: "al-horreya", labelZh: "阿语台" }),
  Object.freeze({ mediaId: "qFHlWfBl", slug: "nejat", labelZh: "波斯语台" }),
  Object.freeze({ mediaId: "9G7uKMZf", slug: "tci", labelZh: "意语台" }),
]);

const BY_MEDIA_ID = new Map(LIVE_CHANNEL_LABELS.map((item) => [item.mediaId, item]));
const BY_SLUG = new Map(LIVE_CHANNEL_LABELS.map((item) => [item.slug, item]));

/**
 * The channel a card link points at: `/m/<mediaId>/<slug>?...` or the full tbnplus.com URL.
 * Returns { mediaId, slug } (slug lower-cased) or null for anything else.
 */
export function parseChannelHref(href) {
  const value = String(href ?? "").trim();
  if (!value) return null;
  let pathname = "";
  try {
    pathname = new URL(value, "https://www.tbnplus.com").pathname;
  } catch {
    pathname = value.split(/[?#]/)[0];
  }
  const match = /^\/m\/([A-Za-z0-9]{8})\/([A-Za-z0-9-]+)\/?$/.exec(pathname);
  if (!match) return null;
  return { mediaId: match[1], slug: match[2].toLowerCase() };
}

/** The catalog entry for a channel link: mediaId first, lower-case slug as the fallback. */
export function lookupChannelLabel(href) {
  const parsed = parseChannelHref(href);
  if (!parsed) return null;
  return BY_MEDIA_ID.get(parsed.mediaId) || BY_SLUG.get(parsed.slug) || null;
}

const ENGLISH_WORDS = Object.freeze({
  tbn: "TBN", uk: "UK", tv: "TV", ejtv: "EJTV", tci: "TCI",
});

/** Human-readable English hint of a channel slug (e.g. "tbn" → "TBN"). */
function englishFromSlug(slug) {
  return String(slug || "").split("-").filter(Boolean)
    .map((word) => ENGLISH_WORDS[word] || (word.charAt(0).toUpperCase() + word.slice(1)))
    .join(" ");
}

/**
 * The 19 hand-tuned Live Channels as canonical TranslatedTitleEntry records (data-model.md §2,
 * FR-010): source "pinned", immutable, seeded into workspace/title_translations.json as style
 * reference. `updatedAtIso` is stamped verbatim when given.
 */
export function pinnedTitleEntries(updatedAtIso = new Date().toISOString()) {
  const stamp = typeof updatedAtIso === "string" ? updatedAtIso.slice(0, 40) : "";
  return LIVE_CHANNEL_LABELS.map((item) => ({
    cardKey: `m:${item.mediaId}`,
    zh: item.labelZh,
    titleEn: englishFromSlug(item.slug),
    shelfTitle: "Live Channels",
    source: "pinned",
    updatedAtIso: stamp,
  }));
}
