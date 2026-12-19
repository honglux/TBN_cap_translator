// Secret-free runtime observability logs for the reflection session (data-model.md §14, FR-025).
//
// The extension records here what the [TBN-Sub] conversation cannot show on its own — channel
// attaches, switches and detaches, per-turn latency breakdowns, stalls, compactions, host errors —
// as structured NDJSON. Entries are sanitised, buffered in memory and flushed as small immutable
// `<YYYY-MM-DD>_<HH-mm-ss>.jsonl` chunks into `<workspace>\.runtime_logs\` through the DSH host
// (POST /fs/mkdir + POST /fs/upload). [TBN-Reflect] reads them (read-only) to tell a channel or
// program switch from terminology drift, and a tool-call stall from model variance.
//
// Two rules shape everything below:
//   * Never delay a subtitle: log() touches no network and never throws.
//   * Never leak, never destroy: no credential or personal path may reach a chunk, and pruning
//     deletes only expired chunks that this logger itself could have written.
import { dsh } from "./dsh_client.js";

export const RUNTIME_LOG_RETENTION_DAYS = 30;
export const RUNTIME_LOG_DIR = ".runtime_logs";
/** One serialized NDJSON line, UTF-8, newline excluded (data-model.md §14). */
export const RUNTIME_LOG_LINE_MAX_BYTES = 2048;
/** A chunk leaves the buffer at this many entries… */
export const RUNTIME_LOG_FLUSH_ENTRIES = 20;
/** …or this long after the first entry of the chunk arrived. */
export const RUNTIME_LOG_FLUSH_INTERVAL_MS = 60000;
export const DAY_MS = 24 * 60 * 60 * 1000;

export const RUNTIME_LOG_EVENTS = Object.freeze(["channel_attach", "channel_switch", "channel_detach", "turn", "runtime_event"]);
/** Active caption transport: the three live ones, and the WebVTT sidecar of an on-demand episode. */
export const RUNTIME_LOG_STREAM_KINDS = Object.freeze(["cea608", "webvtt", "master", "vod-vtt"]);
/** runtime_event kinds whose entries are worth getting on disk at once. */
const URGENT_RUNTIME_EVENT_KINDS = new Set(["stall_cancel", "host_error"]);
const URGENT_TURN_OUTCOMES = new Set(["timeout", "error", "aborted", "failed"]);

const SESSION_ID_MAX = 128;
const CHANNEL_SLUG_MAX = 80;
const PRESET_ID_MAX = 64;
/** Strings are cut to this before the line is fitted; the fit loop trims further when needed. */
const STRING_MAX = 512;
const KEY_MAX = 64;
const MAX_DEPTH = 6;
const MAX_ARRAY = 64;
/** Buffered entries kept while the host is unreachable (oldest dropped beyond this). */
const MAX_BUFFERED = 400;
const REDACTED = "[REDACTED]";

const pad = (value, width = 2) => String(value).padStart(width, "0");

// ---------- time & file names ----------

/** Local wall-clock parts of an epoch instant: what timestamps and chunk names are built from. */
function localParts(ms) {
  const date = new Date(ms);
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes < 0 ? "-" : "+";
  const day = `${pad(date.getFullYear(), 4)}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  const clock = `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
  const offset = sign + pad(Math.floor(Math.abs(offsetMinutes) / 60)) + ":" + pad(Math.abs(offsetMinutes) % 60);
  return {
    day,
    file: `${pad(date.getHours())}-${pad(date.getMinutes())}-${pad(date.getSeconds())}`,
    iso: `${day}T${clock}.${pad(date.getMilliseconds(), 3)}${offset}`,
  };
}

/**
 * Timezone-qualified ISO-8601 in local wall-clock time, e.g. "2026-12-19T14:03:05.123+08:00".
 * Local time with an explicit offset is what DSH `session_event_search` time bounds take, and what
 * a person reading a chunk expects. Returns null for a non-finite instant.
 */
