// Puts Chinese subtitles on screen at a readable pace (research R7, data-model.md §5).
//
// Three ways a cue reaches the screen:
//   on-time        its translation was ready before the English caption appeared: it is shown the
//                  moment that caption appears, in sync with the picture;
//   elastic-delayed  it arrives after its English caption (up to maxLagSeconds): it waits its turn in
//                  the queue and is shown for a character-proportional time (minHoldMs..maxHoldMs), so
//                  nothing is dropped or flashed; between maxLagSeconds and overloadSkipSeconds the
//                  hold time drops to the floor so the queue drains faster;
//   overload-skip  the head of the queue is further behind than overloadSkipSeconds: the obsolete
//                  backlog is skipped with one short notice, which lines the screen up with the
//                  picture again.
//
// The engine owns no DOM: it is fed anchors (the English caption on screen) and translations, and
// answers what should be displayed now. extension/src/content/overlay_ui.js draws the answer.
import { ANCHOR_WAIT_MS, CATCH_UP_DEPTH, CATCH_UP_START_MS, MIN_FLASH_MS, ON_TIME_WINDOW_MS } from "../shared/constants.js";

export class PacingEngine {
  /**
   * @param config    ExtensionConfig-shaped timing settings (minHoldMs, maxHoldMs, msPerChar, ...)
   * @param now       clock in epoch ms (injected for the tests)
   * @param onNotice  called with { messageZh, seconds, lagSec } when the backlog was skipped:
   *                          `seconds` counts the cues skipped (a historical name), `lagSec` is how
   *                          far behind the picture the first of them was
   * @param expectedShowAtMs  optional (item) => epoch ms when the picture should reach this cue's
   *                          English caption, learned from the anchors seen so far. It lets a cue
   *                          whose on-screen caption never matched still reach the screen in time.
   */
  constructor({ config, now = Date.now, onNotice = null, expectedShowAtMs = null }) {
    this.now = now;
    this.onNotice = onNotice;
    this.expectedShowAtMs = expectedShowAtMs;
    this.syncConfig(config);
    this.items = new Map(); // cueId -> PlaybackQueueItem
    this.order = []; // cueIds in the order they were queued
    this.finishedIds = new Set(); // cues already shown or skipped: a re-sent batch must not redraw them
    this.anchorByKey = new Map(); // normalizedText -> unclaimed anchor time (ms)
    this.consumedAnchorAt = new Map(); // normalizedText -> last claimed anchor time (ms)
    this.showing = null;
    this.shownAtMs = 0;
    this.lastCueAtMs = 0;
    this.skippedCount = 0;
    this.anchorsSeen = 0;
    this.paused = false;
    this.awaitingStartupSync = false;
    this.startupFirstCueAtMs = 0;
    this.revision = 0; // bumps on every change the overlay should redraw
  }

  /**
   * Align to the live playhead on channel open or long-pause resume: hold back unseen pre-playback
   * cues until the first real on-screen anchor matches, then jump straight to the current subtitle
   * instead of fast-forwarding through 15-30 s of history the viewer never saw.
   */
  beginStartupSync() {
    this.awaitingStartupSync = true;
    this.startupFirstCueAtMs = 0;
    this.revision++;
  }

  syncConfig(config) {
    this.config = config;
    this.minHoldMs = Math.max(1600, Number(config.minHoldMs) || 2000);
    this.maxHoldMs = Math.max(this.minHoldMs, Number(config.maxHoldMs) || 5500);
    this.msPerChar = Math.max(80, Number(config.msPerChar) || 150);
    this.maxLagMs = (Number(config.maxLagSeconds) || 45) * 1000;
    this.overloadMs = Math.max(this.maxLagMs, (Number(config.overloadSkipSeconds) || 60) * 1000);
    // How long the current line may stay when nothing else is ready (silence, ad break).
    this.idleClearMs = Math.max(1000, (Number(config.idleClearSeconds) || 7) * 1000);
    // On-time cues keep their full readable hold instead of being replaced after a 400 ms flash.
    this.strictMinHoldOnTime = config.strictMinHoldOnTime !== false;
    // Display-layer merging of ready short/unfinished lines: pure local joining, no extra latency.
    this.displayMergeEnabled = config.displayMergeEnabled !== false;
    // Two-row roll-up cannot afford 38-character merged blocks (they wrap into four visual lines).
    this.subtitleLayoutMode = config.subtitleLayoutMode === "popon" ? "popon" : "rollup";
    this.displayMergeMaxChars = Math.max(16, Number(config.displayMergeMaxChars) || 38);
    this.displayMergeShortThreshold = Math.max(4, Number(config.displayMergeShortThreshold) || 10);
  }

