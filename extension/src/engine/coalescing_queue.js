// Batches caption cues for one translation session (research R6): at most one batch is in flight, and
// the cues that arrive while a turn runs wait for it and go out together. A batch leaves when enough
// cues are waiting, or when the oldest has waited long enough.
import { BIBLE_BOOKS } from "../shared/constants.js";

/** A cue stands for about this long after its own display time. */
const TAIL_SEC = 2.4;
/** A pause between two cues counts towards the covered speech only up to this. */
const GAP_CAP_SEC = 8;
export const MAX_SCRIPTURE_HINTS = 5;
export const SCRIPTURE_HINT_LIMIT = 400;

/** Speech span a batch covers, in seconds: the gaps between its cues plus the last cue's own time. */
export function coveredSpeechSec(cues) {
  let seconds = 0;
  for (let n = 1; n < cues.length; n++) {
    seconds += Math.min(GAP_CAP_SEC, Math.max(0, (cues[n].pts90k - cues[n - 1].pts90k) / 90000));
  }
  return Math.round((seconds + TAIL_SEC) * 100) / 100;
}

const pad = (number) => String(number).padStart(4, "0");

/** Does this English caption line end a sentence? (Terminal punctuation, closing quotes allowed.) */
export const endsSentence = (text) => /[.?!]["'”’)\]]*$/.test(String(text || "").trim());

export class CoalescingQueue {
  /**
   * @param onDispatch  called with the TranslationBatch when it is time to send one
   * @param hintLookup  optional (cues) => scripture hints, for the hybrid lookup mode
   */
  constructor({ minBatchCues = 3, maxBatchCues = 15, coalesceWaitMs = 6400, bibleLookupMode = "agent-only", hintLookup = null,
    sentenceBoundaryEnabled = true, sentenceHoldMs = 2500,
    onDispatch, now = Date.now, setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (id) => clearTimeout(id) }) {
    this.minBatchCues = minBatchCues;
    this.maxBatchCues = Math.max(minBatchCues, maxBatchCues);
    this.coalesceWaitMs = coalesceWaitMs;
    this.bibleLookupMode = bibleLookupMode;
    this.hintLookup = hintLookup;
    this.onDispatch = onDispatch;
    this.now = now;
    this.setTimer = setTimer;
    this.clearTimer = clearTimer;
    this.pending = [];
    this.busy = false;
    this.timer = null;
    this.nextNumber = 1;
    this.sessionId = "";
    this.activeBatch = null;
    this.batches = []; // every batch handed out, in order
    this.paused = false; // the player is paused: hold everything, dispatch nothing
    // Sentence-boundary batching: a short wait so a half-finished English clause arrives whole.
    this.sentenceBoundaryEnabled = sentenceBoundaryEnabled !== false;
    this.sentenceHoldMs = Math.max(0, Number(sentenceHoldMs) || 0);
    this.sentenceHoldSinceMs = null; // when the current hold started, null when not holding
  }

  get size() {
    return this.pending.length;
  }

  setSession(sessionId) {
    this.sessionId = sessionId || "";
  }

  /** Settings changed (preset switch): apply them to the cues still waiting. */
  configure({ minBatchCues, maxBatchCues, coalesceWaitMs, bibleLookupMode, hintLookup, sentenceBoundaryEnabled, sentenceHoldMs }) {
    if (Number.isInteger(minBatchCues)) this.minBatchCues = Math.min(minBatchCues, this.maxBatchCues);
    if (Number.isInteger(maxBatchCues)) this.maxBatchCues = Math.max(this.minBatchCues, maxBatchCues);
    if (Number.isInteger(coalesceWaitMs)) this.coalesceWaitMs = coalesceWaitMs;
    if (bibleLookupMode !== undefined) this.bibleLookupMode = bibleLookupMode;
    if (hintLookup !== undefined) this.hintLookup = hintLookup;
    if (sentenceBoundaryEnabled !== undefined) this.sentenceBoundaryEnabled = Boolean(sentenceBoundaryEnabled);
    if (Number.isInteger(sentenceHoldMs)) this.sentenceHoldMs = Math.min(5000, Math.max(0, sentenceHoldMs));
    if (!this.busy) this.maybeDispatch();
  }

  /** A new caption cue from the stream. */
  push(cue) {
    this.pending.push(cue);
    if (this.busy) return null; // it goes out with the batch after the running turn
    return this.maybeDispatch();
  }

  arm() {
    this.clearTimer.call(null, this.timer);
    this.timer = null;
    if (this.paused || this.busy || this.pending.length >= this.minBatchCues) return;
    const wait = this.coalesceWaitMs - (this.now() - this.pending[0].capturedAtMs);
    this.timer = this.setTimer.call(null, () => this.tick(), Math.max(0, wait));
  }

  tick() {
    this.timer = null;
    if (this.paused || this.busy) return null;
    return this.maybeDispatch();
  }

  maybeDispatch() {
    if (this.paused || this.busy || !this.pending.length) return null;
    // At the cap the batch leaves at once: the cap is a hard ceiling, never a wait.
    if (this.pending.length >= this.maxBatchCues) {
      return this.dispatch(this.pending.slice(0, this.maxBatchCues));
    }
    const enough = this.pending.length >= this.minBatchCues;
    const waited = this.now() - this.pending[0].capturedAtMs >= this.coalesceWaitMs;
    if (!enough) {
      this.sentenceHoldSinceMs = null; // nothing to hold for yet
      if (waited) return this.dispatch(this.pending.slice(0, this.maxBatchCues));
      this.arm();
      return null;
    }
    // Enough cues, below the cap: wait briefly for the trailing English clause to finish.
    const trailing = this.pending[this.pending.length - 1];
    const finished = !this.sentenceBoundaryEnabled || this.sentenceHoldMs <= 0 || endsSentence(trailing && trailing.rawText);
    if (finished) return this.dispatch(this.pending.slice(0, this.maxBatchCues));
    if (this.sentenceHoldSinceMs === null) this.sentenceHoldSinceMs = this.now();
    const holdElapsed = this.now() - this.sentenceHoldSinceMs;
    const oldestWait = this.now() - this.pending[0].capturedAtMs;
    if (holdElapsed >= this.sentenceHoldMs || oldestWait >= this.coalesceWaitMs) {
      return this.dispatch(this.pending.slice(0, this.maxBatchCues));
    }
    const wait = Math.max(0, Math.min(this.sentenceHoldMs - holdElapsed, this.coalesceWaitMs - oldestWait));
    this.clearTimer.call(null, this.timer);
    this.timer = this.setTimer.call(null, () => this.tick(), wait);
    return null;
  }

  dispatch(cues) {
    this.clearTimer.call(null, this.timer);
    this.timer = null;
    this.sentenceHoldSinceMs = null;
    this.pending = this.pending.slice(cues.length);
    const batch = {
      batchId: "batch-" + pad(this.nextNumber++),
      sessionId: this.sessionId,
      cueIds: cues.map((cue) => cue.cueId),
      cues,
      coveredSpeechSec: coveredSpeechSec(cues),
      scriptureHints: this.bibleLookupMode === "hybrid" && this.hintLookup ? this.hintLookup(cues).slice(0, MAX_SCRIPTURE_HINTS) : [],
      status: "queued",
      retryCount: 0,
      dispatchedAtMs: null,
      completedAtMs: null,
    };
    this.batches.push(batch);
    this.activeBatch = batch;
    this.busy = true;
    batch.status = "dispatched";
    batch.dispatchedAtMs = this.now();
    this.onDispatch(batch);
    return batch;
  }

  /** The turn of `batchId` is streaming. */
  markStreaming(batchId) {
    const batch = this.find(batchId);
    if (batch && batch.status === "dispatched") batch.status = "streaming";
  }

  /** Send the same batch once more (a stall or a transport failure). */
  retry(batchId) {
    const batch = this.find(batchId);
    if (!batch || batch.retryCount !== 0 || !this.busy || this.activeBatch !== batch) return null;
    batch.retryCount = 1;
    batch.status = "dispatched";
    batch.dispatchedAtMs = this.now();
    this.onDispatch(batch);
    return batch;
  }

  /** The player paused: cues that arrive wait, and no batch leaves until it plays again. */
  pause() {
    this.paused = true;
    this.clearTimer.call(null, this.timer);
    this.timer = null;
  }

  /** The player plays again: whatever waited goes out under the usual rules. */
  resume() {
    if (!this.paused) return null;
    this.paused = false;
    return this.maybeDispatch();
  }

  /**
   * The turn is over. `status` is completed / partial / failed / aborted; when the caller is about
   * to retry, pass retrying=true and call retry() instead.
   */
  turnFinished(batchId, status, { retrying = false } = {}) {
    const batch = this.find(batchId);
    if (batch) {
      batch.status = status;
      batch.completedAtMs = this.now();
    }
    if (retrying) return null;
    if (this.activeBatch === batch || !batch) {
      this.activeBatch = null;
      this.busy = false;
      this.sentenceHoldSinceMs = null;
    }
    return this.maybeDispatch();
  }

  /** Drop what is waiting (navigation, reload, resync after a pause). Returns the dropped cue ids. */
  flush() {
    this.clearTimer.call(null, this.timer);
    this.timer = null;
    this.sentenceHoldSinceMs = null;
    const dropped = this.pending.map((cue) => cue.cueId);
    this.pending = [];
    return dropped;
  }

  /** Drop waiting cues strictly older than `minCueId` (startup live-sync skips unseen pre-playhead cues). */
  dropBefore(minCueId) {
    if (!Number.isFinite(minCueId) || !this.pending.length) return 0;
    const before = this.pending.length;
    this.pending = this.pending.filter((cue) => cue.cueId >= minCueId);
    const dropped = before - this.pending.length;
    if (!this.pending.length) {
      this.clearTimer.call(null, this.timer);
      this.timer = null;
      this.sentenceHoldSinceMs = null;
    }
    return dropped;
  }

  find(batchId) {
    return this.batches.find((batch) => batch.batchId === batchId) || null;
  }
}

/** Books of the Bible that a cue names by a number (to tell "1 John" from "John"). */
export const numberedBooks = () => BIBLE_BOOKS.filter((book) => book.numbered).length;