export function formatLocalIso(ms) {
  // Strictly a number: Number(null) and Number("") are 0, which would read as the epoch.
  if (typeof ms !== "number" || !Number.isFinite(ms)) return null;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return null;
  return localParts(ms).iso;
}

/** The exact name shape pruning may ever consider (data-model.md §14). */
const RUNTIME_LOG_NAME = /^\d{4}-\d{2}-\d{2}_.*\.jsonl$/;
/** `<YYYY-MM-DD>_<HH-mm-ss>.jsonl`, optionally with the host's `-1`, `-2` de-duplication suffix. */
const RUNTIME_LOG_STAMP = /^(\d{4})-(\d{2})-(\d{2})_(\d{2})-(\d{2})-(\d{2})(?:-\d+)?\.jsonl$/;

/** True for a file name in the runtime-log chunk name space (not a check that it is expired). */
export function isRuntimeLogName(filename) {
  return typeof filename === "string" && RUNTIME_LOG_NAME.test(filename);
}

/**
 * Epoch ms a chunk was stamped with, read back from its own file name (local wall-clock), or null
 * when the name is not a stamped chunk. A name that is not a real calendar time is not a chunk.
 */
export function runtimeLogNameTimeMs(filename) {
  const match = typeof filename === "string" ? filename.match(RUNTIME_LOG_STAMP) : null;
  if (!match) return null;
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number);
  const date = new Date(year, month - 1, day, hour, minute, second);
  const sameDay = date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day;
  // A wall-clock hour skipped by a daylight-saving jump is normalised by Date: still a real stamp.
  const sameMinute = date.getMinutes() === minute && date.getSeconds() === second;
  return sameDay && sameMinute ? date.getTime() : null;
}

/**
 * May this chunk be pruned? Only a file whose name is a stamped runtime-log chunk AND whose stamp
 * is older than `retentionDays` qualifies; everything else — other names, an unparsable stamp —
 * is never a prune candidate.
 */
export function isExpiredRuntimeLogName(filename, nowMs, retentionDays = RUNTIME_LOG_RETENTION_DAYS) {
  // A nonsense clock or retention never widens what may be deleted (retention null is not "0 days").
  if (typeof nowMs !== "number" || !Number.isFinite(nowMs)) return false;
  const days = retentionDays === null || retentionDays === undefined ? RUNTIME_LOG_RETENTION_DAYS : Number(retentionDays);
  if (!Number.isFinite(days) || days < 0) return false;
  const stampedMs = runtimeLogNameTimeMs(filename);
  if (stampedMs === null) return false;
  return nowMs - stampedMs > days * DAY_MS;
}

/** Chunk file name for an instant: `<YYYY-MM-DD>_<HH-mm-ss>.jsonl` (colons are not file-name safe). */
export function runtimeLogFileName(ms) {
  const iso = formatLocalIso(ms);
  if (iso === null) return null;
  const parts = localParts(ms);
  return `${parts.day}_${parts.file}.jsonl`;
}

// ---------- secret hygiene ----------