  /** Time to keep a Chinese cue on screen: proportional to its length, between floor and ceiling. */
  holdMsFor(item, depth = 0) {
    const natural = item.zhText.length * this.msPerChar;
    const full = Math.min(this.maxHoldMs, Math.max(this.minHoldMs, natural));
    if (!item.anchorSeenAtMs) return full; // waiting for its picture: hold the whole time
    const lag = this.now() - item.anchorSeenAtMs;
    // Behind the picture by more than a few seconds: every cue still gets the floor, none is dropped,
    // and the queue drains about twice as fast as the captions arrive until it has caught up.
    if (lag > CATCH_UP_START_MS) return this.minHoldMs;
    if (lag > this.maxLagMs) return this.minHoldMs; // well behind: the same floor
    if (depth >= CATCH_UP_DEPTH) return Math.max(this.minHoldMs, Math.round(full / 2));
    return full;
  }

  /** The English caption `text` appeared on screen at `atMs`: it is the playback anchor of its cue. */
  noteAnchor(text, atMs = this.now()) {
    const fullKey = normalizeAnchor(text);
    if (!fullKey) return null;
    this.anchorsSeen++;
    const keys = [fullKey];
    const rawLines = String(text || "").split(/\r?\n/);
    const bottomLineKey = rawLines.length > 1 ? normalizeAnchor(rawLines[rawLines.length - 1]) : fullKey;
    if (rawLines.length > 1) {
      // Roll-up captions (RU2/RU3/RU4) keep the previous line on top and roll the new line underneath,
      // while the decoder emits one cue per rolled line: index each line on its first appearance.
      for (const line of rawLines) {
        const lineKey = normalizeAnchor(line);
        if (lineKey && !keys.includes(lineKey)) keys.push(lineKey);
      }
    }
    this.anchorByKey.set(fullKey, atMs);
    for (let i = 1; i < keys.length; i++) {
      const lineKey = keys[i];
      // A line that just rolled up to the top row after already matching a cue must not re-seed
      // anchorByKey as an unclaimed timestamp for some future repetition of the same phrase.
      const consumed = this.consumedAnchorAt.get(lineKey);
      if (lineKey !== bottomLineKey && consumed !== undefined && atMs - consumed < ROLLUP_STAY_MS) continue;
      const prev = this.anchorByKey.get(lineKey);
      // Keep the first-seen time while the same caption rolls up (~2-4 s), but refresh when the
      // same short phrase ("Amen.", "Hallelujah!") is spoken again later.
      if (prev === undefined || atMs - prev >= ROLLUP_STAY_MS) this.anchorByKey.set(lineKey, atMs);
    }
    while (this.anchorByKey.size > 400) this.anchorByKey.delete(this.anchorByKey.keys().next().value);
    const keySet = new Set(keys);
    let matched = null;
    // Match in chronological cueId order and consume each matched key once so one on-screen
    // utterance never anchors two separate future repetitions or leaves a stale entry behind.
    for (const cueId of this.order) {
      const candidate = this.items.get(cueId);
      if (!candidate || candidate.displayState !== "waiting" || candidate.anchorSeenAtMs !== null) continue;
      const hitKey = candidate.anchorKeys.find((k) => keySet.has(k));
      if (!hitKey) continue;
      candidate.anchorSeenAtMs = atMs;
      candidate.pacingMode = Math.max(0, atMs - candidate.readyAtMs) <= ON_TIME_WINDOW_MS || candidate.readyAtMs <= atMs ? "on-time" : "elastic-delayed";
      this.revision++;
      keySet.delete(hitKey);
      this.anchorByKey.delete(hitKey);
      this.recordConsumedAnchor(hitKey, atMs);
      matched = candidate;
    }
    return matched;
  }

  recordConsumedAnchor(key, atMs) {
    if (!key) return;
    this.consumedAnchorAt.set(key, atMs);
    while (this.consumedAnchorAt.size > 400) this.consumedAnchorAt.delete(this.consumedAnchorAt.keys().next().value);
  }

