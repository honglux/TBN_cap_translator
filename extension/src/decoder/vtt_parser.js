// HLS WebVTT subtitle segments (JW FAST channels) turned into caption cues.
//
// A FAST channel's master playlist names a subtitle media playlist (`manifest/sub_1.m3u8`) whose
// segments are 4-second `.vtt` files. Live HLS WebVTT repeats any cue that straddles a segment
// boundary verbatim in both segments, tags cues with inline HTML (`<i>`, `<c.…>`), escapes `>` as
// `&gt;`, and resets its clock to 00:00:00 at every `#EXT-X-DISCONTINUITY` (new episode / ad).
// StreamVttDecoder keeps just enough state to undo all of that: each cue is emitted once, text is
// clean, and pts90k only ever moves forward.
import { normalizeText } from "./cea608_decoder.js";

const MAX_TEXT = 512;
const MAX_SEEN_KEYS = 400;
/** Further back than this (10 s) is not a small jitter: the VTT clock was reset. */
const CLOCK_RESET_90K = 90000 * 10;

/** "HH:MM:SS.mmm" or "MM:SS.mmm" ('.' or ',' before the fraction) → integer milliseconds, else null. */
export function parseVttTimestamp(value) {
  const match = /^(?:(\d{1,3}):)?(\d{1,2}):(\d{1,2})[.,](\d{1,3})$/.exec(String(value ?? "").trim());
  if (!match) return null;
  const hours = match[1] === undefined ? 0 : Number(match[1]);
  const minutes = Number(match[2]);
  const seconds = Number(match[3]);
  if (minutes > 59 || seconds > 59) return null;
  const millis = Number(match[4].padEnd(3, "0").slice(0, 3));
  return ((hours * 60 + minutes) * 60 + seconds) * 1000 + millis;
}

const NAMED_ENTITIES = Object.freeze({
  gt: ">", lt: "<", amp: "&", quot: "\"", apos: "'", nbsp: " ",
});

/** Decode the HTML entities a caption track uses; unknown names are left as written. One pass only. */
function decodeEntities(text) {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]*);/g, (whole, body) => {
    if (body[0] === "#") {
      const code = body[1] === "x" || body[1] === "X"
        ? parseInt(body.slice(2), 16) : parseInt(body.slice(1), 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return whole;
      try {
        return String.fromCodePoint(code);
      } catch {
        return whole;
      }
    }
    const named = NAMED_ENTITIES[body.toLowerCase()];
    return named === undefined ? whole : named;
  });
}

/** Strip inline WebVTT/HTML tags, decode entities, trim lines, drop blank lines, join with "\n". */
export function cleanVttText(rawLines) {
  const lines = Array.isArray(rawLines) ? rawLines : String(rawLines ?? "").split(/\r?\n/);
  const out = [];
  for (const raw of lines) {
    const text = decodeEntities(String(raw ?? "").replace(/<[^>]*>/g, "")).trim();
    if (text) out.push(text);
  }
  return out.join("\n");
}

/**
 * Parse one WebVTT segment. Returns { localOffsetMs, mpegtsOffset90k, cues: [{ startMs, endMs,
 * rawText, normalizedText }] }. Cue settings after the timings (`line:79% align:start`) are ignored.
 */
export function parseVttSegment(text) {
  const source = String(text ?? "").replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
  let localOffsetMs = 0;
  let mpegtsOffset90k = 0;
  const mapMatch = /X-TIMESTAMP-MAP\s*=\s*LOCAL:([^,\s]+)\s*,\s*MPEGTS:(\d+)/i.exec(source);
  if (mapMatch) {
    const local = parseVttTimestamp(mapMatch[1]);
    if (local !== null) localOffsetMs = local;
    mpegtsOffset90k = Number(mapMatch[2]) || 0;
  }

  const cues = [];
  for (const block of source.split(/\n{2,}/)) {
    const lines = block.split("\n").map((line) => line.trim());
    while (lines.length && !lines[0]) lines.shift();
    if (!lines.length) continue;
    const first = lines[0];
    if (/^WEBVTT(?:\s|$)/i.test(first)) continue;
    if (/^NOTE(?:\s|$)/i.test(first)) continue;
    if (/^STYLE(?:\s|$)/i.test(first)) continue;
    if (/^REGION(?:\s|$)/i.test(first)) continue;
    // The timing line is the first or the second line (an optional cue identifier may precede it).
    let timingIndex = -1;
    for (let n = 0; n < Math.min(lines.length, 2); n++) {
      if (lines[n].includes("-->")) {
        timingIndex = n;
        break;
      }
    }
    if (timingIndex < 0) continue;
    const timing = /^(\S+)\s*-->\s*(\S+)(?:\s.*)?$/.exec(lines[timingIndex]);
    if (!timing) continue;
    const startMs = parseVttTimestamp(timing[1]);
    const endMs = parseVttTimestamp(timing[2]);
    if (startMs === null || endMs === null || endMs < startMs) continue;
    const rawText = cleanVttText(lines.slice(timingIndex + 1));
    if (!rawText || !/[a-z0-9]/i.test(rawText)) continue; // "♪ ♪" and the like: nothing to translate
    const clipped = rawText.length > MAX_TEXT ? rawText.slice(0, MAX_TEXT) : rawText;
    const normalizedText = normalizeText(clipped).slice(0, MAX_TEXT);
    if (!normalizedText) continue;
    cues.push({ startMs, endMs, rawText: clipped, normalizedText });
  }
  return { localOffsetMs, mpegtsOffset90k, cues };
}