const ISO_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
/** Object keys that name a credential: the whole pair is dropped; text such as `inputTokens` stays. */
const SECRET_KEY = /^(?:dsh_?api_?key|api[_-]?key|x[_-]api[_-]key|authorization|proxy[_-]authorization|cookie|cookies|set[_-]cookie|(?:access|refresh|id|admin|session)[_-]?token|secret|client[_-]?secret|password|passwd|pwd)$/i;
const API_KEY_TEXT = /dsk_[A-Za-z0-9_-]{8,}/g;
/** A Windows profile path and everything below it. */
const WINDOWS_PROFILE = /[A-Za-z]:[\\/]+Users[\\/]+[^\\/\s"'`,;)\]}]+(?:[\\/][^\\/\s"'`,;)\]}]+)*/gi;
/** A POSIX home directory and everything below it. */
const POSIX_PROFILE = /\/(?:home|Users)\/[^/\s"'`,;)\]}]+(?:\/[^/\s"'`,;)\]}]+)*/g;
/** A cookie header and whatever follows it on the line. */
const COOKIE_HEADER = /\b(?:set[_-]cookie|cookie)\s*[:=][^\r\n]*/gi;
const BEARER = /\bbearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;

function redactSecrets(text) {
  return text
    .replace(COOKIE_HEADER, REDACTED)
    .replace(API_KEY_TEXT, REDACTED)
    .replace(BEARER, REDACTED)
    .replace(WINDOWS_PROFILE, REDACTED)
    .replace(POSIX_PROFILE, REDACTED);
}

function isTimestamp(value) {
  return typeof value === "string" && value.length >= 20 && value.length <= 40
    && ISO_TIMESTAMP.test(value) && Number.isFinite(Date.parse(value));
}

/** Set while an entry is being sanitised when any of its text had to be cut short. */
let cutSomething = false;

/** A string cleaned of secrets and cut to `max` characters; anything that is not a string is "". */
function cut(text, max) {
  if (typeof text !== "string") return "";
  const cleaned = redactSecrets(text);
  if (cleaned.length > max) {
    cutSomething = true;
    return cleaned.slice(0, max);
  }
  return cleaned;
}

/**
 * Plain JSON only: strings are redacted and shortened, numbers must be finite, credential-named
 * keys are dropped, cycles / too-deep values / class instances are dropped. Returns undefined for
 * "nothing to keep".
 */
function sanitizeValue(value, depth, seen) {
  if (value === null) return null;
  const type = typeof value;
  if (type === "string") return cut(value, STRING_MAX);
  if (type === "number") return Number.isFinite(value) ? value : null;
  if (type === "boolean") return value;
  if (type !== "object") return undefined; // undefined / bigint / function / symbol: not JSON data
  if (depth >= MAX_DEPTH || seen.has(value)) {
    cutSomething = true; // a value exists here but cannot be carried
    return undefined;
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_ARRAY) cutSomething = true;
    seen.add(value);
    const list = value.slice(0, MAX_ARRAY).map((item) => sanitizeValue(item, depth + 1, seen));
    seen.delete(value);
    return list;
  }
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) {
    cutSomething = true; // a Date, Map or class instance: not plain JSON
    return undefined;
  }
  seen.add(value);
  const out = {};
  for (const [rawKey, item] of Object.entries(value)) {
    const key = cut(rawKey, KEY_MAX);
    if (SECRET_KEY.test(key)) continue;
    const clean = sanitizeValue(item, depth + 1, seen);
    if (clean !== undefined) out[key] = clean;
  }
  seen.delete(value);
  return out;
}

/**
 * One RuntimeLogEntry, cleaned (data-model.md §14). Returns a new plain object with the canonical
 * field order, or null when the entry is not a loggable event at all (unknown event, no detail
 * object, unusable timestamp). Field rules are enforced here once, for every caller:
 *   sessionId ≤ 128, channelSlug lowercase `^[a-z0-9-]+$` ≤ 80, streamKind null | cea608 | webvtt |
 *   master | vod-vtt, presetId ≤ 64, tsIso timezone-qualified ISO-8601 of 20..40 characters.
 */
export function sanitizeRuntimeLogEntry(entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry)) return null;
  if (!RUNTIME_LOG_EVENTS.includes(entry.event)) return null;
  if (!isTimestamp(entry.tsIso)) return null;
  const detail = entry.detail;
  if (!detail || typeof detail !== "object" || Array.isArray(detail)) return null;
  cutSomething = false;
  let cleanedDetail;
  try {
    cleanedDetail = sanitizeValue(detail, 0, new Set());
  } catch {
    return null; // a throwing getter or proxy: nothing of this entry can be trusted
  }
  if (!cleanedDetail) return null;
  if (cutSomething) cleanedDetail._truncated = true;
  const channelSlug = cut(entry.channelSlug, CHANNEL_SLUG_MAX).toLowerCase().replace(/[^a-z0-9-]+/g, "");
  return {
    tsIso: entry.tsIso,
    event: entry.event,
    sessionId: cut(entry.sessionId, SESSION_ID_MAX),
    channelSlug,
    streamKind: RUNTIME_LOG_STREAM_KINDS.includes(entry.streamKind) ? entry.streamKind : null,
    presetId: cut(entry.presetId, PRESET_ID_MAX),
    detail: cleanedDetail,
  };
}