  /** A translated cue is ready. `enText` is the English cue it belongs to (for anchors and bilingual mode). */
  enqueue({ cueId, zhText, enText = "", readyAtMs = this.now(), anchorKey = null, anchorKeys = null, ptsMs = null, capturedAtMs = null }) {
    if (!zhText || this.items.has(cueId) || this.finishedIds.has(cueId)) return null;
    const rawKeys = Array.isArray(anchorKeys) && anchorKeys.length
      ? anchorKeys
      : [anchorKey || normalizeAnchor(enText)];
    const keys = [...new Set(rawKeys.map((k) => normalizeAnchor(k)).filter(Boolean))];
    const key = keys[0] || "";
    const captureMs = Number.isFinite(capturedAtMs) ? capturedAtMs : null;
    let seen;
    let matchedKey = "";
    for (const candidateKey of keys) {
      const at = this.anchorByKey.get(candidateKey);
      if (at === undefined) continue;
      // Causality guard: a cue decoded from the live HLS lookahead stream at `captureMs` cannot
      // have appeared on screen minutes earlier — that entry belongs to an earlier repeated phrase.
      if (captureMs !== null && at < captureMs - ANCHOR_CAPTURE_GRACE_MS) continue;
      if (seen === undefined || at < seen) {
        seen = at;
        matchedKey = candidateKey;
      }
    }
    if (matchedKey) {
      this.anchorByKey.delete(matchedKey);
      this.recordConsumedAnchor(matchedKey, seen);
    }
    const item = {
      cueId,
      zhText,
      enText,
      anchorKey: key,
      anchorKeys: keys,
      anchorSeenAtMs: seen === undefined ? null : seen,
      readyAtMs,
      ptsMs: Number.isFinite(ptsMs) ? ptsMs : null,
      lagSec: 0,
      minHoldMs: 0,
      pacingMode: "on-time",
      displayState: "waiting",
      shownAtMs: null,
    };
    this.items.set(cueId, item);
    this.order.push(cueId);
    this.order.sort((a, b) => a - b);
    if (this.awaitingStartupSync && !this.startupFirstCueAtMs) this.startupFirstCueAtMs = readyAtMs;
    this.revision++;
    return item;
  }

  /** The player paused: hold what is on screen, show nothing new. */
  setPaused(paused) {
    this.paused = Boolean(paused);
    this.revision++;
  }

  /** Navigation, channel switch, a jump in the player: forget everything. */
  reset() {
    this.items.clear();
    this.order = [];
    this.finishedIds.clear();
    this.anchorByKey.clear();
    this.consumedAnchorAt.clear();
    this.showing = null;
    this.anchorsSeen = 0;
    this.awaitingStartupSync = false;
    this.startupFirstCueAtMs = 0;
    this.revision++;
  }

