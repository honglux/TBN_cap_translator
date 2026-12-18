// Incremental reader for the NDJSON lines a translation turn streams back (contract §5).
// Lines are parsed the moment they are complete, so the first cues of a batch are ready seconds
// before the turn ends. tools/bench/ndjson_parser.py is the same algorithm for the offline benchmark;
// extension/tests/ndjson_parser.test.mjs runs both on one corpus.

const FENCE = /^`{3,}[a-zA-Z]*\s*$/;
const ZH_LIMIT = 600;

/** Depth of braces left open at the end of `text`, ignoring braces inside JSON strings. */
function openBraces(text) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (const ch of text) {
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}") depth--;
  }
  return depth;
}

/** The balanced {...} stretch that starts exactly at `start`, or null when its braces never close. */
function balancedFrom(text, start) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let pos = start; pos < text.length; pos++) {
    const ch = text[pos];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === "{") depth++;
    else if (ch === "}" && --depth === 0) return text.slice(start, pos + 1);
  }
  return null;
}

/**
 * The JSON objects hidden in `text`, in order: a line that is one clean object, or objects wrapped
 * in prose, or objects nested inside a stretch that does not parse.
 */
export function jsonObjects(text) {
  const found = [];
  let cursor = 0;
  let noise = 0; // characters outside the objects
  while (cursor < text.length) {
    const start = text.indexOf("{", cursor);
    if (start < 0) break;
    const object = balancedFrom(text, start);
    if (object === null) {
      noise += text.length - start;
      break;
    }
    let entry = null;
    try {
      entry = JSON.parse(object);
    } catch {
      // not JSON after all: look at what follows the opening brace
    }
    if (entry === null || typeof entry !== "object") {
      noise++;
      cursor = start + 1;
      continue;
    }
    noise += start - cursor;
    found.push(entry);
    cursor = start + object.length;
  }
  noise += text.length - cursor;
  return { entries: found, clean: found.length === 1 && noise === 0 };
}

const asInteger = (value) => {
  if (typeof value === "number" && Number.isInteger(value)) return value;
  if (typeof value === "string" && /^-?\d+$/.test(value.trim())) return Number(value.trim());
  return null;
};

export class NdjsonParser {
  /**
   * @param cueIds  the ids of the batch, in order (TranslationBatch.cueIds)
   * @param batchId
   * @param maxMerge largest number of adjacent cues one line may cover (data-model.md §3: 1..4)
   */
  constructor({ cueIds, batchId, maxMerge = 4, now = Date.now }) {
    this.batchId = batchId;
    this.maxMerge = maxMerge;
    this.now = now;
    this.order = cueIds.map(Number);
    this.pending = new Set(this.order);
    this.cues = [];
    this.buffer = "";
    this.held = []; // lines of an object the model spread over several lines
    this.depth = 0;
    this.counts = { ok: 0, recovered: 0, merged: 0, ignoredLines: 0, ignoredObjects: 0 };
  }

  /** Feed one `delta` chunk. Returns the cues it completed. */
  push(chunk) {
    this.buffer += chunk;
    const done = [];
    let newline = this.buffer.search(/[\r\n]/);
    while (newline >= 0) {
      const line = this.buffer.slice(0, newline);
      const skip = this.buffer[newline] === "\r" && this.buffer[newline + 1] === "\n" ? 2 : 1;
      this.buffer = this.buffer.slice(newline + skip);
      done.push(...this.takeLine(line));
      newline = this.buffer.search(/[\r\n]/);
    }
    return done;
  }

  /** Parse what is left of the last line (call at turn_end, before finish()). */
  flush() {
    const done = [];
    if (this.buffer.trim()) done.push(...this.takeLine(this.buffer));
    this.buffer = "";
    if (this.held.length) done.push(...this.takeHeld());
    return done;
  }

  /** Close the turn: every cue the model left out is reported as missing. */
  finish() {
    const missing = [];
    for (const cueId of this.order) {
      if (!this.pending.has(cueId)) continue;
      this.pending.delete(cueId);
      const cue = { cueId, coveredCueIds: [cueId], batchId: this.batchId, zhText: "", parseStatus: "missing", readyAtMs: this.now() };
      this.cues.push(cue);
      missing.push(cue);
    }
    return { cues: this.cues, missing };
  }

  get resolvedCount() {
    return this.order.length - this.pending.size;
  }

  takeLine(line) {
    if (this.depth > 0 || (line.includes("{") && openBraces(line) > 0)) {
      // An object spread over several lines: hold it until its braces close.
      this.held.push(line);
      this.depth += openBraces(line);
      if (this.depth > 0) return [];
      return this.takeHeld();
    }
    return this.parseText(line);
  }

  takeHeld() {
    const text = this.held.join("\n");
    this.held = [];
    this.depth = 0;
    return this.parseText(text);
  }

  parseText(text) {
    const trimmed = text.trim();
    if (!trimmed || FENCE.test(trimmed)) {
      if (trimmed) this.counts.ignoredLines++;
      return [];
    }
    const { entries, clean } = jsonObjects(trimmed);
    if (!entries.length) {
      this.counts.ignoredLines++;
      return [];
    }
    const done = [];
    for (const entry of entries) {
      const cue = this.accept(entry, clean ? "ok" : "recovered");
      if (cue) done.push(cue);
      else this.counts.ignoredObjects++;
    }
    return done;
  }

  /** A TranslatedCue for `entry` when it names cues of this batch that are still open, else null. */
  accept(entry, status) {
    const zh = typeof entry.zh === "string" ? entry.zh.trim() : "";
    if (!zh || zh.length > ZH_LIMIT) return null;
    let covered = null;
    if (entry.ids !== undefined) {
      if (!Array.isArray(entry.ids)) return null;
      covered = entry.ids.map(asInteger);
      if (covered.length < 1 || covered.length > this.maxMerge || covered.some((value) => value === null)) return null;
    } else {
      const id = asInteger(entry.id);
      if (id === null) return null;
      covered = [id];
    }
    // A run of adjacent cues of this batch (as written, ascending or descending), every id still open.
    const sorted = [...covered].sort((a, b) => a - b);
    const positions = sorted.map((cueId) => this.order.indexOf(cueId));
    if (positions.some((position, n) => position < 0 || (n > 0 && position !== positions[n - 1] + 1))) return null;
    if (sorted.some((cueId) => !this.pending.has(cueId))) return null;
    for (const cueId of covered) this.pending.delete(cueId);
    const cue = {
      cueId: sorted[0],
      coveredCueIds: sorted,
      batchId: this.batchId,
      zhText: zh,
      parseStatus: covered.length > 1 ? "merged" : status,
      readyAtMs: this.now(),
    };
    this.counts[cue.parseStatus === "merged" ? "merged" : status]++;
    this.cues.push(cue);
    return cue;
  }
}