/** Every string leaf of an object, as [holder, key] references. */
function stringLeaves(node, out = []) {
  if (!node || typeof node !== "object") return out;
  for (const [key, value] of Object.entries(node)) {
    if (typeof value === "string") out.push([node, key]);
    else if (value && typeof value === "object") stringLeaves(value, out);
  }
  return out;
}

const byteLength = (text) => new TextEncoder().encode(text).length;

/**
 * The NDJSON line of a sanitized entry, never longer than RUNTIME_LOG_LINE_MAX_BYTES of UTF-8.
 * An oversized line is narrowed by shortening the longest strings of `detail` and flagged
 * `_truncated`; the envelope fields (tsIso, event, ids) are never rewritten, since they are what
 * makes the line a valid entry. The envelope alone always fits, so null is only theoretical.
 */
export function serializeRuntimeLogEntry(entry) {
  const copy = JSON.parse(JSON.stringify(entry));
  let line = JSON.stringify(copy);
  if (byteLength(line) <= RUNTIME_LOG_LINE_MAX_BYTES) return line;
  for (let round = 0; round < 64; round++) {
    let longest = null;
    for (const leaf of stringLeaves(copy.detail)) {
      if (!longest || leaf[0][leaf[1]].length > longest[0][longest[1]].length) longest = leaf;
    }
    if (!longest || longest[0][longest[1]].length <= 16) break;
    const [holder, key] = longest;
    holder[key] = holder[key].slice(0, Math.max(8, Math.floor(holder[key].length * 0.6)));
    copy.detail._truncated = true;
    line = JSON.stringify(copy);
    if (byteLength(line) <= RUNTIME_LOG_LINE_MAX_BYTES) return line;
  }
  copy.detail = { _truncated: true };
  line = JSON.stringify(copy);
  return byteLength(line) <= RUNTIME_LOG_LINE_MAX_BYTES ? line : null;
}

/** Should this entry reach the disk right away instead of waiting for the next regular flush? */
export function isUrgentRuntimeEntry(entry) {
  if (!entry) return false;
  if (entry.event === "channel_detach" || entry.event === "channel_switch") return true;
  const detail = entry.detail || {};
  if (entry.event === "runtime_event") return URGENT_RUNTIME_EVENT_KINDS.has(detail.kind);
  if (entry.event === "turn") return URGENT_TURN_OUTCOMES.has(detail.outcome);
  return false;
}

// ---------- the logger ----------

/** Find the path of the configured workspace the way SessionManager does. */
async function workspacePathFromHost(client, config) {
  const list = await client.workspaces(config);
  const chosen = (Array.isArray(list) ? list : []).find((item) => item && item.id === config.workspaceId);
  return chosen && chosen.path ? chosen.path : "";
}

const stripSeparators = (path) => String(path || "").replace(/[\\/]+$/, "");
const joinPath = (base, name) => stripSeparators(base) + "\\" + name;
const shortCode = (error, fallback) => String((error && (error.code || error.message)) || fallback).slice(0, 120);