  /** What the overlay should draw right now, or null for nothing. */
  tick(atMs = this.now()) {
    if (this.paused) return this.showing ? this.view(this.showing) : null;
    if (this.showing) {
      const sinceShown = atMs - this.shownAtMs;
      const head = this.head();
      const hold = this.holdMsFor(this.showing, this.depth());
      const nextReady = this.isReadyToShow(head, atMs);
      if (!nextReady) {
        // Nothing is ready to replace it (a pause in the speech, an ad break, a slow turn): keep the
        // line readable instead of blanking the screen, but never longer than the idle window.
        if (sinceShown < Math.max(hold, this.idleClearMs)) return this.view(this.showing);
      } else if (this.strictMinHoldOnTime) {
        // A ready next cue still waits for the full character-proportional hold: no 400 ms flash.
        if (sinceShown < hold) return this.view(this.showing);
      } else {
        // Legacy behaviour: an on-time cue whose caption is on screen right now may replace it early.
        const fresh = Boolean(head.anchorSeenAtMs !== null && atMs - head.anchorSeenAtMs <= ON_TIME_WINDOW_MS);
        if (sinceShown < hold && !(fresh && sinceShown >= MIN_FLASH_MS)) return this.view(this.showing);
      }
      // A cue that has been read is done with: drop it now, so two hours of playback keeps a bounded
      // map and every scan of the queue stays short.
      const done = this.showing;
      done.displayState = "completed";
      this.forget(done.cueId);
      this.showing = null;
      this.revision++;
    }
    if (this.awaitingStartupSync) {
      // Startup live-sync: before showing the first subtitle of a live attach/resume, jump straight
      // to the current on-screen caption rather than racing through unseen pre-playback HLS history.
      let latestAnchored = null;
      for (const cueId of this.order) {
        const item = this.items.get(cueId);
        if (item && item.displayState === "waiting" && item.anchorSeenAtMs !== null) {
          latestAnchored = item;
        }
      }
      if (latestAnchored) {
        let droppedStartup = 0;
        for (const cueId of [...this.order]) {
          if (cueId >= latestAnchored.cueId) break;
          const item = this.items.get(cueId);
          if (!item || item.displayState !== "waiting") continue;
          if (item.anchorSeenAtMs === null || atMs - item.anchorSeenAtMs > STARTUP_SYNC_MAX_LAG_MS) {
            item.displayState = "skipped";
            this.forget(cueId);
            droppedStartup++;
          }
        }
        if (droppedStartup) this.revision++;
      } else if (this.order.length) {
        const waitedSince = this.startupFirstCueAtMs || atMs;
        if (!this.startupFirstCueAtMs) this.startupFirstCueAtMs = atMs;
        // Wait briefly for the first real on-screen anchor rather than showing pre-playback history
        // whose PTS is already in the past; fall back after STARTUP_SYNC_FALLBACK_MS if no anchor ever arrives.
        if (atMs - waitedSince < STARTUP_SYNC_FALLBACK_MS) return null;
        const keepFrom = Math.max(0, this.order.length - 2);
        for (const cueId of this.order.slice(0, keepFrom)) {
          const item = this.items.get(cueId);
          if (!item || item.displayState !== "waiting") continue;
          item.displayState = "skipped";
          this.forget(cueId);
        }
        this.awaitingStartupSync = false;
        this.revision++;
      }
    }
    // Overload: skip the backlog that is more than overloadSkipSeconds behind the picture.
    let skipped = 0;
    let head = this.head();
    // How far behind the picture the backlog was (for the runtime logs): the lag of the first cue to go.
    const lagSec = head ? Math.round(this.lagOf(head, atMs) / 100) / 10 : 0;
    while (head && this.lagOf(head, atMs) > this.overloadMs) {
      head.displayState = "skipped";
      head.pacingMode = "overload-skip";
      this.forget(head.cueId);
      this.skippedCount++;
      skipped++;
      head = this.head();
    }
    if (skipped) {
      this.revision++;
      if (this.onNotice) this.onNotice({ messageZh: `字幕积压过多，已跳过 ${skipped} 条旧字幕`, seconds: skipped, lagSec });
    }
    let next = this.head();
    if (!next) return null;
    // Its English caption has not been on screen yet: the cue waits for that moment (on-time). Two
    // escapes keep it from waiting forever: the expected on-screen time of its presentation stamp
    // (learned from the anchors), or — when that is not known — a bounded wait, but only once anchors
    // have proved that the caption line is updating at all.
    if (!this.isReadyToShow(next, atMs)) return null;
    if (next.anchorSeenAtMs === null) next.pacingMode = "elastic-delayed";
    next = this.mergeReadyFollowers(next, atMs);
    next.displayState = "showing";
    next.shownAtMs = atMs;
    this.shownAtMs = atMs;
    next.minHoldMs = this.holdMsFor(next, this.depth());
    next.lagSec = Math.round(this.lagOf(next, atMs)) / 1000;
    // A cue that reaches the screen with its caption (give or take a quarter second) is on time.
    next.pacingMode = next.anchorSeenAtMs !== null && next.lagSec <= 0.25 ? "on-time" : "elastic-delayed";
    this.showing = next;
    if (this.awaitingStartupSync) this.awaitingStartupSync = false;
    this.lastCueAtMs = atMs;
    this.revision++;
    return this.view(next);
  }

  /** Lag of a cue: how long ago its English caption was on screen; before that, how long it has waited. */
  lagOf(item, atMs) {
    if (item.anchorSeenAtMs !== null) return atMs - item.anchorSeenAtMs;
    return Math.max(0, atMs - item.readyAtMs);
  }

