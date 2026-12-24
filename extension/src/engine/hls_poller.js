// Polls the playlist of the live session the player is already using and downloads every new segment
// of its lowest rendition (360p, ~350 KB per 3.2 s, or a ~300 B WebVTT subtitle segment), so the
// captions inside can be read ~17 s before the picture reaches them (README.md §8).
//
// Three stream shapes exist on TBN+ (research R14):
//   mediatailor  https://*.mediatailor.*.amazonaws.com/.../[0-3].m3u8   → CEA-608 in .ts (rewritten to /0.m3u8)
//   jwplive      livecdn.*.jwplive.com/.../live-video=<bw>.m3u8         → CEA-608 in .ts (relative segments)
//   fast-jwp     cdn.fast.jwp.services/.../manifest.m3u8 (master)       → WebVTT: manifest/sub_N.m3u8 → .vtt
//
// Same session, no second one: the master playlist of a fresh MediaTailor request would start a new
// session with its own ad breaks (research R2). Nothing here touches the page's own requests.
//
// Two on-demand (VOD) caption descriptors are classified here as well (research R20), so the same
// capture path can report them; they are consumed only by the VOD pipeline (vod_controller.js):
//   jwp-vod      cdn.jwplayer.com/tracks/<id>.vtt              → whole-episode WebVTT sidecar
//   jwp-vod      *.jwpsrv.com/…/<name>.webvtt.m3u8             → WebVTT media playlist (60 s chunks)
// A live descriptor is never replaced by one of them (see shouldAdoptPlaylist).
import { PLAYLIST_POLL_MS } from "../shared/constants.js";

const VIDEO_VARIANT = /\/[0-3]\.m3u8(\?|$)/;
const SUBTITLE_PLAYLIST = /\/(sub|subtitle|captions)[^/]*\.m3u8(\?|$)/i;
const FAST_SUB_PLAYLIST = /\/sub_\d+\.m3u8(\?|$)/i;
const FAST_MASTER_PLAYLIST = /\/manifest\.m3u8(\?|$)/i;
const JWLIVE_VIDEO_PLAYLIST = /live-video=\d+\.m3u8(\?|$)/i;
/** Captions sidecar of a JW Platform media item. */
const JWP_VOD_TRACK = /\/tracks\/[^/]+\.vtt$/i;
/** Thumbnail scrubbing strips are VTT files too: sprite coordinates, never a word of text. */
const JWP_VOD_THUMBNAILS = /\/strips\//i;
/** WebVTT media playlist of a JW Platform media item (its segments are 60 s `.webvtt` chunks). */
const JWP_VOD_HLS = /\/[^/]*\.webvtt\.m3u8$/i;

/** The lowest video rendition of a variant playlist URL. */
export const lowestRendition = (url) => String(url || "").replace(/\/[0-3]\.m3u8/, "/0.m3u8");

/**
 * What kind of playlist or caption track is this URL (data-model.md §1.1 StreamPlaylistDescriptor)?
 * Returns { kind: "cea608" | "webvtt" | "master" | "vod-vtt" | "vod-vtt-hls",
 * source: "mediatailor" | "jwplive" | "fast-jwp" | "jwp-vod", playlistUrl, variantUrl } or null for
 * anything that is not a caption-bearing playlist or VOD track.
 */