export class RuntimeLogger {
  /**
   * @param loadConfig            async () => ExtensionConfig (the host needs the viewer's key)
   * @param resolveWorkspacePath  async (config) => absolute workspace path (default: GET /workspaces)
   */
  constructor({
    client = dsh,
    loadConfig = null,
    resolveWorkspacePath = null,
    now = Date.now,
    flushEntryCount = RUNTIME_LOG_FLUSH_ENTRIES,
    flushIntervalMs = RUNTIME_LOG_FLUSH_INTERVAL_MS,
    retentionDays = RUNTIME_LOG_RETENTION_DAYS,
    maxBuffered = MAX_BUFFERED,
    setTimer = (fn, ms) => setTimeout(fn, ms),
    clearTimer = (id) => clearTimeout(id),
  } = {}) {
    this.client = client;
    this.loadConfig = loadConfig;
    this.resolveWorkspacePath = resolveWorkspacePath || ((config) => workspacePathFromHost(client, config));
    this.now = now;
    this.flushEntryCount = Math.max(1, Math.trunc(Number(flushEntryCount) || RUNTIME_LOG_FLUSH_ENTRIES));
    this.flushIntervalMs = Math.max(0, Math.trunc(Number(flushIntervalMs) || 0));
    this.retentionDays = Math.max(0, Number(retentionDays) || 0) || RUNTIME_LOG_RETENTION_DAYS;
    this.maxBuffered = Math.max(1, Math.trunc(Number(maxBuffered) || MAX_BUFFERED));
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.buffer = []; // { entry, line }: sanitised and already serialized
    this.timer = null;
    this.flushChain = Promise.resolve();
    this.pruneInFlight = null;
    this.pruneTriggered = false;
    this.cachedWorkspaceId = "";
    this.cachedWorkspacePath = "";
    this.nextRetryAtMs = 0;
    this.failures = 0;
    this.lastError = "";
    this.stats = { accepted: 0, dropped: 0, flushedChunks: 0, flushedEntries: 0, failedFlushes: 0, pruned: 0 };
  }

  /** Entries sanitised and waiting for the next flush. */
  get buffered() {
    return this.buffer.length;
  }

  /**
   * Queue one event. `entry.atMs` (optional) stamps the event time; the wall clock is read here so
   * a caller can never supply the timestamp itself. Returns whether the entry was accepted.
   */
  log(entry) {
    try {
      const atMs = Number.isFinite(entry && entry.atMs) ? entry.atMs : this.now();
      const sanitized = sanitizeRuntimeLogEntry({ ...entry, tsIso: formatLocalIso(atMs) });
      const line = sanitized ? serializeRuntimeLogEntry(sanitized) : null;
      if (!sanitized || !line) {
        this.stats.dropped++;
        return false;
      }
      this.buffer.push({ entry: sanitized, line });
      while (this.buffer.length > this.maxBuffered) {
        this.buffer.shift();
        this.stats.dropped++;
      }
      this.stats.accepted++;
      if (this.buffer.length === 1) this.armTimer();
      if (this.buffer.length >= this.flushEntryCount || isUrgentRuntimeEntry(sanitized)) this.requestFlush();
      return true;
    } catch {
      this.stats.dropped++;
      return false;
    }
  }

  /** Write everything buffered so far, then prune once more while at it. Never throws. */
  async flushAndPrune() {
    const flushed = await this.flush();
    const pruned = await this.pruneExpired();
    return { ...flushed, pruned: pruned.removed.length };
  }

  /** Write everything buffered so far, ignoring the retry back-off. Safe at any time; never throws. */
  flush() {
    this.disarmTimer();
    const run = this.flushChain.then(() => this.flushOnce());
    // The chain itself must stay usable whatever happened; the caller still gets the real result.
    this.flushChain = run.then(() => undefined, () => undefined);
    return run;
  }

  /** A size or urgency trigger: honours the retry back-off so an unreachable host is not hammered. */
  requestFlush() {
    if (this.now() < this.nextRetryAtMs) return null;
    return this.flush();
  }

  /** Start the one flush timer of the current chunk (60 s, or until the retry back-off is over). */
  armTimer() {
    if (this.timer !== null || !this.flushIntervalMs || !this.buffer.length) return;
    const delay = Math.max(this.flushIntervalMs, this.nextRetryAtMs - this.now());
    this.timer = this.setTimer(() => {
      this.timer = null;
      this.requestFlush();
    }, delay);
  }

  /** Cancel the flush timer (the buffer is about to be or has just been written). */
  disarmTimer() {
    if (this.timer === null) return;
    this.clearTimer(this.timer);
    this.timer = null;
  }

