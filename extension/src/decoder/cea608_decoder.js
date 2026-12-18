// CEA-608 field-1 captions (CC1) turned into caption cues.
// CueDecoder is a line-for-line port of the verified Python reference in tools/lead_probe.py
// (extension/tests/decoder_parity.test.mjs diffs the two on recorded broadcast segments, Probe P8).
// Two encoder styles are on air on TBN+:
//   A  RCL, characters..., EOC          — a caption is handed over by the EOC after its last character
//   B  RCL, characters..., RCL EDM EOC  — it stays undisplayed until the EOC that opens the next caption
// Both work as in the reference: finished rows survive an RCL and are shown by the next EOC.
import { extractCc, videoPids } from "./ts_parser.js";

/** Anchor key of a caption: lower-case letters and digits only (data-model.md §1). */
export const normalizeText = (text) => text.toLowerCase().replace(/[^a-z0-9]+/g, "");

/**
 * A masked word arrives as a run of the five unused positions at the top of the character set
 * (0x7B–0x7F); the player shows it as a single "*".
 */
export const sanitizeCueText = (text) => text.replace(/[\u007b-\u007f]+/g, "*");

const oddParity = (byte) => {
  let count = 0;
  for (let value = byte; value; value >>= 1) count += value & 1;
  return (count & 1) === 1;
};

const PTS_WRAP = 2 ** 33;
const PTS_HALF = 2 ** 31;
const RESUME_CAPTION = new Set([0x20, 0x29, 0x25, 0x26, 0x27]); // RCL, RDC, RU2 / RU3 / RU4

/** CEA-608 field-1 commands of one block → display events [{ kind: "show"|"hide", text, how, pts }]. */
export class CueDecoder {
  constructor() {
    this.rows = [];
    this.row = "";
    this.rowNumber = null;
    this.repeat = null;
    this.loaded = []; // a finished caption still waiting for its display command
    this.dropped = 0; // byte pairs with wrong parity: not caption data
  }

  feed(pts, pairs) {
    const events = [];
    for (const [first, second] of pairs) {
      if (!oddParity(first) || !oddParity(second)) {
        this.dropped++;
        continue;
      }
      const c1 = first & 0x7f;
      const c2 = second & 0x7f;
      if (c1 >= 0x20) {
        this.repeat = null;
        this.row += String.fromCharCode(c1);
        if (c2 >= 0x20) this.row += String.fromCharCode(c2);
        continue;
      }
      if (this.repeat && this.repeat[0] === c1 && this.repeat[1] === c2) continue; // every control code is sent twice
      this.repeat = [c1, c2];
      if (c1 >= 0x10 && c1 <= 0x17 && c2 >= 0x40) { // PAC: move to a row
        let number = ((c1 & 0x07) << 1) | ((c2 >> 5) & 1);
        if (c2 & 0x40 && number < 12) number += 12;
        if (this.rowNumber !== null && number !== this.rowNumber && this.row.trim()) {
          this.rows.push(this.row.trim());
          this.row = "";
        }
        this.rowNumber = number;
      } else if ((c1 === 0x12 || c1 === 0x13) && c2 >= 0x20 && c2 < 0x40) {
        // An extended character (accented letter, music note ...). The player draws it as an unknown
        // glyph; it carries no letter or digit, so the anchor key ignores it either way. It must not
        // be read as a PAC row code, which would split the caption in two.
        continue;
      } else if (c1 === 0x11 && c2 >= 0x20) { // mid-row style change: a word boundary
        if (this.row && !this.row.endsWith(" ")) this.row += " ";
      } else if (c1 === 0x14) {
        if (RESUME_CAPTION.has(c2)) { // a new caption starts
          if (this.row.trim()) this.rows.push(this.row.trim());
          if (this.rows.length) this.loaded = this.rows;
          this.rows = [];
          this.row = "";
          this.rowNumber = null;
        } else if (c2 === 0x2d || c2 === 0x2f) { // CR (roll-up), EOC (pop-on): hand the rows over for display
          let rows = [...this.rows];
          if (this.row.trim()) rows.push(this.row.trim());
          if ((c2 === 0x2f || c2 === 0x2d) && !rows.length && this.loaded.length) {
            rows = this.loaded;
            this.loaded = [];
          }
          if (rows.length) events.push({ kind: "show", text: rows.join("\n"), how: c2 === 0x2d ? "cr" : "eoc", pts });
          this.rows = [];
          this.row = "";
          this.rowNumber = null;
        } else if (c2 === 0x2c) { // EDM: erase what is displayed
          events.push({ kind: "hide", text: "", how: "edm", pts });
        } else if (c2 === 0x21 && this.row) { // BS
          this.row = this.row.slice(0, -1);
        }
      }
    }
    return events;
  }
}