export function classifyPlaylistUrl(url) {
  const value = String(url || "");
  if (!/^https:\/\//i.test(value)) return null;
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();

  if (host.includes("mediatailor.")) {
    // MediaTailor SSAI: only the player's own video renditions are ours to follow. A master playlist
    // would open a second session (R2), so it is deliberately not classified.
    if (VIDEO_VARIANT.test(value)) {
      return { kind: "cea608", source: "mediatailor", playlistUrl: lowestRendition(value), variantUrl: value };
    }
    if (SUBTITLE_PLAYLIST.test(value)) {
      return { kind: "webvtt", source: "mediatailor", playlistUrl: value, variantUrl: value };
    }
    return null;
  }

  if (/(^|\.)fast\.jwp\.services$/i.test(host)) {
    if (FAST_SUB_PLAYLIST.test(value) || SUBTITLE_PLAYLIST.test(value)) {
      return { kind: "webvtt", source: "fast-jwp", playlistUrl: value, variantUrl: value };
    }
    if (FAST_MASTER_PLAYLIST.test(value)) {
      return { kind: "master", source: "fast-jwp", playlistUrl: value, variantUrl: value };
    }
    // `/manifest/1.m3u8` and the other video renditions are not caption playlists.
    return null;
  }

  if (/(^|\.)jwplive\.com$/i.test(host)) {
    if (SUBTITLE_PLAYLIST.test(value)) {
      return { kind: "webvtt", source: "jwplive", playlistUrl: value, variantUrl: value };
    }
    if (JWLIVE_VIDEO_PLAYLIST.test(value)) {
      return { kind: "cea608", source: "jwplive", playlistUrl: value, variantUrl: value };
    }
    if (/live-audio/i.test(value) || /keyframes\//i.test(parsed.pathname)) return null;
    if (/\.m3u8(\?|$)/i.test(value)) {
      return { kind: "master", source: "jwplive", playlistUrl: value, variantUrl: value };
    }
    return null;
  }

  if (host === "cdn.jwplayer.com") {
    // The thumbnail strips come first: they end in .vtt as well and must never be read as captions.
    if (JWP_VOD_THUMBNAILS.test(parsed.pathname)) return null;
    if (JWP_VOD_TRACK.test(parsed.pathname)) {
      return { kind: "vod-vtt", source: "jwp-vod", playlistUrl: value, variantUrl: value };
    }
    return null; // manifests/<mediaId>.m3u8 is a master playlist: the page sniffer reads it, nobody fetches it
  }

  if (/(^|\.)jwpsrv\.com$/i.test(host)) {
    if (JWP_VOD_HLS.test(parsed.pathname)) {
      return { kind: "vod-vtt-hls", source: "jwp-vod", playlistUrl: value, variantUrl: value };
    }
    return null; // video renditions of the same item are not caption playlists
  }
  return null;
}

/** Priority of a playlist kind when two candidates compete for the same channel. */
// Confirmed WebVTT subtitle tracks (rank 5) always beat video renditions (rank 4/3): linear CEA-608
// channels never expose a TYPE=SUBTITLES / .vtt track, whereas MediaTailor-wrapped FAST channels
// expose BOTH video 0..3.m3u8 (no CC1) AND a numbered WebVTT subtitle track (e.g. 5.m3u8).
const SOURCE_PRIORITY = Object.freeze({
  "mediatailor:webvtt": 5,
  "fast-jwp:webvtt": 5,
  "jwplive:webvtt": 5,
  "mediatailor:cea608": 4,
  "jwplive:cea608": 3,
  "fast-jwp:master": 2,
  "jwplive:master": 2,
  // On-demand tracks rank only against each other: one whole file beats a chunked playlist.
  "jwp-vod:vod-vtt": 7,
  "jwp-vod:vod-vtt-hls": 6,
});

const descriptorUrl = (item) => String((item && (item.playlistUrl || item.lowestUrl)) || "");
const descriptorRank = (item) => SOURCE_PRIORITY[`${(item && item.source) || ""}:${(item && item.kind) || ""}`] || 1;
const isVodDescriptor = (item) => Boolean(item) && item.source === "jwp-vod";

/**
 * Should the poller / capture table switch to `incoming` when `current` is already known?
 * A confirmed WebVTT track upgrades over video renditions (so MediaTailor-wrapped FAST channels move
 * from 0.m3u8 to 5.m3u8); MediaTailor CEA-608 on a linear channel is never replaced by a jwplive URL;
 * a FAST WebVTT track is never downgraded to its master playlist; identical resolved URLs don't rebuild.
 * Live and on-demand stay apart: a VOD track never overrides what a live channel is using, while a
 * live channel always takes its tab back from a VOD track; among VOD tracks the single file wins.
 */
export function shouldAdoptPlaylist(current, incoming) {
  if (!incoming) return false;
  if (!current) return true;
  if (isVodDescriptor(incoming) && !isVodDescriptor(current)) return false;
  if (!isVodDescriptor(incoming) && isVodDescriptor(current)) return true;
  const currentUrl = descriptorUrl(current);
  const incomingUrl = descriptorUrl(incoming);
  if (currentUrl && incomingUrl && currentUrl === incomingUrl) {
    // Same media playlist: nothing to rebuild. (A master URL is never equal to a resolved child.)
    if ((current.kind || "") === (incoming.kind || "") || !current.kind || !incoming.kind) return false;
  }
  const currentKey = `${current.source || ""}:${current.kind || ""}`;
  const incomingKey = `${incoming.source || ""}:${incoming.kind || ""}`;
  if (currentKey === "mediatailor:cea608" && incoming.kind !== "webvtt" && incomingKey !== "mediatailor:cea608") return false;
  if (current.kind === "webvtt" && incoming.kind !== "webvtt") return false;
  return descriptorRank(incoming) >= descriptorRank(current);
}

/** `KEY="VALUE"` / `KEY=VALUE` pairs of an HLS attribute list. */
function parseAttributes(line) {
  const attrs = {};
  const pattern = /([A-Za-z0-9-]+)\s*=\s*("([^"]*)"|[^,]*)/g;
  let match;
  while ((match = pattern.exec(line)) !== null) {
    attrs[match[1].toUpperCase()] = match[3] !== undefined ? match[3] : match[2].trim();
  }
  return attrs;
}

/**
 * A master playlist → where the captions really live: the English `TYPE=SUBTITLES` media playlist when
 * there is one (output kind "webvtt"), else the lowest-bandwidth normal video variant (kind "cea608").
 */
export function parseMasterPlaylist(text, baseUrl = "") {
  const lines = String(text || "").split(/\r?\n/).map((line) => line.trim());
  const subtitles = [];
  const variants = [];
  let pending = null;
  for (const line of lines) {
    if (!line) continue;
    if (line.startsWith("#EXT-X-MEDIA:")) {
      const attrs = parseAttributes(line.slice("#EXT-X-MEDIA:".length));
      if (String(attrs.TYPE || "").toUpperCase() === "SUBTITLES" && attrs.URI) subtitles.push(attrs);
      continue;
    }
    if (line.startsWith("#EXT-X-I-FRAME-STREAM-INF:")) continue; // never a full video rendition
    if (line.startsWith("#EXT-X-STREAM-INF:")) {
      pending = { attrs: parseAttributes(line.slice("#EXT-X-STREAM-INF:".length)), uri: "" };
      continue;
    }
    if (line.startsWith("#")) continue;
    if (pending) {
      pending.uri = line;
      variants.push(pending);
      pending = null;
    }
  }
  const resolve = (uri) => {
    if (!baseUrl) return uri;
    try {
      return new URL(uri, baseUrl).href;
    } catch {
      return uri;
    }
  };
  if (subtitles.length) {
    const english = subtitles.find((attrs) => /^en/i.test(String(attrs.LANGUAGE || "")) || /english/i.test(String(attrs.NAME || "")));
    return { kind: "webvtt", playlistUrl: resolve((english || subtitles[0]).URI) };
  }
  if (variants.length) {
    const normal = variants.filter((variant) => variant.uri && !/keyframes\//i.test(variant.uri) && !/i-?frame/i.test(variant.uri));
    const pool = (normal.length ? normal : variants).filter((variant) => variant.uri);
    if (!pool.length) return null;
    pool.sort((a, b) => (Number(a.attrs.BANDWIDTH) || Infinity) - (Number(b.attrs.BANDWIDTH) || Infinity));
    return { kind: "cea608", playlistUrl: resolve(pool[0].uri) };
  }
  return null;
}

/**
 * Media playlist lines → { sequence, segments: [{ uri, durationSec, discontinuity }] }.
 * When `baseUrl` is given, relative segment URIs are resolved against it (direct JWLive playlists
 * list bare filenames) and `#EXT-X-DISCONTINUITY` boundaries are counted per segment.
 */
export function parseMediaPlaylist(text, baseUrl = "") {
  const segments = [];
  let duration = null;
  let sequence = 0;
  let discontinuity = 0;
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#EXT-X-MEDIA-SEQUENCE:")) {
      sequence = Number(line.split(":")[1]) || 0;
    } else if (line.startsWith("#EXT-X-DISCONTINUITY-SEQUENCE:")) {
      discontinuity = Number(line.split(":")[1]) || 0;
    } else if (line === "#EXT-X-DISCONTINUITY") {
      discontinuity += 1;
    } else if (line.startsWith("#EXTINF:")) {
      duration = Number(line.slice(8).split(",")[0]) || null;
    } else if (!line.startsWith("#")) {
      let uri = line;
      if (baseUrl) {
        try {
          uri = new URL(line, baseUrl).href;
        } catch {
          uri = line;
        }
      }
      segments.push({ uri, durationSec: duration || 0, discontinuity });
    }
  }
  return { sequence, segments };
}