  /** Sanity-bounded PTS-derived expected display time, or null when absent or clearly poisoned. */
  expectedOf(item, atMs = this.now()) {
    const expected = this.expectedShowAtMs ? this.expectedShowAtMs(item) : null;
    if (expected === null || expected === undefined || !Number.isFinite(expected)) return null;
    // Live HLS captions never legitimately lead playback by more than MAX_EXPECTED_LEAD_MS (30 s):
    // a far-future projection means a PTS jump/discontinuity or duplicate-text collision.
    if (expected - atMs > MAX_EXPECTED_LEAD_MS) return null;
    return expected;
  }

  /** True when a later waiting cue already appeared on screen (the picture has moved past `item`). */
  hasLaterAnchoredCue(item) {
    if (!item) return false;
    for (const cueId of this.order) {
      if (cueId <= item.cueId) continue;
      const later = this.items.get(cueId);
      if (later && later.displayState === "waiting" && later.anchorSeenAtMs !== null) return true;
    }
    return false;
  }

  /** Is the head of the queue due on screen now? (Its caption is on screen, a later cue already
   *  appeared on screen, its sanity-bounded expected time came, or the bounded anchor wait passed.) */
  isReadyToShow(item, atMs) {
    if (!item || item.displayState !== "waiting") return false;
    if (item.anchorSeenAtMs !== null) return true;
    if (this.hasLaterAnchoredCue(item)) return true;
    const expected = this.expectedOf(item, atMs);
    if (expected !== null) return expected <= atMs;
    if (this.anchorsSeen > 0) return atMs - item.readyAtMs >= ANCHOR_WAIT_MS;
    return atMs - item.readyAtMs >= NO_ANCHOR_FALLBACK_MS;
  }

  /** Wall-clock time (epoch ms) at which a cue is due on screen, or null when only stream PTS is known. */
  wallTimeOf(item, atMs = this.now()) {
    if (item.anchorSeenAtMs !== null && item.anchorSeenAtMs !== undefined) return item.anchorSeenAtMs;
    return this.expectedOf(item, atMs);
  }

  /** Time span between two cues in the same clock domain (never mixing stream PTS with epoch ms). */
  gapBetweenMs(a, b) {
    if (Number.isFinite(a.ptsMs) && Number.isFinite(b.ptsMs)) return b.ptsMs - a.ptsMs;
    if (a.anchorSeenAtMs !== null && b.anchorSeenAtMs !== null) return b.anchorSeenAtMs - a.anchorSeenAtMs;
    const wallA = this.wallTimeOf(a);
    const wallB = this.wallTimeOf(b);
    if (wallA !== null && wallB !== null) return wallB - wallA;
    return b.readyAtMs - a.readyAtMs;
  }

  /**
   * Display-layer short-cue merging: when the next line is unfinished or very short, join already-
   * translated lines right behind it (up to three cues in total) so a 3-character tail does not
   * flash alone. Works both when catching up (anchored backlog) and when running on time (already-
   * translated HLS lookahead lines within MERGE_LOOKAHEAD_MS). Never waits for untranslated speech.
   */
  mergeReadyFollowers(next, atMs) {
    if (!this.displayMergeEnabled) return next;
    const isFilteredPlaceholder = (text) => String(text || "").trim() === "无法翻译";
    if (isFilteredPlaceholder(next.zhText)) return next;
    const mergeCap = this.subtitleLayoutMode === "rollup" ? Math.min(this.displayMergeMaxChars, 26) : this.displayMergeMaxChars;
    let mergedCount = 1;
    let last = next;
    for (const cueId of [...this.order]) {
      if (mergedCount >= 3) break;
      const follower = this.items.get(cueId);
      if (!follower || follower.displayState !== "waiting" || follower === next) continue;
      if (isFilteredPlaceholder(follower.zhText)) break;
      // Already due on screen, OR already translated from HLS lookahead within a few seconds ahead.
      if (!this.isReadyToShow(follower, atMs)) {
        const wall = this.wallTimeOf(follower);
        if (wall !== null) {
          if (wall - atMs > MERGE_LOOKAHEAD_MS) break;
        } else if (Number.isFinite(next.ptsMs) && Number.isFinite(follower.ptsMs)) {
          const span = follower.ptsMs - next.ptsMs;
          if (span < 0 || span > MERGE_LOOKAHEAD_MS) break;
        } else {
          break; // unanchored line with no known presentation time: do not guess
        }
      }
      // A silence, an ad break or a far-future line ends the chain.
      const gap = this.gapBetweenMs(last, follower);
      if (Math.abs(gap) > MERGE_MAX_GAP_MS) break;
      const zhText = joinZhFragments(next.zhText, follower.zhText);
      if (zhText.length > mergeCap) break;
      const unfinished = !SENTENCE_END.test(next.zhText.trim());
      const short = next.zhText.length <= this.displayMergeShortThreshold
        || follower.zhText.length <= this.displayMergeShortThreshold;
      if (!unfinished && !short) break;
      next.zhText = zhText;
      next.enText = next.enText && follower.enText ? next.enText + " " + follower.enText : (next.enText || follower.enText);
      follower.displayState = "completed";
      this.forget(follower.cueId); // finished for good: a re-sent batch or late anchor cannot replay it
      mergedCount++;
      last = follower;
    }
    return next;
  }