/**
 * CC units by presentation time. Encoders that use B-frames store frames out of order, and the caption
 * block travels with its frame: in stream order the characters of a caption come out scrambled.
 */
export function presentationOrder(units) {
  const timed = units.filter((unit) => unit.pts !== null);
  if (!timed.length) return units;
  const base = timed[0].pts;
  const key = (unit) => (((unit.pts - base) % PTS_WRAP) + PTS_WRAP) % PTS_WRAP;
  return [...timed.sort((a, b) => key(a) - key(b)), ...units.filter((unit) => unit.pts === null)];
}

/**
 * Stateful stream decoder: keeps the caption decoder, the 33-bit PTS unwrap history and the cue
 * counter across the segments of one broadcast, so cues come out with monotonic ids and timestamps.
 */
export class StreamCueDecoder {
  constructor() {
    this.reset();
  }

  /** Channel switch, page reload, ad discontinuity. */
  reset() {
    this.decoder = new CueDecoder();
    this.videoPid = null;
    this.wrap = 0;
    this.previousRaw = null;
    this.nextCueId = 1;
  }

  /**
   * Decode one 360p MPEG-TS segment into the caption cues it closes.
   * `data` is only read (not detached). Returns { cues, events, firstPts, ccBlocks, nonSpeechCues,
   * droppedParityPairs, decodeMs }.
   */
  decodeSegment(data, { segmentSeq, segmentDurationSec, capturedAtMs }) {
    const started = performance.now();
    let units = this.videoPid !== null ? extractCc(data, this.videoPid) : [];
    if (!units.length) {
      const pids = videoPids(data);
      this.videoPid = pids.size ? Math.min(...pids) : null;
      if (this.videoPid !== null) units = extractCc(data, this.videoPid);
    }
    units = presentationOrder(units);
    const events = [];
    let firstPts = null;
    let blocks = 0;
    for (const unit of units) {
      if (unit.pts === null) continue;
      // The 33-bit PTS wraps around every 26.5 h: keep counting instead of truncating. The jump is
      // looked for between raw values; comparing with an unwrapped one would wrap again and again.
      if (this.previousRaw !== null && unit.pts < this.previousRaw - PTS_HALF) this.wrap += PTS_WRAP;
      this.previousRaw = unit.pts;
      const pts = unit.pts + this.wrap;
      if (firstPts === null) firstPts = pts;
      blocks++;
      events.push(...this.decoder.feed(pts, unit.pairs));
    }
    const cues = [];
    let nonSpeechCues = 0;
    for (const event of events) {
      if (event.kind !== "show") continue;
      const rawText = sanitizeCueText(event.text);
      const normalizedText = normalizeText(rawText);
      if (!normalizedText) {
        nonSpeechCues++; // music notes and the like: nothing to translate or to anchor on
        continue;
      }
      cues.push({
        cueId: this.nextCueId++,
        rawText,
        normalizedText,
        pts90k: event.pts,
        segmentSeq,
        segmentDurationSec,
        capturedAtMs,
        inSegSec: (event.pts - firstPts) / 90000,
      });
    }
    return {
      cues,
      events,
      firstPts,
      ccBlocks: blocks,
      nonSpeechCues,
      droppedParityPairs: this.decoder.dropped,
      decodeMs: performance.now() - started,
    };
  }
}
