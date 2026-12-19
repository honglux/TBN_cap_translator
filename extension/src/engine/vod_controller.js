// Subtitles of an on-demand (VOD) episode (research R20, data-model.md §15). The whole caption track
// of an episode exists up front, so nothing here polls, anchors or paces: the player's own position is
// the timeline. What this module does instead of the live pipeline:
//   * reads the episode's English WebVTT once — one sidecar file, or the 60 s chunks of a WebVTT
//     playlist, each fetched the first time the picture comes near it;
//   * pre-translates a rolling window around the playback position: small quick batches right after
//     a start or a seek, larger sentence-aligned batches once it is ahead — one batch in flight at a
//     time, nothing sent for the stretch nobody is watching;
//   * keeps every translation of the episode in memory, so rewinding and watching a passage again
//     costs no tokens at all;
//   * answers "what is on screen right now" from the position alone.
// It owns no DOM and no port: the page script feeds it positions and translations (FR-027).
import { parseVttSegment } from "../decoder/vtt_parser.js";
import { endsSentence, MAX_SCRIPTURE_HINTS } from "./coalescing_queue.js";
import { joinZhFragments } from "./pacing_engine.js";

/** How far ahead of the picture cues are pre-translated (data-model.md §15: 30..180). */
export const VOD_LOOKAHEAD_SEC = 75;
/** Batch size while subtitles are needed soon (a start or a seek just happened). */
export const VOD_LEAD_BATCH_CUES = 6;
/** Batch size once the near future is translated or already on its way. */
export const VOD_STEADY_BATCH_CUES = 12;
/** A position step larger than this (or a reported seek) is a jump, not playback. */
export const VOD_SEEK_JUMP_SEC = 4;
/** How far behind the position a cue still counts: it may be on screen right now. */
export const VOD_BACKWARD_GRACE_MS = 3000;

const LOOKAHEAD_MIN_SEC = 30;
const LOOKAHEAD_MAX_SEC = 180;
/** No cue is shorter than this (data-model.md §15: endMs >= startMs + 1500). */
const MIN_CUE_MS = 1500;
/** CaptionCue.segmentDurationSec is validated as > 0 and <= 30 (the range of a live segment). */
const MAX_SEGMENT_SEC = 30;
/** Untranslated cues starting within this far ahead call for the quick small batches. */
const URGENT_AHEAD_MS = 15000;
/** A `.webvtt` chunk is fetched this long before the window reaches it. */
const CHUNK_PRELOAD_MS = 5000;
const CHUNK_MAX_ATTEMPTS = 2;
const CHUNK_RETRY_MS = 15000;
/** A track that could not be read is asked for again after this long. */
const LOAD_RETRY_MS = 15000;
/**
 * How long a cue may run past its chunk's cut (it is then listed by the next chunk as well). Also
 * the slack inside which a chunk's cue times are judged against the chunk's own range.
 */
const CLOCK_LEAD_MS = 10000;
/** A cue the host omits this many times is left alone for the rest of the episode. */
const MAX_ATTEMPTS = 2;
/** A line lingers this long into the silence after it, unless the next line starts sooner. */
const GAP_TAIL_MS = 700;
/** A line that arrived after its own start still gets this long on screen, so it does not flash. */
const LATE_HOLD_MS = 1200;
/**
 * A reported seek that moved less than this only confirms the jump already handled: the player
 * reports a seek twice (when it starts, with the target, and when it lands).
 */
const SEEK_CONFIRM_MS = 2500;
/** How far a cue may start before the window for the index lookup to reach back. */
const INDEX_REACH_BACK_MS = 60000;
const INDEX_REACH_BACK_CUES = 64;

// Display-layer merging: the same limits as the live pacing engine's mergeReadyFollowers().
const SENTENCE_END = /[。！？!?…][”’」』"')\]]*$/;
const MERGE_LOOKAHEAD_MS = 6000;
const MERGE_MAX_GAP_MS = 8000;
const MERGE_MAX_CUES = 3;
const FILTERED_PLACEHOLDER = "无法翻译";
/** Two-row roll-up cannot afford 38-character merged blocks (they wrap into four visual lines). */
const ROLLUP_MERGE_CAP = 26;

const pad = (number, width = 4) => String(number).padStart(width, "0");
const isFiltered = (text) => String(text || "").trim() === FILTERED_PLACEHOLDER;
const singleLine = (text) => String(text || "").replace(/\s*\n\s*/g, " ").trim();

/** Controllers made so far: batch ids must stay apart from one episode to the next (see idNonce). */
let CONTROLLERS = 0;

/** A pause between two cues of a batch counts towards its covered speech only up to this. */
const GAP_CAP_SEC = 8;
/** No batch reports more covered speech than this, whatever a malformed track says. */
const COVERED_SPEECH_CAP_SEC = 600;

/**
 * Speech a batch covers, in seconds. An on-demand track states how long every cue is on screen, so
 * each cue counts with its own time (the live figure, for CEA-608, can only count the gaps), plus
 * the pauses between the cues, each capped.
 */
export function vodCoveredSpeechSec(cues) {
  let seconds = 0;
  for (let n = 0; n < cues.length; n++) {
    const cue = cues[n];
    const durationSec = Math.min(MAX_SEGMENT_SEC, Math.max(0, (cue.endMs - cue.startMs) / 1000));
    seconds += durationSec;
    if (n > 0) seconds += Math.min(GAP_CAP_SEC, Math.max(0, (cue.startMs - cues[n - 1].endMs) / 1000));
  }
  return Math.round(Math.min(COVERED_SPEECH_CAP_SEC, seconds) * 100) / 100;
}

/** First index in a list sorted by `key` whose key is >= target. */
function lowerBound(list, target, key) {
  let low = 0;
  let high = list.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (key(list[middle]) < target) low = middle + 1;
    else high = middle;
  }
  return low;
}