const segmentNumber = (uri) => {
  const match = /-(\d+)\.(?:ts|vtt)(?:\?|$)/i.exec(uri) || /\/(\d+)\.(?:ts|vtt)(?:\?|$)/i.exec(uri);
  return match ? Number(match[1]) : null;
};

export class HlsPoller {
  /**
   * @param fetchSegment    async (uri) => ArrayBuffer (CEA-608) or string (WebVTT)
   * @param onSegment       (segment, data) => void, called once per new segment, in playlist order
   * @param onError         (error, { retryInMs }) => void
   * @param initialKeep     on the first poll, only queue the newest N segments (a long live playlist's
   *                        older segments were already played: no point decoding them)
   * @param initialKeepSec  duration-based alternative to `initialKeep`: on the first poll, walk back
   *                        from the live edge and keep only enough newest segments to cover this many
   *                        seconds (skipping 30-90 s of unseen pre-playback history regardless of
   *                        whether the channel uses 3.2 s or 6 s segments)
   */
  constructor({ playlistUrl, fetchSegment, onSegment, onError = null, pollMs = PLAYLIST_POLL_MS, initialKeep = 0,
    initialKeepSec = 0, setTimer = (fn, ms) => setInterval(fn, ms), clearTimer = (id) => clearInterval(id),
    fetchText = (url, init) => fetch(url, init), now = Date.now }) {
    this.playlistUrl = playlistUrl;
    this.fetchSegment = fetchSegment;
    this.onSegment = onSegment;
    this.onError = onError;
    this.pollMs = pollMs;
    this.initialKeep = Math.max(0, Math.trunc(Number(initialKeep) || 0));
    this.initialKeepSec = Math.max(0, Number(initialKeepSec) || 0);
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.fetchText = fetchText;
    this.now = now;
    this.seen = new Set();
    this.queue = []; // segments waiting to be downloaded, in playlist order
    this.downloading = false;
    this.timer = null;
    this.failures = 0;
    this.stopped = false;
    this.received = 0;
    this.failed = 0;
  }