  async workspacePath(config) {
    const workspaceId = config && config.workspaceId;
    if (!workspaceId) throw new Error("NO_WORKSPACE");
    if (this.cachedWorkspaceId === workspaceId) return this.cachedWorkspacePath;
    const resolved = stripSeparators(await this.resolveWorkspacePath(config));
    if (!resolved) throw new Error("WORKSPACE_ERROR");
    this.cachedWorkspaceId = workspaceId;
    this.cachedWorkspacePath = resolved;
    return resolved;
  }

  async flushOnce() {
    const chunk = this.buffer.splice(0, this.buffer.length);
    if (!chunk.length) return { ok: true, uploaded: false, reason: "empty", entries: 0 };
    const lines = chunk.map((item) => item.line);
    try {
      if (!this.loadConfig) throw new Error("NO_CONFIG_LOADER");
      const config = await this.loadConfig();
      const workspacePath = await this.workspacePath(config);
      const filename = runtimeLogFileName(this.now());
      if (!filename) throw new Error("BAD_CLOCK");
      // Ensure the folder exists (409 = already there), then persist the chunk as one raw file.
      await this.client.mkdir(config, workspacePath, RUNTIME_LOG_DIR);
      const stored = await this.client.uploadTextFile(
        config, joinPath(workspacePath, RUNTIME_LOG_DIR), filename, lines.join("\n") + "\n",
      );
      this.failures = 0;
      this.nextRetryAtMs = 0;
      this.lastError = "";
      this.stats.flushedChunks++;
      this.stats.flushedEntries += lines.length;
      this.triggerPruneOnce();
      return {
        ok: true, uploaded: true, reason: "ok", entries: lines.length,
        filename: (stored && stored.filename) || filename,
      };
    } catch (error) {
      // The chunk exists only in memory: put it back for the next attempt and back off a little.
      this.buffer.unshift(...chunk);
      while (this.buffer.length > this.maxBuffered) {
        this.buffer.shift();
        this.stats.dropped++;
      }
      this.failures++;
      this.nextRetryAtMs = this.now() + Math.min(300000, 15000 * 2 ** Math.min(this.failures, 5));
      this.lastError = shortCode(error, "FLUSH_FAILED");
      this.stats.failedFlushes++;
      return { ok: false, uploaded: false, reason: this.lastError, entries: chunk.length };
    } finally {
      if (this.buffer.length) this.armTimer();
    }
  }

  /** Best-effort housekeeping: prune once per worker lifetime after the first successful upload. */
  triggerPruneOnce() {
    if (this.pruneTriggered) return;
    this.pruneTriggered = true;
    this.pruneExpired();
  }

  /**
   * Delete runtime-log chunks older than the retention window. The only files this ever removes
   * are direct children of `<workspace>\.runtime_logs\` whose name is a stamped chunk and whose
   * stamp has expired; nothing is listed recursively and no other path is ever built. Never throws.
   */
  pruneExpired() {
    if (this.pruneInFlight) return this.pruneInFlight;
    const flight = (async () => {
      try {
        if (!this.loadConfig) return { ok: false, removed: [], error: "NO_CONFIG_LOADER" };
        const config = await this.loadConfig();
        const dirPath = joinPath(await this.workspacePath(config), RUNTIME_LOG_DIR);
        const entries = await this.client.directoryEntries(config, dirPath);
        const nowMs = this.now();
        const removed = [];
        for (const item of Array.isArray(entries) ? entries : []) {
          const name = String((item && item.name) || "");
          if (item && item.type && item.type !== "file") continue; // never a directory
          if (!isExpiredRuntimeLogName(name, nowMs, this.retentionDays)) continue;
          await this.client.removeFile(config, joinPath(dirPath, name));
          removed.push(name);
        }
        this.stats.pruned += removed.length;
        return { ok: true, removed };
      } catch (error) {
        this.lastError = shortCode(error, "PRUNE_FAILED");
        return { ok: false, removed: [], error: this.lastError };
      }
    })();
    this.pruneInFlight = flight;
    const release = () => {
      if (this.pruneInFlight === flight) this.pruneInFlight = null;
    };
    flight.then(release, release);
    return flight;
  }
}