/** Put a cue at its time on the episode, in the shape every CaptionCue of the extension has. */
function timeCue(cue, startMs, endMs) {
  cue.startMs = startMs;
  cue.endMs = endMs;
  cue.pts90k = Math.round(startMs * 90);
  cue.segmentDurationSec = Math.min(MAX_SEGMENT_SEC, Math.max(0.001, Math.round((endMs - startMs) / 10) / 100));
  return cue;
}

/** One VodCaptionCue (data-model.md §15). */
function makeCue(item, cueId, segmentSeq, capturedAtMs) {
  return timeCue({
    cueId,
    startMs: item.startMs,
    endMs: item.endMs,
    pts90k: 0,
    rawText: item.rawText,
    normalizedText: item.normalizedText,
    segmentDurationSec: 0,
    segmentSeq,
    capturedAtMs,
    sourceKind: "vod-vtt",
  }, item.startMs, item.endMs);
}

/**
 * A whole-episode WebVTT sidecar → the episode's caption timeline.
 * Cues come back in chronological order, numbered `cueId = 1..N`; a cue with no length of its own is
 * held to 1.5 s; the same line stated twice over overlapping time is kept once (two different lines
 * that overlap are both real and both stay).
 */
export function parseVodVtt(text, { now = Date.now } = {}) {
  const parsed = parseVttSegment(text);
  const stamped = Number(now());
  const capturedAtMs = Number.isFinite(stamped) && stamped > 0 ? stamped : Date.now();
  // Stable for equal starts, where most engines then order by end time.
  const items = parsed.cues.slice().sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
  const cues = [];
  const keptByText = new Map(); // normalizedText -> the cues already kept with that text
  let duplicates = 0;
  let lengthened = 0;
  for (const item of items) {
    const startMs = item.startMs;
    const endMs = Math.max(item.endMs, startMs + MIN_CUE_MS);
    if (endMs !== item.endMs) lengthened++;
    const sameText = keptByText.get(item.normalizedText);
    if (sameText && sameText.some((cue) => cue.startMs < endMs && startMs < cue.endMs)) {
      duplicates++;
      continue;
    }
    const cue = makeCue({ ...item, startMs, endMs }, cues.length + 1, 0, capturedAtMs);
    cues.push(cue);
    if (sameText) sameText.push(cue);
    else keptByText.set(item.normalizedText, [cue]);
  }
  return { cues, duplicates, lengthened };
}

/**
 * A WebVTT media playlist → its chunks with the time range each one covers: `#EXTINF` durations add
 * up from zero, so a chunk's range is known before it is ever fetched. Segment URIs are resolved
 * against `baseUrl`.
 */
export function parseVodHlsPlaylist(text, baseUrl = "") {
  const chunks = [];
  let cursorMs = 0;
  let pendingSec = null;
  let isVod = false;
  const resolve = (uri) => {
    if (!baseUrl) return uri;
    try {
      return new URL(uri, baseUrl).href;
    } catch {
      return uri;
    }
  };
  for (const raw of String(text || "").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (line.startsWith("#EXTINF:")) {
      pendingSec = Number(line.slice("#EXTINF:".length).split(",")[0]) || 0;
      continue;
    }
    if (line.startsWith("#EXT-X-PLAYLIST-TYPE:")) {
      isVod = /VOD/i.test(line.slice("#EXT-X-PLAYLIST-TYPE:".length));
      continue;
    }
    if (line.startsWith("#")) continue; // an initialization segment (#EXT-X-MAP) carries no cues
    if (!/\.(?:web)?vtt(?:\?|$)/i.test(line)) {
      pendingSec = null; // some other rendition's segment: its duration is not on the caption timeline
      continue;
    }
    const durationMs = Math.max(0, Math.round((pendingSec || 0) * 1000));
    chunks.push({
      index: chunks.length,
      uri: resolve(line),
      startMs: cursorMs,
      endMs: cursorMs + durationMs,
      durationSec: durationMs / 1000,
    });
    cursorMs += durationMs;
    pendingSec = null;
  }
  return { chunks, totalMs: cursorMs, isVod };
}