/**
 * Stateful WebVTT decoder across the segments of one live channel: cue ids and pts90k keep counting
 * (never stepping back across #EXT-X-DISCONTINUITY or a clock reset), and a cue repeated into the
 * next segment is emitted once.
 */
export class StreamVttDecoder {
  constructor() {
    this.reset();
  }

  reset() {
    this.nextCueId = 1;
    this.seenKeys = new Set(); // the last MAX_SEEN_KEYS emitted cues: "${discontinuity}|${start/50}|${text}"
    this.lastRawPts90k = null; // raw VTT stamp of the previous cue, before ptsOffset90k
    this.ptsOffset90k = 0; // shifted forward whenever the VTT clock restarts
    this.lastEmittedPts90k = null;
    this.lastDiscontinuity = null;
  }

  rememberKey(key) {
    if (this.seenKeys.has(key)) return false;
    this.seenKeys.add(key);
    while (this.seenKeys.size > MAX_SEEN_KEYS) {
      this.seenKeys.delete(this.seenKeys.values().next().value);
    }
    return true;
  }

  decodeSegment(text, { segmentSeq = 0, segmentDurationSec = 4, capturedAtMs = Date.now(), discontinuity = 0 } = {}) {
    const started = performance.now();
    const parsed = parseVttSegment(text);
    const duration = Number.isFinite(Number(segmentDurationSec)) && Number(segmentDurationSec) > 0
      && Number(segmentDurationSec) <= 30 ? Number(segmentDurationSec) : 4;
    const seq = Number.isInteger(segmentSeq) && segmentSeq >= 0 ? segmentSeq : 0;
    const captured = Number.isFinite(capturedAtMs) && capturedAtMs > 0 ? Math.round(capturedAtMs) : Date.now();
    const disc = Number.isFinite(Number(discontinuity)) ? Number(discontinuity) : 0;
    const step = Math.round(duration * 90000);
    const cues = [];
    let duplicatesSkipped = 0;

    for (const item of parsed.cues) {
      const rawPts90k = Math.max(0,
        Math.round((item.startMs - parsed.localOffsetMs) * 90 + parsed.mpegtsOffset90k));
      const clockReset = this.lastRawPts90k !== null && rawPts90k < this.lastRawPts90k - CLOCK_RESET_90K;
      const discontinuityChanged = this.lastDiscontinuity !== null && disc !== this.lastDiscontinuity;
      if (discontinuityChanged || clockReset) {
        // A new timeline (next episode, ad break): put its first cue after everything already shown.
        const floor = (this.lastEmittedPts90k === null ? 0 : this.lastEmittedPts90k) + step;
        const current = rawPts90k + this.ptsOffset90k;
        if (current < floor) this.ptsOffset90k += floor - current;
      }
      let pts90k = Math.max(0, rawPts90k + this.ptsOffset90k);
      if (this.lastEmittedPts90k !== null && pts90k <= this.lastEmittedPts90k) pts90k = this.lastEmittedPts90k + 1;
      this.lastRawPts90k = rawPts90k;
      this.lastDiscontinuity = disc;

      const key = `${disc}|${Math.round(item.startMs / 50)}|${item.normalizedText}`;
      if (!this.rememberKey(key)) {
        duplicatesSkipped++;
        continue;
      }
      this.lastEmittedPts90k = pts90k;
      cues.push({
        cueId: this.nextCueId++,
        rawText: item.rawText,
        normalizedText: item.normalizedText,
        pts90k,
        segmentSeq: seq,
        segmentDurationSec: duration,
        capturedAtMs: captured,
        sourceKind: "webvtt",
      });
    }
    return { cues, duplicatesSkipped, decodeMs: performance.now() - started };
  }
}