  start() {
    if (this.timer) return this;
    this.stopped = false;
    this.poll();
    this.timer = this.setTimer(() => this.poll(), this.pollMs);
    return this;
  }

  stop() {
    this.stopped = true;
    if (this.timer) this.clearTimer(this.timer);
    this.timer = null;
    this.queue = [];
  }

  /**
   * Mark everything the playlist lists right now as already handled, without downloading it. Called
   * when playback resumes after a pause: the segments of the paused stretch belong to speech that
   * has already gone by, so decoding (and translating) them would only burn tokens.
   */
  async skipListed() {
    try {
      const response = await this.fetchText(this.playlistUrl, { cache: "no-store", credentials: "omit" });
      if (!response.ok) return 0;
      const { segments } = parseMediaPlaylist(await response.text(), this.playlistUrl);
      let skipped = 0;
      for (const segment of segments) {
        if (this.seen.has(segment.uri)) continue;
        this.seen.add(segment.uri);
        skipped++;
      }
      return skipped;
    } catch {
      return 0; // no playlist right now: the next poll starts from wherever the live edge is
    }
  }

  async poll() {
    if (this.stopped) return;
    let text;
    try {
      const response = await this.fetchText(this.playlistUrl, { cache: "no-store", credentials: "omit" });
      if (!response.ok) throw new Error("playlist HTTP " + response.status);
      text = await response.text();
      this.failures = 0;
    } catch (error) {
      this.failures++;
      if (this.onError) this.onError(error, { retryInMs: Math.min(30000, 1000 * 2 ** this.failures) });
      return; // the next poll tries again; the playlist is not lost by one failed request
    }
    const firstPoll = this.seen.size === 0;
    const { sequence, segments } = parseMediaPlaylist(text, this.playlistUrl);
    let skipOld = 0;
    if (firstPoll && segments.length > 1) {
      if (this.initialKeepSec > 0) {
        let keptSec = 0;
        let keepCount = 0;
        for (let i = segments.length - 1; i >= 0; i--) {
          keepCount++;
          keptSec += Number(segments[i].durationSec) || 3.2;
          if (keptSec >= this.initialKeepSec) break;
        }
        skipOld = Math.max(0, segments.length - keepCount);
      } else if (this.initialKeep > 0 && segments.length > this.initialKeep) {
        skipOld = segments.length - this.initialKeep;
      }
    }
    segments.forEach((segment, index) => {
      if (this.seen.has(segment.uri)) return;
      this.seen.add(segment.uri);
      if (index < skipOld) return; // older than the join window: already played, never downloaded
      this.queue.push({
        uri: segment.uri,
        durationSec: segment.durationSec || 3.2,
        segmentSeq: segmentNumber(segment.uri) ?? (sequence + index),
        discontinuity: segment.discontinuity || 0,
        listedAtMs: this.now(),
      });
    });
    if (this.seen.size > 600) {
      // keep the set small over hours of viewing: the playlist window is 9 segments long
      const recent = segments.map((segment) => segment.uri);
      this.seen = new Set(recent);
    }
    this.drain();
  }

  async drain() {
    if (this.downloading || this.stopped) return;
    this.downloading = true;
    try {
      while (this.queue.length && !this.stopped) {
        const segment = this.queue.shift();
        try {
          const data = await this.fetchSegment(segment.uri);
          this.received++;
          if (!this.stopped) this.onSegment(segment, data);
        } catch (error) {
          // One segment lost is one segment lost: the next ones continue the caption stream.
          this.failed++;
          if (this.onError) this.onError(error, { segment });
        }
      }
    } finally {
      this.downloading = false;
    }
  }
}

/** True for the URL of a video rendition of the player's own MediaTailor session. */
export const isLiveVideoPlaylist = (url) => VIDEO_VARIANT.test(String(url || "")) && /mediatailor\./i.test(String(url || ""));