export class VodController {
  /**
   * @param mediaKey     what identifies the episode (its mediaId, or series + episode): a new one
   *                     means a new controller, so nothing of the old episode can leak across
   * @param trackUrl     the sidecar `.vtt`, or the `.webvtt.m3u8` playlist
   * @param trackKind    "vod-vtt" | "vod-vtt-hls"
   * @param fetchText    async (url, init) => Response, injectable for the tests
   * @param onDispatch   called with the TranslationBatch when one is ready to go out
   * @param onSeek       called with { backward, fromMs, toMs } the moment a jump is seen
   */
  constructor({
    mediaKey, trackUrl, trackKind, fetchText = (url, init) => fetch(url, init), now = Date.now,
    lookaheadSec = VOD_LOOKAHEAD_SEC, maxBatchCues = 15, bibleLookupMode = "agent-only", hintLookup = null,
    minHoldMs = 2000, displayMergeEnabled = true, displayMergeMaxChars = 38, displayMergeShortThreshold = 10,
    subtitleLayoutMode = "rollup", onDispatch = null, onSeek = null,
  } = {}) {
    if (!mediaKey || typeof mediaKey !== "string") throw new TypeError("VodController needs the episode's mediaKey");
    if (!trackUrl || typeof trackUrl !== "string") throw new TypeError("VodController needs the caption track URL");
    this.mediaKey = mediaKey;
    this.trackUrl = trackUrl;
    this.trackKind = trackKind === "vod-vtt-hls" ? "vod-vtt-hls" : "vod-vtt";
    this.fetchText = fetchText;
    this.now = now;
    this.onDispatch = onDispatch;
    this.onSeek = onSeek;
    this.sessionId = "";
    this.configure({
      lookaheadSec, maxBatchCues, bibleLookupMode, hintLookup, minHoldMs,
      displayMergeEnabled, displayMergeMaxChars, displayMergeShortThreshold, subtitleLayoutMode,
    });

    this.cues = []; // VodCaptionCue[], by startMs
    this.cueById = new Map();
    this.cueKeys = new Set(); // "startMs|normalizedText": a cue listed by two chunks is one cue
    this.nextCueId = 1;
    this.translatedByCueId = new Map(); // cueId -> the span (entry) it belongs to, shared by its cues
    this.entries = []; // the distinct spans, by startMs
    this.blocks = []; // what is actually shown: entries after display-layer merging
    this.blocksDirty = true;
    this.attempts = new Map(); // cueId -> how many batches asked for it
    this.givenUp = new Set();
    this.batches = new Map();
    this.activeBatchId = null;
    this.batchCounter = 0;
    // Batch ids carry a token of this controller: a late cue of the previous episode names a batch
    // that no controller of this episode has ever issued, even when both counted from 0001.
    this.idNonce = (Number(now()) || 0).toString(36).slice(-4) + (++CONTROLLERS % 1296).toString(36).padStart(2, "0");
    this.forceLead = true; // the first batch after a start or a seek is a quick small one
    this.lastPositionMs = null;
    this.playing = false;
    this.adPlaying = false;
    this.chunks = []; // { index, uri, startMs, endMs, durationSec, state, attempts, failedAtMs }
    this.chunkCues = []; // { chunk, localOffsetMs, items } of every chunk read, in the order read
    this.clockMode = null; // null until a chunk told: "relative" | "absolute" (see detectClock)
    this.chunkChain = null;
    this.chunkActive = false;
    this.loading = null;
    this.loadState = "idle"; // idle | loading | ready | failed
    this.failedAtMs = 0;
    this.seekCount = 0;
    this.destroyed = false;
  }

  /** Settings of the active preset and the display (a preset switch applies to what comes next). */
  configure({
    lookaheadSec, maxBatchCues, bibleLookupMode, hintLookup, minHoldMs,
    displayMergeEnabled, displayMergeMaxChars, displayMergeShortThreshold, subtitleLayoutMode,
  } = {}) {
    if (lookaheadSec !== undefined) {
      const seconds = Number(lookaheadSec);
      this.lookaheadSec = Number.isFinite(seconds) ? Math.min(LOOKAHEAD_MAX_SEC, Math.max(LOOKAHEAD_MIN_SEC, seconds)) : VOD_LOOKAHEAD_SEC;
    } else if (this.lookaheadSec === undefined) this.lookaheadSec = VOD_LOOKAHEAD_SEC;
    if (maxBatchCues !== undefined) this.maxBatchCues = Math.max(1, Math.trunc(Number(maxBatchCues)) || 15);
    else if (this.maxBatchCues === undefined) this.maxBatchCues = 15;
    if (bibleLookupMode !== undefined) this.bibleLookupMode = bibleLookupMode;
    else if (this.bibleLookupMode === undefined) this.bibleLookupMode = "agent-only";
    if (hintLookup !== undefined) this.hintLookup = hintLookup;
    else if (this.hintLookup === undefined) this.hintLookup = null;
    if (minHoldMs !== undefined) this.minHoldMs = Math.max(0, Number(minHoldMs) || 0);
    else if (this.minHoldMs === undefined) this.minHoldMs = 2000;
    if (displayMergeEnabled !== undefined) this.displayMergeEnabled = displayMergeEnabled !== false;
    else if (this.displayMergeEnabled === undefined) this.displayMergeEnabled = true;
    if (displayMergeMaxChars !== undefined) this.displayMergeMaxChars = Math.max(16, Number(displayMergeMaxChars) || 38);
    else if (this.displayMergeMaxChars === undefined) this.displayMergeMaxChars = 38;
    if (displayMergeShortThreshold !== undefined) this.displayMergeShortThreshold = Math.max(4, Number(displayMergeShortThreshold) || 10);
    else if (this.displayMergeShortThreshold === undefined) this.displayMergeShortThreshold = 10;
    if (subtitleLayoutMode !== undefined) this.subtitleLayoutMode = subtitleLayoutMode === "popon" ? "popon" : "rollup";
    else if (this.subtitleLayoutMode === undefined) this.subtitleLayoutMode = "rollup";
    this.blocksDirty = true;
  }