  head() {
    for (const cueId of this.order) {
      const item = this.items.get(cueId);
      if (item && item.displayState === "waiting") return item;
    }
    return null;
  }

  /** Drop a cue that reached an end state (shown, skipped): it takes no more room in the queue. */
  forget(cueId) {
    this.items.delete(cueId);
    const index = this.order.indexOf(cueId);
    if (index >= 0) this.order.splice(index, 1);
    this.finishedIds.add(cueId);
    if (this.finishedIds.size > 1000) this.finishedIds.delete(this.finishedIds.values().next().value);
  }

  depth() {
    return this.order.reduce((count, cueId) => {
      const item = this.items.get(cueId);
      return item && item.displayState === "waiting" ? count + 1 : count;
    }, 0);
  }

  view(item) {
    return {
      cueId: item.cueId,
      zhText: item.zhText,
      enText: item.enText,
      pacingMode: item.pacingMode,
      lagSec: item.lagSec,
      minHoldMs: item.minHoldMs,
    };
  }

  /** Counts for the HUD. */
  stats() {
    const waiting = this.depth();
    return {
      waiting,
      showing: this.showing ? this.showing.cueId : null,
      skipped: this.skippedCount,
      lagSec: this.showing ? this.showing.lagSec : null,
    };
  }
}

/** Anchor key of an English caption: lower-case letters and digits only (same rule as CaptionCue). */
export function normalizeAnchor(text) {
  return String(text || "").toLowerCase().replace(/[^a-z0-9]+/g, "");
}

/** A line that ends a sentence (optionally followed by closing quotes/brackets). */
const SENTENCE_END = /[。！？!?…][”’」』"')\]]*$/;
/** Merging never bridges a pause longer than this (silence, ad break, far-future line). */
const MERGE_MAX_GAP_MS = 8000;
/** On-time lookahead lines (already translated from HLS lead) may join up to this far ahead. */
const MERGE_LOOKAHEAD_MS = 6000;
/** How long a single roll-up line lingers on the top row before a repeat counts as a new utterance. */
const ROLLUP_STAY_MS = 15000;
/** A cue decoded from live HLS lookahead cannot have aired much before it was captured. */
const ANCHOR_CAPTURE_GRACE_MS = 15000;
/** Live HLS lookahead never legitimately places a cue further ahead than this; beyond it is PTS drift. */
const MAX_EXPECTED_LEAD_MS = 30000;
/** Safety valve when .jw-captions never emits any anchor mutations on a channel. */
const NO_ANCHOR_FALLBACK_MS = 18000;
/** During startup live-sync, silently skip warm-up cues already further behind the screen than this. */
const STARTUP_SYNC_MAX_LAG_MS = 6000;
/** Safety valve: if .jw-captions never matches an anchor after the first cue arrives, display anyway. */
const STARTUP_SYNC_FALLBACK_MS = 12000;

/**
 * Join two Chinese fragments the way a subtitle reads: no space inside a Chinese sentence, one space
 * after a finished sentence or between two Latin words, and punctuation leads without a space.
 */
export function joinZhFragments(a, b) {
  const left = String(a || "").trim();
  const right = String(b || "").trim();
  if (!left) return right;
  if (!right) return left;
  if (/^[。，、！？；：,.!?;:…]/.test(right)) return left + right; // punctuation starts: glue it on
  if (SENTENCE_END.test(left)) return left + " " + right; // a finished sentence starts a new one
  if (/[A-Za-z0-9]$/.test(left) && /^[A-Za-z0-9]/.test(right)) return left + " " + right;
  return left + right;
}