  setSession(sessionId) {
    this.sessionId = sessionId || "";
  }

  // ---------- loading the track ----------

  /**
   * Read the track: the whole sidecar, or the chunk table of a playlist (its chunks follow as the
   * picture approaches). Resolves to { ok, reason, cues }; `reason` is "" or one of
   * "empty-track" | "track-unreachable" | "playlist-unreachable". Never throws. A track that could
   * not be read is tried again by update() after a while, so one lost request costs no episode.
   */
  load() {
    if (this.loadState === "ready") return Promise.resolve(this.loadResult);
    if (this.loading) return this.loading;
    this.loadState = "loading";
    this.loading = this.loadOnce().then((result) => {
      this.loadResult = result;
      this.loadState = result.ok ? "ready" : "failed";
      this.failedAtMs = result.ok ? 0 : this.now();
      this.loading = null;
      return result;
    });
    return this.loading;
  }

  async loadOnce() {
    const text = await this.fetchTrack(this.trackUrl);
    if (this.destroyed) return { ok: false, reason: "track-unreachable", cues: 0 };
    if (text === null) {
      return { ok: false, reason: this.trackKind === "vod-vtt" ? "track-unreachable" : "playlist-unreachable", cues: 0 };
    }
    if (this.trackKind === "vod-vtt") {
      const { cues } = parseVodVtt(text, { now: this.now });
      this.ingest(cues);
      this.afterCuesAdded();
      return { ok: true, reason: cues.length ? "" : "empty-track", cues: cues.length };
    }
    const { chunks } = parseVodHlsPlaylist(text, this.trackUrl);
    this.chunks = chunks.map((chunk) => ({ ...chunk, state: "unloaded", attempts: 0, failedAtMs: 0 }));
    if (this.chunks.length) this.loadChunks();
    return { ok: true, reason: this.chunks.length ? "" : "empty-track", cues: 0 };
  }

  /** The text of one URL, or null when it cannot be had. */
  async fetchTrack(url) {
    try {
      const response = await this.fetchText(url, { cache: "default", credentials: "omit" });
      if (!response || !response.ok) return null;
      const text = await response.text();
      return typeof text === "string" ? text : null;
    } catch {
      return null;
    }
  }

  /** The sidecar's cues become the timeline, numbered 1..N in time order. */
  ingest(cues) {
    this.cues = cues;
    this.cueById.clear();
    this.cueKeys.clear();
    for (const cue of cues) {
      this.cueById.set(cue.cueId, cue);
      this.cueKeys.add(cue.startMs + "|" + cue.normalizedText);
    }
    this.nextCueId = cues.length + 1;
  }

  /** The first chunk the window needs that nobody has read yet (each chunk is fetched at most twice). */
  nextChunkToLoad() {
    if (!this.chunks.length || this.lastPositionMs === null) return null;
    const from = this.lastPositionMs - CHUNK_PRELOAD_MS;
    const to = this.lastPositionMs + this.lookaheadSec * 1000;
    const nowMs = this.now();
    for (const chunk of this.chunks) {
      if (chunk.endMs < from) continue; // already behind the picture: never fetched for its own sake
      if (chunk.startMs > to) break;
      if (chunk.state !== "unloaded") continue;
      if (chunk.failedAtMs && nowMs - chunk.failedAtMs < CHUNK_RETRY_MS) continue;
      return chunk;
    }
    return null;
  }

  /** Read the chunks the window needs, one at a time, in the order the picture reaches them. */
  loadChunks() {
    if (this.chunkActive) return this.chunkChain;
    this.chunkActive = true;
    const run = this.drainChunks().finally(() => {
      if (this.chunkChain === run) this.chunkChain = null;
    });
    this.chunkChain = run;
    return run;
  }

  async drainChunks() {
    try {
      while (!this.destroyed) {
        const chunk = this.nextChunkToLoad();
        if (!chunk) return;
        chunk.state = "loading";
        const text = await this.fetchTrack(chunk.uri);
        if (this.destroyed) return;
        if (text === null) {
          chunk.attempts++;
          chunk.failedAtMs = this.now();
          chunk.state = chunk.attempts >= CHUNK_MAX_ATTEMPTS ? "failed" : "unloaded";
          continue;
        }
        chunk.state = "loaded";
        this.mergeChunk(text, chunk);
        this.afterCuesAdded();
      }
    } finally {
      // Right away when nothing was due (the loop ends before its first await): the next position
      // must be able to start the next round, not wait for a promise that is already over.
      this.chunkActive = false;
    }
  }

  /**
   * One 60 s chunk joins the timeline. The cues of every chunk read so far are laid out again from
   * their own times, because where a chunk's times count from is only certain once an informative
   * chunk has been read (see detectClock). A cue that straddles a cut is listed by both chunks and
   * kept once. Cue ids never change, so whatever was translated already stays translated.
   */
  mergeChunk(text, chunk) {
    const parsed = parseVttSegment(text);
    this.chunkCues.push({ chunk, localOffsetMs: parsed.localOffsetMs, items: parsed.cues });
    this.detectClock(chunk, parsed);
    const added = this.rebuildTimeline();
    this.refreshEntries();
    return added;
  }

  /**
   * Two kinds of chunk files exist: cues counted from the chunk's own start (`X-TIMESTAMP-MAP`
   * LOCAL is 00:00:00.000), and cues on the episode's own clock. The first is assumed until a chunk
   * says otherwise: a cue time past what anything inside the chunk could reach is on the episode's
   * clock for sure, and a chunk lying wholly beyond that reach tells the two apart cleanly — on the
   * episode's clock its cues fall inside the chunk's own range, otherwise nowhere near it.
   */
  detectClock(chunk, parsed) {
    if (this.clockMode !== null || !parsed.cues.length) return;
    const durationMs = chunk.endMs - chunk.startMs;
    const beyond = parsed.cues.some((item) => item.startMs > durationMs + CLOCK_LEAD_MS);
    if (beyond) {
      this.clockMode = "absolute";
      return;
    }
    if (chunk.startMs - CLOCK_LEAD_MS <= durationMs + CLOCK_LEAD_MS) return;
    let onEpisodeClock = 0;
    for (const item of parsed.cues) {
      if (item.startMs >= chunk.startMs - CLOCK_LEAD_MS && item.startMs <= chunk.endMs + CLOCK_LEAD_MS) onEpisodeClock++;
    }
    this.clockMode = onEpisodeClock * 2 >= parsed.cues.length ? "absolute" : "relative";
  }

  /** Where a cue of a chunk sits on the episode, under the clock its chunks turned out to use. */
  placeCue(item, stored) {
    if (this.clockMode === "absolute") return { startMs: item.startMs, endMs: item.endMs };
    // Counted from the chunk's own start. (When a file states the episode's clock but repeats the
    // chunk's start as LOCAL, subtracting that start lands on the same point.)
    return {
      startMs: stored.chunk.startMs + item.startMs - stored.localOffsetMs,
      endMs: stored.chunk.startMs + item.endMs - stored.localOffsetMs,
    };
  }

  /** Lay out every cue of every chunk read so far. Returns how many cues are new since last time. */
  rebuildTimeline() {
    const cues = [];
    const keys = new Set(); // "startMs|normalizedText": a cue listed by two chunks is one cue
    const capturedAtMs = this.now();
    let added = 0;
    for (const stored of this.chunkCues) {
      for (const item of stored.items) {
        const placed = this.placeCue(item, stored);
        const startMs = placed.startMs;
        const endMs = Math.max(placed.endMs, startMs + MIN_CUE_MS);
        const key = startMs + "|" + item.normalizedText;
        if (keys.has(key)) continue;
        keys.add(key);
        if (item.cueId === undefined) {
          item.cueId = this.nextCueId++;
          added++;
        }
        let cue = this.cueById.get(item.cueId);
        if (!cue) {
          cue = {
            cueId: item.cueId,
            rawText: item.rawText,
            normalizedText: item.normalizedText,
            segmentSeq: stored.chunk.index,
            capturedAtMs,
            sourceKind: "vod-vtt",
          };
          this.cueById.set(item.cueId, cue);
        }
        cues.push(timeCue(cue, startMs, endMs));
      }
    }
    // Chunks need not arrive in time order (a seek back to one never read before).
    cues.sort((a, b) => a.startMs - b.startMs || a.cueId - b.cueId);
    this.cues = cues;
    this.cueKeys = keys;
    return added;
  }

  /** The cues were laid out again: the cached spans follow theirs. */
  refreshEntries() {
    for (const entry of new Set(this.translatedByCueId.values())) {
      const cues = entry.coveredCueIds.map((cueId) => this.cueById.get(cueId)).filter(Boolean);
      if (!cues.length) continue;
      entry.startMs = Math.min(...cues.map((cue) => cue.startMs));
      entry.endMs = Math.max(...cues.map((cue) => cue.endMs));
    }
    this.blocksDirty = true;
  }

  afterCuesAdded() {
    this.maybeDispatch();
  }

  // ---------- positions, seeks ----------

  /**
   * The player reported where it is. Drives everything: seek detection, chunk loading, the next batch.
   * `seeked` is the player's own word that it jumped; a step larger than VOD_SEEK_JUMP_SEC says the
   * same without it. Returns the seek that was seen, or null.
   */
  update(positionMs, { playing, adPlaying = false, seeked = false } = {}) {
    if (this.destroyed) return null;
    if (playing !== undefined) this.playing = Boolean(playing);
    if (adPlaying) {
      // The player reports the ad's own clock during a break: none of it is the episode's position.
      this.adPlaying = true;
      return null;
    }
    if (this.adPlaying) {
      // The break is over: the next position is taken at face value, not mistaken for a jump back.
      this.adPlaying = false;
      this.lastPositionMs = null;
    }
    if (!Number.isFinite(positionMs) || positionMs < 0) return null;
    const previous = this.lastPositionMs;
    const delta = previous === null ? 0 : positionMs - previous;
    const jumped = previous !== null && Math.abs(delta) > VOD_SEEK_JUMP_SEC * 1000;
    const seek = previous !== null && (jumped || (seeked && Math.abs(delta) > SEEK_CONFIRM_MS));
    this.lastPositionMs = positionMs;
    if (this.loadState === "failed" && this.now() - this.failedAtMs >= LOAD_RETRY_MS) this.load();
    if (this.trackKind === "vod-vtt-hls" && this.loadState === "ready") this.loadChunks();
    if (!seek) {
      this.maybeDispatch();
      return null;
    }
    // Out of the old window: nothing queued for it goes out any more, and what is on screen goes.
    this.seekCount++;
    this.forceLead = true;
    const info = { backward: delta < 0, fromMs: previous, toMs: positionMs };
    if (this.onSeek) this.onSeek(info);
    this.maybeDispatch();
    return info;
  }

  /** Cues that touch the rolling window `[position - 3 s, position + lookahead]`, in time order. */
  windowCues(positionMs) {
    const from = positionMs - VOD_BACKWARD_GRACE_MS;
    const to = positionMs + this.lookaheadSec * 1000;
    const cues = this.cues;
    let start = lowerBound(cues, from, (cue) => cue.startMs);
    // Cues that began earlier and are still on screen inside the window.
    let back = start;
    while (back > 0 && start - back < INDEX_REACH_BACK_CUES) {
      const cue = cues[back - 1];
      if (cue.endMs < from || cue.startMs < from - INDEX_REACH_BACK_MS) break;
      back--;
    }
    const out = [];
    for (let n = back; n < cues.length && cues[n].startMs <= to; n++) {
      if (cues[n].endMs >= from) out.push(cues[n]);
    }
    return out;
  }

  // ---------- batches ----------

  /**
   * Send the next batch if one is due: something untranslated sits in the window, no batch is in
   * flight, the picture is playing and no ad is on. There is no waiting timer — a batch leaves the
   * moment the conditions hold. Returns the batch, or null.
   */
  maybeDispatch() {
    if (this.destroyed || this.activeBatchId || !this.playing || this.adPlaying) return null;
    if (this.lastPositionMs === null || !this.cues.length) return null;
    const positionMs = this.lastPositionMs;
    const pending = this.windowCues(positionMs)
      .filter((cue) => !this.translatedByCueId.has(cue.cueId) && !this.givenUp.has(cue.cueId));
    if (!pending.length) return null;
    // Small quick batches while a subtitle is needed within the next 15 s (or right after a seek);
    // larger ones once the near future is translated or already on its way.
    const urgent = this.forceLead || pending.some((cue) => cue.startMs <= positionMs + URGENT_AHEAD_MS && cue.endMs >= positionMs);
    const steadySize = Math.min(VOD_STEADY_BATCH_CUES, this.maxBatchCues);
    // Nothing is needed soon and the window has not filled up yet: let more of the episode come into
    // it rather than paying a turn for a cue or two. (There is no timer: the next position starts this
    // check again, and the batch leaves the moment the count is reached.)
    if (!urgent && pending.length < steadySize) return null;
    const cap = urgent ? Math.min(VOD_LEAD_BATCH_CUES, this.maxBatchCues) : steadySize;
    return this.dispatch(pending.slice(0, this.snapCount(pending, cap)));
  }

  /**
   * How many of `pending` to send: `cap`, moved up to two cues either way to end on a line that ends
   * a sentence, so the model gets whole sentences and never a half of one at the batch's end.
   */
  snapCount(pending, cap) {
    for (const offset of [0, -1, 1, -2, 2]) {
      const count = cap + offset;
      if (count < 1 || count > pending.length || count > this.maxBatchCues) continue;
      if (count === pending.length || endsSentence(pending[count - 1].rawText)) return count;
    }
    return Math.min(cap, pending.length);
  }

  dispatch(cues) {
    this.forceLead = false;
    const batchId = "vod-" + this.idNonce + "-" + pad(++this.batchCounter);
    const batch = {
      batchId,
      sessionId: this.sessionId,
      cueIds: cues.map((cue) => cue.cueId),
      cues,
      // The speech the batch covers: the cues' own time plus the pauses between them (capped).
      coveredSpeechSec: vodCoveredSpeechSec(cues),
      scriptureHints: this.bibleLookupMode === "hybrid" && this.hintLookup ? this.hintLookup(cues).slice(0, MAX_SCRIPTURE_HINTS) : [],
      status: "dispatched",
      retryCount: 0,
      dispatchedAtMs: this.now(),
      completedAtMs: null,
    };
    this.batches.set(batchId, batch);
    this.activeBatchId = batchId;
    for (const cue of cues) this.attempts.set(cue.cueId, (this.attempts.get(cue.cueId) || 0) + 1);
    if (this.onDispatch) this.onDispatch(batch);
    return batch;
  }

  /**
   * One translated cue arrived. Only the batch in flight may deliver: a cue still streaming for an
   * earlier batch — of this episode or, after a switch, of the previous one — is dropped. A merged
   * line (`coveredCueIds`) becomes one span all of its cues point to. Returns whether it was kept.
   */
  onTranslated(message) {
    const translated = message && message.translatedCue;
    if (!translated || typeof translated !== "object") return false;
    const batchId = message.batchId;
    if (batchId !== undefined && batchId !== null && batchId !== "" && batchId !== this.activeBatchId) return false;
    if (translated.parseStatus === "missing") return false;
    const zhText = String(translated.zhText || "").trim();
    const first = Number(translated.cueId);
    if (!zhText || !this.cueById.has(first)) return false;
    const covered = Array.isArray(translated.coveredCueIds) && translated.coveredCueIds.length
      ? translated.coveredCueIds.map(Number) : [first];
    const cues = [];
    for (const id of covered) {
      const cue = this.cueById.get(id);
      if (!cue) return false; // not a cue of this episode
      if (!cues.includes(cue)) cues.push(cue);
    }
    cues.sort((a, b) => a.cueId - b.cueId);
    const stamped = Number(translated.readyAtMs);
    const entry = {
      cueId: cues[0].cueId,
      coveredCueIds: cues.map((cue) => cue.cueId),
      startMs: Math.min(...cues.map((cue) => cue.startMs)),
      endMs: Math.max(...cues.map((cue) => cue.endMs)),
      zhText,
      // Bilingual mode shows all the English a merged line stands for.
      enText: cues.length > 1 ? cues.map((cue) => singleLine(cue.rawText)).join(" / ") : cues[0].rawText,
      parseStatus: translated.parseStatus || "ok",
      readyAtMs: Number.isFinite(stamped) && stamped > 0 ? stamped : this.now(),
      readyAtPosMs: this.lastPositionMs, // after its own start → the line arrived late
    };
    for (const cue of cues) this.translatedByCueId.set(cue.cueId, entry);
    this.blocksDirty = true;
    return true;
  }

  /**
   * The turn of `batchId` is over. Cues it left out are not asked for again from that batch: they go
   * out once more if they are still in the window, and a cue omitted twice is left alone for good —
   * a host that keeps dropping a line never gets asked forever. Sends the next batch if one is due.
   */
  batchFinished(batchId, status = "completed") {
    const batch = this.batches.get(batchId);
    if (batch) {
      batch.status = status;
      batch.completedAtMs = this.now();
      if (this.activeBatchId === batchId) this.activeBatchId = null;
      for (const cue of batch.cues) {
        if (this.translatedByCueId.has(cue.cueId)) continue;
        if ((this.attempts.get(cue.cueId) || 0) >= MAX_ATTEMPTS) this.givenUp.add(cue.cueId);
      }
    }
    return this.maybeDispatch();
  }

  // ---------- what is on screen ----------

  /** The distinct translated spans, in time order (the cache maps each cue to one of them). */
  syncEntries() {
    if (!this.blocksDirty) return;
    this.entries = [...new Set(this.translatedByCueId.values())].sort((a, b) => a.startMs - b.startMs || a.cueId - b.cueId);
    this.blocks = this.buildBlocks(this.entries);
    this.blocksDirty = false;
  }

  /**
   * Display-layer merging, as the live pacing engine does it: a line that is unfinished or very
   * short joins the already-translated line right behind it (up to three cues), so a short tail does
   * not flash alone. Never across a long pause, never with a filtered "无法翻译", and within the
   * layout's character cap. Each block is shown from its first to its last cue.
   */
  buildBlocks(entries) {
    const blocks = [];
    let block = null;
    const cap = this.subtitleLayoutMode === "rollup" ? Math.min(this.displayMergeMaxChars, ROLLUP_MERGE_CAP) : this.displayMergeMaxChars;
    for (const entry of entries) {
      let joined = null;
      if (block && this.displayMergeEnabled && block.members.length < MERGE_MAX_CUES
        && !isFiltered(block.zhText) && !isFiltered(entry.zhText)
        && entry.startMs - block.startMs <= MERGE_LOOKAHEAD_MS
        && entry.startMs - block.endMs <= MERGE_MAX_GAP_MS) {
        const zhText = joinZhFragments(block.zhText, entry.zhText);
        if (zhText.length <= cap) {
          const unfinished = !SENTENCE_END.test(block.zhText.trim());
          const short = block.zhText.length <= this.displayMergeShortThreshold
            || entry.zhText.length <= this.displayMergeShortThreshold;
          if (unfinished || short) joined = zhText;
        }
      }
      if (joined === null) {
        block = {
          cueId: entry.cueId,
          members: [entry],
          coveredCueIds: entry.coveredCueIds.slice(),
          startMs: entry.startMs,
          endMs: entry.endMs,
          zhText: entry.zhText,
          enText: entry.enText,
          readyAtMs: entry.readyAtMs,
          readyAtPosMs: entry.readyAtPosMs,
        };
        blocks.push(block);
      } else {
        block.members.push(entry);
        block.coveredCueIds.push(...entry.coveredCueIds);
        block.endMs = Math.max(block.endMs, entry.endMs);
        block.zhText = joined;
        block.enText = block.enText && entry.enText ? block.enText + " " + entry.enText : (block.enText || entry.enText);
        // The block is as late as its latest-arriving member.
        if (entry.readyAtMs > block.readyAtMs) {
          block.readyAtMs = entry.readyAtMs;
          block.readyAtPosMs = entry.readyAtPosMs;
        }
      }
    }
    return blocks;
  }

  /** When the block leaves the screen: after its own end and the readable hold floor. */
  displayEnd(block, next, positionMs, nowMs) {
    let end = Math.max(block.endMs, block.startMs + this.minHoldMs);
    if (Number.isFinite(nowMs) && block.readyAtPosMs !== null && block.readyAtPosMs > block.startMs) {
      // It arrived after its own start (a start or a seek just before): still a moment on screen.
      const unseen = LATE_HOLD_MS - (nowMs - block.readyAtMs);
      if (unseen > 0) end = Math.max(end, positionMs + unseen);
    }
    end += GAP_TAIL_MS; // a gentle tail into the silence, so a short gap does not blink
    if (next && next.startMs < end) end = next.startMs; // never over the next line's own start
    return end;
  }

  /**
   * The line on screen at `positionMs`: null during an ad or in a gap, otherwise the block that
   * started last and has not left yet. A paused player keeps reporting the same position, so the
   * line simply stays. `nowMs` is the wall clock, for the hold of a line that arrived late.
   */
  displayAt(positionMs, nowMs, { adPlaying = this.adPlaying } = {}) {
    if (adPlaying || !Number.isFinite(positionMs) || positionMs < 0) return null;
    this.syncEntries();
    const blocks = this.blocks;
    if (!blocks.length) return null;
    const index = lowerBound(blocks, positionMs + 1, (block) => block.startMs) - 1;
    if (index < 0) return null;
    const block = blocks[index];
    if (positionMs >= this.displayEnd(block, blocks[index + 1] || null, positionMs, nowMs)) return null;
    return {
      cueId: block.cueId,
      coveredCueIds: block.coveredCueIds,
      zhText: block.zhText,
      enText: block.enText,
      startMs: block.startMs,
      endMs: block.endMs,
    };
  }

  /** Counts for the HUD. */
  stats() {
    this.syncEntries();
    const positionMs = this.lastPositionMs;
    let pending = 0;
    let translatedAhead = 0;
    let furthestTranslatedMs = null;
    if (positionMs !== null) {
      for (const cue of this.windowCues(positionMs)) {
        if (this.translatedByCueId.has(cue.cueId)) {
          translatedAhead++;
          if (furthestTranslatedMs === null || cue.endMs > furthestTranslatedMs) furthestTranslatedMs = cue.endMs;
        } else if (!this.givenUp.has(cue.cueId)) pending++;
      }
    }
    const active = this.activeBatchId ? this.batches.get(this.activeBatchId) : null;
    return {
      mediaKey: this.mediaKey,
      trackKind: this.trackKind,
      loadState: this.loadState,
      totalCues: this.cues.length,
      translatedCues: this.translatedByCueId.size,
      spans: this.entries.length,
      pending,
      translatedAhead,
      inFlight: active ? active.cueIds.length : 0,
      activeBatchId: this.activeBatchId,
      givenUp: this.givenUp.size,
      // How far ahead of the picture the subtitles are ready, in seconds.
      bufferAheadSec: furthestTranslatedMs === null ? 0 : Math.max(0, (furthestTranslatedMs - positionMs) / 1000),
      lookaheadSec: this.lookaheadSec,
      positionMs,
      playing: this.playing,
      adPlaying: this.adPlaying,
      seekCount: this.seekCount,
      chunksTotal: this.chunks.length,
      chunksLoaded: this.chunks.filter((chunk) => chunk.state === "loaded").length,
    };
  }

  /** Forget the episode: nothing is sent or fetched for it from here on. */
  destroy() {
    this.destroyed = true;
    this.playing = false;
    this.activeBatchId = null;
  }
}
