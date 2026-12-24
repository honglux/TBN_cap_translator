// Page orchestrator of the translation overlay, in the ISOLATED world:
//   playlist → 360p segments → CEA-608 cues → batches → the persistent session → Chinese subtitles.
// Everything that can fail (stream, host, translation) fails quietly: the video keeps playing and the
// HUD says what happened.
import { RECENT_CUE_CACHE, getPreset, shortcutAction } from "../shared/constants.js";
import { scriptureHintsFor } from "../shared/bible.js";
import { configStore, createConfigStore } from "../shared/storage.js";
import { isConfigured } from "../shared/validators.js";
import { normalizeAnchor, PacingEngine } from "../engine/pacing_engine.js";
import { CoalescingQueue } from "../engine/coalescing_queue.js";
import {
  HlsPoller, classifyPlaylistUrl, lowestRendition, parseMasterPlaylist, shouldAdoptPlaylist,
} from "../engine/hls_poller.js";
import { VodController } from "../engine/vod_controller.js";
import { StreamCueDecoder } from "../decoder/cea608_decoder.js";
import { StreamVttDecoder } from "../decoder/vtt_parser.js";
import { OverlayUi } from "./overlay_ui.js";
import { ChannelLabelOverlay } from "./channel_overlay.js";

const WORKER_URL = "src/decoder/decoder_worker.js";
/** Browser fast cache of translated card titles (title_manager.js TITLE_CACHE_KEY). */
const TITLE_CACHE_KEY = "tbnSubTitleCache";
const TICK_MS = 200;
const ANCHOR_OFFSETS = 9; // recent anchors averaged into the pts → wall-clock estimate
const OVERLOAD_REPORT_MS = 15000; // one overload_skip log entry per stretch of falling behind, not one per cue
/** An episode is only called caption-less once it has been playing this long without any track. */
const NO_CAPTIONS_GRACE_MS = 2500;
/** On first live playlist poll, keep only this many newest seconds near the live edge (~15-19 s lead). */
const LIVE_INITIAL_KEEP_SEC = 18;
const VOD_KINDS = Object.freeze(["vod-vtt", "vod-vtt-hls"]);

const normalize = (text) => String(text || "").split(/\r?\n/).map((line) => line.replace(/\s+/g, " ").trim()).filter(Boolean).join("\n");

export class PageTranslator {
  constructor() {
    this.store = configStore || createConfigStore(chrome.storage.local);
    this.config = null;
    this.port = null;
    this.worker = null;
    this.poller = null;
    this.ui = null;
    this.channelLabels = null; // elder-friendly Chinese card labels on TBN+ browse pages
    this.active = false;
    this.attaching = false;
    this.channelSlug = "";
    this.recentCues = [];
    this.cueByKey = new Map();
    this.cueById = new Map();
    this.anchorOffsets = [];
    this.startupFloorCueId = 0; // earliest cue seen on screen while syncing a fresh live attach
    this.lastAnchorText = "";
    this.anchorObserver = null;
    this.tickTimer = null;
    this.pendingCues = 0; // cues handed to the host, not yet translated
    this.sessionId = "";
    this.turnStage = "idle";
    this.statusText = "";
    this.anchorSeen = 0; // caption changes on screen
    this.anchorMatched = 0; // of those, the ones that belonged to a decoded cue
    this.statusBad = false;
    this.hostState = "offline";
    this.telemetry = [];
    this.lastRecord = null;
    this.lastPlayerState = ""; // "playing", "paused", "idle"…
    this.pausedAtMs = 0; // when the picture paused, to skip the unwatched stretch on resume
    this.playlistByChannel = new Map(); // channelSlug -> StreamPlaylistDescriptor seen for that channel
    this.lastPlaylist = null; // the descriptor of the stream currently followed
    this.lastPlaylistUrl = "";
    this.activeStream = null; // { kind: "cea608" | "webvtt", source, playlistUrl, variantUrl }
    this.vttDecoder = null; // StreamVttDecoder for WebVTT (FAST) channels
    this.masterResolveToken = 0; // guards an in-flight master-playlist fetch against stale results
    this.hasChineseOutput = false; // native captions are hidden only after the first Chinese line
    this.overloadReportedAtMs = 0; // when the last overload_skip entry went to the runtime logs
    this.overloadSkipped = 0; // cues skipped since then, reported with the next entry
    // What is playing. A live channel keeps the pipeline above; an on-demand episode (research R20,
    // FR-026/FR-027) has its own below it, and the two never share a stream.
    this.mediaMode = "live"; // "live" | "vod"
    this.mediaId = "";
    this.adPlaying = false;
    this.hasCaptionTrack = false;
    this.durationSec = 0;
    this.vodCaptionUrl = ""; // the English sidecar the player's own playlist item names
    this.vodTracksReady = false;
    this.vod = null; // VodController of the episode being watched
    this.vodTrack = null; // { url, kind } it was started from
    this.vodLine = null; // what it last drew
    this.vodNoCaptions = ""; // "" | "no-caption-track" | "empty-track", once per episode
    this.noCaptionsSinceMs = 0; // when the episode was first seen playing without any caption track
    this.positionMs = null; // the episode's last reported position…
    this.positionAtMs = 0; // …and when it was reported (it moves on by the wall clock in between)
    this.setStatus("准备中", false);
  }

  async start() {
    this.config = await this.store.load();
    this.buildUi();
    // Homepage / View All / channel-switcher card labels: independent of the translation Master
    // Switch (config.enabled) — an elder browsing channels keeps the labels even with translation off.
    this.channelLabels = new ChannelLabelOverlay({
      onMissingTitles: (items) => this.requestCardTitles(items),
    });
    await this.loadTitleCache();
    this.channelLabels.setEnabled(this.config.channelLabelsEnabled !== false);
    this.installTitleCacheSync();
    this.syncTitleCache();
    this.installListeners();
    this.installShortcuts();
    if (this.config.enabled) this.watchPage();
  }

  // ---------- dynamic card titles (002-dynamic-card-titles) ----------

  /** Cold-start instant load of already saved dynamic titles from chrome.storage.local. */
  async loadTitleCache() {
    if (typeof chrome === "undefined" || !chrome.storage || !chrome.storage.local) return;
    try {
      const stored = await chrome.storage.local.get(TITLE_CACHE_KEY);
      const cache = stored && stored[TITLE_CACHE_KEY];
      if (this.channelLabels) this.channelLabels.setDynamicTitles(cache || null);
    } catch {
      // cache unavailable: pinned labels still render
    }
  }

  /** Cross-tab live updates: newly persisted titles render on every open TBN+ tab. */
  installTitleCacheSync() {
    if (typeof chrome === "undefined" || !chrome.storage || !chrome.storage.onChanged
      || typeof chrome.storage.onChanged.addListener !== "function") return;
    this.titleCacheListener = (changes, areaName) => {
      if (areaName !== undefined && areaName !== "local") return;
      if (!changes || !changes[TITLE_CACHE_KEY]) return;
      if (this.channelLabels) this.channelLabels.setDynamicTitles(changes[TITLE_CACHE_KEY].newValue || null);
    };
    chrome.storage.onChanged.addListener(this.titleCacheListener);
  }

  /** One-shot best-effort hydration from <workspace>/title_translations.json via the worker. */
  syncTitleCache() {
    if (!this.config || this.config.channelLabelsEnabled === false || !isConfigured(this.config)) return;
    if (typeof chrome === "undefined" || !chrome.runtime || typeof chrome.runtime.sendMessage !== "function") return;
    try {
      const pending = chrome.runtime.sendMessage({ type: "SYNC_TITLE_CACHE", payload: {} });
      if (pending && typeof pending.catch === "function") pending.catch(() => {});
    } catch {
      // offline/unconfigured degradation is silent
    }
  }

  /** Hand the batched untranslated Home Top-3 cards to the background [TBN-Title] coordinator. */
  requestCardTitles(items) {
    if (!items || !items.length) return;
    if (!this.config || this.config.channelLabelsEnabled === false || !isConfigured(this.config)) return;
    if (typeof chrome === "undefined" || !chrome.runtime || typeof chrome.runtime.sendMessage !== "function") return;
    const payload = {
      items: items.map((item) => ({
        cardKey: item.cardKey,
        titleEn: item.titleEn,
        shelfTitle: item.shelfTitle || "",
        cardKind: item.cardKind || "unknown",
        mediaId: item.mediaId || "",
        slug: item.slug || "",
        rowIndex: Number.isInteger(item.rowIndex) ? item.rowIndex : 0,
      })),
    };
    try {
      const pending = chrome.runtime.sendMessage({ type: "REQUEST_CARD_TITLES", payload });
      if (pending && typeof pending.catch === "function") pending.catch(() => {});
    } catch {
      // silent: untranslated cards simply stay as English posters
    }
  }

  // ---------- page plumbing ----------

  watchPage() {
    if (this.watching) return;
    this.watching = true;
    window.addEventListener("message", (event) => {
      if (event.source !== window) return;
      const message = event.data;
      if (!message || message.source !== "tbn-sub-main") return;
      if (message.type === "PLAYER_STATE") this.onPlayerState(message.payload);
      if (message.type === "PLAYER_TIME") this.onPlayerTime(message.payload);
      if (message.type === "PLAYLIST_FALLBACK_URL") this.onPlaylist(message.payload);
    });
    window.postMessage({ source: "tbn-sub-content", type: "REQUEST_PLAYER_STATE" }, "*");
    window.postMessage({ source: "tbn-sub-content", type: "ENSURE_CAPTIONS_ON" }, "*");
  }

  /** The stylesheet: the native captions are hidden by it and the overlay is drawn with it. */
  injectStyles() {
    const id = "tbnsub-stylesheets";
    if (document.getElementById(id)) return;
    const link = document.createElement("link");
    link.id = id;
    link.rel = "stylesheet";
    link.href = chrome.runtime.getURL("src/content/overlay.css");
    (document.head || document.documentElement).appendChild(link);
  }

  buildUi() {
    this.injectStyles();
    this.ui = new OverlayUi({
      "toggle-translation": () => this.toggleTranslation(),
      "cycle-display-mode": () => this.cycleDisplayMode(),
      "new-program": () => this.newProgram(),
      "compact-context": () => this.compactContext(),
      settings: () => chrome.runtime.sendMessage({ type: "OPEN_OPTIONS" }),
      "toggle-hud": () => this.toggleHud(),
      "export-logs": () => this.exportLogs(),
    });
    this.ui.setState(this.barState());
    this.ui.setHudVisible(Boolean(this.config && this.config.hudVisible));
  }

  installListeners() {
    document.addEventListener("fullscreenchange", () => this.ui && this.ui.refollow(), true);
    window.addEventListener("pagehide", () => {
      this.detach("unload");
      if (this.channelLabels) this.channelLabels.stop();
      if (this.titleCacheListener && typeof chrome !== "undefined" && chrome.storage && chrome.storage.onChanged) {
        try {
          chrome.storage.onChanged.removeListener(this.titleCacheListener);
        } catch {
          // page is going away anyway
        }
      }
    });
    this.store.onChanged((config, previous) => {
      const wasEnabled = this.config && this.config.enabled;
      const wasConfigured = isConfigured(this.config || {});
      const wasLabelsEnabled = this.config ? this.config.channelLabelsEnabled !== false : true;
      const previousConfig = previous || this.config || {};
      const previousWorkspace = previousConfig.workspaceId || "";
      const previousBaseUrl = previousConfig.dshBaseUrl || "";
      this.config = config;
      const labelsEnabled = config.channelLabelsEnabled !== false;
      if (this.channelLabels) {
        if (labelsEnabled && !wasLabelsEnabled) this.channelLabels.resetSubmitted();
        this.channelLabels.setEnabled(labelsEnabled);
      }
      if (labelsEnabled) {
        const hostChanged = config.workspaceId !== previousWorkspace || config.dshBaseUrl !== previousBaseUrl;
        if (wasLabelsEnabled && isConfigured(config) && (!wasConfigured || hostChanged)) {
          // Settings became usable (or moved to another workspace/host) while a browse tab is open:
          // hydrate the workspace titles and rescan without a page reload.
          if (this.channelLabels) this.channelLabels.resetSubmitted();
          this.syncTitleCache();
          if (this.channelLabels) this.channelLabels.scan();
        } else if (!wasLabelsEnabled) {
          this.syncTitleCache();
        }
      }
      if (this.ui) {
        this.ui.setState(this.barState());
        this.ui.setHudVisible(Boolean(config.hudVisible));
      }
      if (this.engine) this.engine.syncConfig(config);
      if (this.queue) {
        const preset = getPreset(config.activePresetId) || getPreset("balanced-hq");
        this.queue.configure({
          minBatchCues: preset.minBatchCues,
          maxBatchCues: preset.maxBatchCues,
          coalesceWaitMs: preset.coalesceWaitMs,
          bibleLookupMode: preset.bibleLookupMode,
          hintLookup: (cues) => this.scriptureHints(cues),
          sentenceBoundaryEnabled: config.sentenceBoundaryEnabled !== false,
          sentenceHoldMs: Number.isInteger(config.sentenceHoldMs) ? config.sentenceHoldMs : 2500,
        });
      }
      if (this.vod) this.configureVod(this.vod);
      if (config.enabled && !wasEnabled) {
        this.watchPage();
        window.postMessage({ source: "tbn-sub-content", type: "REQUEST_PLAYER_STATE" }, "*");
      }
      if (!config.enabled) this.teardownTranslation();
      // The service was turned back on (or the first key/workspace entered) in the settings page
      // while the broadcast is already playing: start translating now instead of waiting for a reload.
      if (config.enabled && isConfigured(config) && (!wasEnabled || !wasConfigured) && !this.active && this.isPlaying()) this.attach();
    });
  }

  installShortcuts() {
    window.addEventListener("keydown", (event) => {
      const action = shortcutAction(event);
      if (!action) return;
      event.preventDefault();
      event.stopPropagation();
      if (this.ui) this.ui.revealBar();
      const actions = {
        "toggle-translation": () => this.toggleTranslation(),
        "cycle-display-mode": () => this.cycleDisplayMode(),
        "toggle-hud": () => this.toggleHud(),
        "new-program": () => this.newProgram(),
        "compact-context": () => this.compactContext(),
      };
      if (actions[action]) actions[action]();
    }, true);
  }

  onPlayerState(state) {
    if (!state || !state.onLivePage) {
      if (this.active) this.detach("nav-away");
      return;
    }
    // What is playing now. A player that has not loaded an item yet says "unknown" (between two
    // episodes, for instance): the page keeps the mode it had until the player says otherwise — it
    // is not playing then, so nothing attaches on that word.
    const nextMode = state.mediaMode === "vod" ? "vod" : state.mediaMode === "live" ? "live" : this.mediaMode;
    const nextSlug = state.channelSlug || this.channelSlug;
    const nextMediaId = String(state.mediaId || "");
    // Another episode of the same series page, or a switch between a live channel and an on-demand
    // item: the previous one's stream (and its whole timeline) goes before the new one attaches.
    // Two live items keep the rule they always had: only a change of channel is a switch.
    const otherEpisode = this.active && nextMode === "vod" && this.mediaMode === "vod" && Boolean(nextMediaId)
      && nextMediaId !== this.mediaId;
    const otherMode = this.active && nextMode !== this.mediaMode;
    if ((this.channelSlug && nextSlug !== this.channelSlug) || otherEpisode || otherMode) {
      // Same-tab channel switch: drop the previous channel's stream before attaching the new one.
      if (this.active) this.detach("channel-switch");
      this.playlistByChannel.delete(this.channelSlug);
    }
    this.mediaMode = nextMode;
    this.mediaId = nextMediaId;
    this.adPlaying = Boolean(state.adPlaying);
    this.hasCaptionTrack = Boolean(state.hasCaptionTrack);
    this.durationSec = Number(state.durationSec) > 0 ? Number(state.durationSec) : 0;
    this.vodCaptionUrl = nextMode === "vod" ? String(state.vodCaptionUrl || "") : "";
    this.vodTracksReady = nextMode === "vod" ? Boolean(state.vodTracksReady) : false;
    this.channelSlug = nextSlug;
    this.lastPlayerState = state.state || "";
    const host = document.querySelector(".jwplayer");
    if (!host) return;
    this.ui.mount(host);
    // The native caption line is the live pipeline's playback anchor; an episode needs no anchor.
    if (nextMode !== "vod") this.observeAnchors(host);
    else this.disconnectAnchorObserver();
    if (this.engine) this.engine.setPaused(state.state !== "playing");
    this.applyPlaybackState();
    if (state.state === "playing" && this.config.enabled && !this.active && !this.attaching) this.attach();
    // The player's playlist item named the episode's captions a moment after the attach: start them.
    if (nextMode === "vod" && this.active && !this.vod && !this.attaching) this.startVod();
    if ((!state.hasCaptionTrack || !state.captionsActive) && this.config && this.config.enabled) {
      window.postMessage({ source: "tbn-sub-content", type: "ENSURE_CAPTIONS_ON" }, "*");
    }
    this.ui.setState(this.barState());
  }

  /**
   * Where the episode is, four times a second while it plays and at once on a seek (contract §1,
   * PLAYER_TIME). On-demand only: a live stream has no position to follow.
   */
  onPlayerTime(payload) {
    if (this.mediaMode !== "vod" || !payload) return;
    const positionSec = Number(payload.positionSec);
    if (!Number.isFinite(positionSec) || positionSec < 0) return;
    if (payload.mediaId && this.mediaId && payload.mediaId !== this.mediaId) return; // a late report of another episode
    const adPlaying = Boolean(payload.adPlaying);
    // During an ad the player reports the ad's own clock: none of it is where the episode is.
    if (adPlaying && !payload.seeked) return;
    const seeked = Boolean(payload.seeked);
    this.adPlaying = adPlaying;
    this.positionMs = Math.round(positionSec * 1000);
    this.positionAtMs = Date.now();
    if (this.vod) this.vod.update(this.positionMs, { playing: this.isPlaying() && !adPlaying, adPlaying, seeked });
    if (this.active) this.paint();
  }

  /** The episode's position right now: the last one reported plus the wall time since (while playing). */
  vodPositionMs() {
    if (this.positionMs === null) return null;
    if (!this.isPlaying() || this.adPlaying) return this.positionMs;
    const endMs = this.durationSec > 0 ? this.durationSec * 1000 : Infinity;
    return Math.min(endMs, this.positionMs + (Date.now() - this.positionAtMs));
  }

  /** True while the player is actually playing (a paused broadcast must cost nothing). */
  isPlaying() {
    return this.lastPlayerState === "playing";
  }

  /**
   * Paused playback pulls no new segments and dispatches no new batch: the live edge moves on, the
   * stream does not, so caption decoding would only burn tokens on speech nobody is watching.
   */
  applyPlaybackState() {
    const playing = this.isPlaying();
    if (this.poller) {
      if (playing) this.resumePoller();
      else {
        this.pausedAtMs = this.pausedAtMs || Date.now();
        this.poller.stop();
      }
    }
    if (!playing) this.pausedAtMs = this.pausedAtMs || Date.now();
    if (this.queue) {
      if (playing) this.queue.resume();
      else this.queue.pause();
    }
    // An episode has neither poller nor queue: its timeline is told whether the picture moves.
    if (this.vod) this.vod.update(this.positionMs, { playing: playing && !this.adPlaying, adPlaying: this.adPlaying });
  }

  /** Resume the stream where the picture is: a longer pause skips the segments nobody watched. */
  resumePoller() {
    const poller = this.poller;
    if (!poller) return;
    const gapMs = this.pausedAtMs ? Date.now() - this.pausedAtMs : 0;
    this.pausedAtMs = 0;
    if (gapMs > 5000) {
      // A longer pause jumps back to the live edge: drop pre-pause queues and anchor clock offsets
      // so stale pre-pause cues never trigger bogus overload skips when playback resumes.
      if (this.queue) this.queue.flush();
      if (this.engine) {
        this.engine.reset();
        this.engine.beginStartupSync();
      }
      this.startupFloorCueId = 0;
      this.anchorOffsets = [];
      poller.skipListed().finally(() => {
        if (this.poller === poller && this.isPlaying()) poller.start();
      });
      return;
    }
    poller.start();
  }

  disconnectAnchorObserver() {
    if (!this.anchorObserver) return;
    try {
      this.anchorObserver.observer.disconnect();
    } catch {
      // already disconnected
    }
    this.anchorObserver = null;
    this.lastAnchorText = "";
  }

  /** Watch the native caption line: it is the moment the picture reaches a cue (the anchor). */
  observeAnchors(host) {
    const target = host.querySelector(".jw-captions") || host;
    if (this.anchorObserver && this.anchorObserver.target === target) return;
    if (this.anchorObserver) this.anchorObserver.observer.disconnect();
    const read = () => {
      const element = host.querySelector(".jw-captions");
      const text = element && element.innerText ? normalize(element.innerText) : "";
      if (!text || text === this.lastAnchorText) return;
      this.lastAnchorText = text;
      this.onAnchor(text);
    };
    const observer = new MutationObserver(read);
    observer.observe(target, { childList: true, subtree: true, characterData: true });
    this.anchorObserver = { observer, target };
    read();
  }

  onAnchor(text) {
    if (!this.engine) return;
    const key = normalizeAnchor(text);
    if (!key) return;
    this.anchorSeen++;
    const now = Date.now();
    const anchored = this.engine.noteAnchor(text, now);
    if (anchored) this.anchorMatched++;
    if (this.engine.awaitingStartupSync) {
      // While aligning to the live playhead on channel open/resume, prune unseen pre-playhead cues
      // still sitting in the translation queue so we neither pay to translate nor replay them.
      const lineKeys = [key];
      if (text.includes("\n")) {
        for (const line of text.split("\n")) {
          const lineKey = normalizeAnchor(line);
          if (lineKey && !lineKeys.includes(lineKey)) lineKeys.push(lineKey);
        }
      }
      const floorCue = anchored
        ? this.cueById.get(anchored.cueId)
        : this.recentCues.find((item) => lineKeys.includes(item.normalizedText));
      if (floorCue && floorCue.cueId > this.startupFloorCueId) {
        this.startupFloorCueId = floorCue.cueId;
        if (this.queue) {
          const dropped = this.queue.dropBefore(this.startupFloorCueId);
          if (dropped) this.pendingCues = Math.max(0, this.pendingCues - dropped);
        }
      }
    }
    // Prefer the exact matched cueId over cueByKey so a repeated phrase ("Amen.") never feeds a
    // stale PTS from minutes earlier into anchorOffsets.
    let cue = anchored ? this.cueById.get(anchored.cueId) : null;
    const freshKeyCue = (candidateKey) => {
      const hit = this.cueByKey.get(candidateKey);
      if (!hit) return null;
      if (Number.isFinite(hit.capturedAtMs) && now - hit.capturedAtMs > 45000) return null;
      return hit;
    };
    if (!cue) cue = freshKeyCue(key);
    if (!cue && text.includes("\n")) {
      const lines = text.split("\n");
      for (let i = lines.length - 1; i >= 0 && !cue; i--) cue = freshKeyCue(normalizeAnchor(lines[i]));
    }
    if (cue && Number.isFinite(cue.pts90k)) {
      // Learn when this broadcast puts a cue's pts on screen, so a cue whose caption text never
      // matched on screen can still be placed in time.
      const offset = now - (cue.pts90k / 90000) * 1000;
      if (this.anchorOffsets.length) {
        const sorted = [...this.anchorOffsets].sort((a, b) => a - b);
        const median = sorted[Math.floor(sorted.length / 2)];
        // An ad break or program switch shifts the stream's PTS base by seconds or hours: keeping
        // pre-break offsets would project new cues into the future and freeze the queue.
        if (Math.abs(offset - median) > 15000) this.anchorOffsets = [];
      }
      this.anchorOffsets.push(offset);
      if (this.anchorOffsets.length > ANCHOR_OFFSETS) this.anchorOffsets.shift();
    }
    this.paint();
  }

  /** Epoch ms at which the picture should reach this cue, from the anchors seen so far. */
  expectedShowAtMs(item) {
    if (!this.anchorOffsets.length) return null;
    // Look up by cueId (or the item's own ptsMs), NEVER cueByKey: a later duplicate phrase must
    // not overwrite this cue's timestamp into the future.
    const cue = this.cueById.get(item.cueId);
    const ptsMs = cue && Number.isFinite(cue.pts90k) ? (cue.pts90k / 90000) * 1000
      : (Number.isFinite(item.ptsMs) ? item.ptsMs : null);
    if (ptsMs === null) return null;
    const sorted = [...this.anchorOffsets].sort((a, b) => a - b);
    const expected = sorted[Math.floor(sorted.length / 2)] + ptsMs;
    const now = Date.now();
    // Sanity bound: a live HLS caption never legitimately leads playback by > 30 s or trails by > 120 s.
    if (expected - now > 30000 || now - expected > 120000) return null;
    return expected;
  }

  // ---------- attaching and detaching ----------

  async attach() {
    if (this.attaching) return;
    this.attaching = true;
    try {
      if (!isConfigured(this.config)) {
        this.setStatus("未配置", true);
        this.ui.notify("请先在设置页填写 DSH 地址、API Key 和翻译工作区", 6);
        return;
      }
      this.connectPort();
      if (this.mediaMode === "vod") {
        // An episode's whole track exists up front: nothing to decode, nothing to pace,
        // but the display tick still drives position advancement, rewind redraws and no-captions checks.
        this.stopVod();
        this.ensureTickTimer();
      } else {
        this.startDecoder();
        this.startPacing();
        if (this.engine) this.engine.beginStartupSync();
      }
      this.attachAtMs = Date.now();
      this.startupFloorCueId = 0;
      this.pausedAtMs = 0; // a fresh attach starts from the live edge, not from an old pause
      this.hasChineseOutput = false; // native captions stay visible until the first Chinese line
      this.masterResolveToken += 1;
      this.port.postMessage({ type: "ATTACH_CHANNEL", payload: { channelSlug: this.channelSlug } });
      this.active = true;
      this.applyPlaybackState();
      // An episode's captions are named by the player's own playlist item (contract §1): start from
      // them first; a track that only a network request reveals follows through onPlaylist().
      if (this.mediaMode === "vod") this.startVod();
      // Ask the page's own sniffer for the playlist it already saw, and start from the cached one at
      // once: after a reload, a worker restart or a port reconnect there is nothing to wait for.
      window.postMessage({ source: "tbn-sub-content", type: "REQUEST_PLAYLIST_URL" }, "*");
      const cached = this.playlistByChannel.get(this.channelSlug) || this.lastPlaylist;
      if (cached) this.onPlaylist(cached);
      this.setStatus("准备中", false);
    } finally {
      this.attaching = false;
    }
  }

  detach(reason) {
    const wasActive = this.active;
    this.active = false;
    this.masterResolveToken += 1; // an in-flight master fetch must not revive this stream
    this.hasChineseOutput = false;
    this.stopTickTimer();
    this.disconnectAnchorObserver();
    this.stopVod(); // the episode's timeline and cache go with it; nothing more is sent for it
    if (this.poller) {
      this.poller.stop();
      this.poller = null;
    }
    this.activeStream = null;
    if (this.vttDecoder) this.vttDecoder.reset();
    if (this.worker) this.worker.postMessage({ type: "RESET_DECODER" });
    if (this.inlineDecoder) this.inlineDecoder.reset();
    if (this.queue) this.queue.flush();
    if (this.engine) this.engine.reset();
    if (this.ui) {
      this.ui.clearLine();
      this.ui.setState(this.barState());
    }
    if (wasActive && this.port) {
      try {
        this.port.postMessage({ type: "DETACH_CHANNEL", payload: { reason } });
      } catch {
        // the service worker is gone; it notices by itself
      }
    }
    if (reason === "nav-away" || reason === "channel-switch") {
      this.playlistByChannel.clear();
      this.lastPlaylist = null;
      this.lastPlaylistUrl = "";
    }
    this.recentCues = [];
    this.cueByKey.clear();
    this.cueById.clear();
    this.anchorOffsets = [];
    this.startupFloorCueId = 0;
    this.pendingCues = 0;
  }

  teardownTranslation() {
    this.detach("disabled");
    if (this.ui) this.ui.clearLine();
  }

  connectPort() {
    if (this.port) return;
    this.port = chrome.runtime.connect({ name: "tbn-sub-session" });
    this.port.onMessage.addListener((message) => this.onBackground(message));
    this.port.onDisconnect.addListener(() => {
      this.port = null;
      if (this.active) {
        this.setStatus("后台断开", true);
        setTimeout(() => {
          if (!this.active) return;
          this.connectPort();
          // A reconnected port starts as a stranger to the service worker: say which channel this is
          // and let it answer with the session status and the playlist it has on file.
          if (this.port) this.port.postMessage({ type: "ATTACH_CHANNEL", payload: { channelSlug: this.channelSlug } });
        }, 1500);
      }
    });
  }

  onBackground(message) {
    if (!message || typeof message !== "object") return;
    const payload = message.payload || {};
    switch (message.type) {
      case "PLAYLIST_CAPTURED":
        this.onPlaylist(payload);
        break;
      case "SESSION_STATUS":
        this.hostState = payload.hostState || "offline";
        this.sessionId = payload.session ? payload.session.sessionId : "";
        if (this.vod) this.vod.setSession(this.sessionId);
        this.setStatus(this.statusForHost(payload.hostState), payload.hostState !== "online");
        if (payload.messageZh) this.ui.notify(payload.messageZh, 5);
        break;
      case "TURN_STAGE":
        this.turnStage = payload.stage || "idle";
        if (this.queue && payload.batchId) this.queue.markStreaming(payload.batchId);
        break;
      case "CUE_TRANSLATED":
        // `batchId` lets an episode drop a cue that is still streaming for a batch of another one.
        this.onTranslatedCue(payload.translatedCue, payload.batchId);
        break;
      case "BATCH_FINISHED":
        this.onBatchFinished(payload);
        break;
      case "TELEMETRY_EXPORT":
        this.download(payload.filename, payload.text);
        break;
      default:
        break;
    }
  }

  statusForHost(state) {
    if (state === "online") {
      if (this.vodNoCaptions) return "无英文字幕";
      return this.sessionId ? "已连接" : "准备中";
    }
    return state === "auth-error" ? "Key 无效" : state === "workspace-error" ? "工作区错误" : "离线";
  }

  // ---------- stream ----------

  /** Payload from the sniffer / worker: { lowestUrl, variantUrl, kind, source } or a plain URL string. */
  normalizePlaylist(payload, variantUrl) {
    if (payload && typeof payload === "object") {
      // Keep an already-resolved media/subtitle URL (`lowestUrl` or `playlistUrl`) ahead of its
      // master `variantUrl`: re-normalizing a cached descriptor inside attach() must never replace
      // a resolved `.webvtt.m3u8` (or MediaTailor-wrapped `5.m3u8`) with its master manifest.
      const direct = payload.lowestUrl || payload.playlistUrl || "";
      const raw = payload.variantUrl || direct;
      if (!raw) return null;
      const classified = classifyPlaylistUrl(direct) || classifyPlaylistUrl(raw);
      const lowest = direct || (classified && classified.playlistUrl) || raw;
      return {
        kind: payload.kind || (classified && classified.kind) || "cea608",
        source: payload.source || (classified && classified.source) || "",
        playlistUrl: lowest,
        variantUrl: payload.variantUrl || raw,
      };
    }
    const raw = payload || variantUrl;
    if (!raw) return null;
    const classified = classifyPlaylistUrl(variantUrl || raw) || classifyPlaylistUrl(raw);
    if (classified) return classified;
    return { kind: "cea608", source: "", playlistUrl: lowestRendition(raw), variantUrl: variantUrl || raw };
  }

  onPlaylist(payload, variantUrl) {
    const info = this.normalizePlaylist(payload, variantUrl);
    if (!info) return;
    // Live and on-demand never share a stream: a live channel ignores the captions of an on-demand
    // item (a pre-roll's, say), and an episode ignores every live playlist the page still asks for.
    const vod = VOD_KINDS.includes(info.kind);
    if (vod !== (this.mediaMode === "vod")) return;
    this.lastPlaylist = info;
    this.lastPlaylistUrl = info.playlistUrl;
    if (this.channelSlug) this.playlistByChannel.set(this.channelSlug, info);
    if (vod) {
      // The track the player's own playlist item did not name: a request on the page revealed it.
      if (this.active && !this.vod) this.startVod(info);
      return;
    }
    if (info.kind === "master") {
      if (info.source === "mediatailor") return; // never fetch a MediaTailor master (R2 same-session rule)
      this.resolveMaster(info);
      return;
    }
    this.startStreamPoller(info);
  }

  /** A non-MediaTailor master playlist: read it once to find the WebVTT subtitles or lowest variant. */
  resolveMaster(master) {
    const current = this.activeStream;
    if (current && current.playlistUrl && !shouldAdoptPlaylist(current, master)) return;
    const token = (this.masterResolveToken += 1);
    fetch(master.playlistUrl, { cache: "no-store", credentials: "omit" })
      .then((response) => {
        if (!response.ok) throw new Error("master HTTP " + response.status);
        return response.text();
      })
      .then((text) => {
        if (token !== this.masterResolveToken || !this.active) return;
        const resolved = parseMasterPlaylist(text, master.playlistUrl);
        if (!resolved) return;
        const info = {
          kind: resolved.kind,
          source: master.source,
          playlistUrl: resolved.playlistUrl,
          variantUrl: master.playlistUrl,
        };
        this.lastPlaylist = info;
        this.lastPlaylistUrl = info.playlistUrl;
        if (this.channelSlug) this.playlistByChannel.set(this.channelSlug, info);
        this.startStreamPoller(info);
      })
      .catch((error) => console.warn("[TBN-Sub] 读取主播放列表失败", error && error.message ? error.message : error));
  }

  /** Start polling a caption media playlist: CEA-608 .ts (Worker / StreamCueDecoder) or WebVTT .vtt. */
  startStreamPoller(info) {
    if (!info || !info.playlistUrl) return;
    // An on-demand track is never polled like a live playlist, whatever mode the page happens to be in.
    if (VOD_KINDS.includes(info.kind)) {
      if (this.mediaMode === "vod" && this.active && !this.vod) this.startVod(info);
      return;
    }
    const same = this.poller && this.poller.playlistUrl === info.playlistUrl
      && this.activeStream && this.activeStream.kind === info.kind && this.activeStream.source === info.source;
    if (same) {
      if (this.isPlaying()) this.poller.start(); // a paused poller resumes on the same playlist without re-seeding
      return;
    }
    if (this.activeStream && !shouldAdoptPlaylist(this.activeStream, info)) return;
    if (this.poller) this.poller.stop();
    this.masterResolveToken += 1; // an older master resolution must not override this stream
    this.activeStream = { ...info };
    // The caption transport now in use belongs in the runtime logs: CEA-608 and WebVTT are not timed
    // the same way, which is what a latency investigation needs to know before anything else.
    this.reportRuntimeEvent({ kind: "stream_detected", streamKind: info.kind, reason: info.source || "" });
    if (info.kind === "webvtt") {
      if (!this.vttDecoder) this.vttDecoder = new StreamVttDecoder();
      const poller = new HlsPoller({
        playlistUrl: info.playlistUrl,
        initialKeepSec: LIVE_INITIAL_KEEP_SEC,
        fetchSegment: async (uri) => {
          const response = await fetch(uri, { cache: "no-store", credentials: "omit" });
          if (!response.ok) throw new Error("segment HTTP " + response.status);
          return response.text();
        },
        onSegment: (segment, text) => this.decodeVtt(segment, text),
        onError: (error) => console.warn("[TBN-Sub] 拉流失败", error && error.message ? error.message : error),
      });
      this.poller = poller;
      if (this.isPlaying()) poller.start();
      return;
    }
    const poller = new HlsPoller({
      playlistUrl: info.playlistUrl,
      initialKeepSec: LIVE_INITIAL_KEEP_SEC,
      fetchSegment: async (uri) => {
        const response = await fetch(uri, { cache: "no-store", credentials: "omit" });
        if (!response.ok) throw new Error("segment HTTP " + response.status);
        return response.arrayBuffer();
      },
      onSegment: (segment, buffer) => this.decode(segment, buffer),
      onError: (error) => console.warn("[TBN-Sub] 拉流失败", error && error.message ? error.message : error),
    });
    this.poller = poller;
    if (this.isPlaying()) poller.start();
  }

  /** One .vtt text segment → CaptionCue[] through the stateful WebVTT decoder. */
  decodeVtt(segment, text) {
    if (!this.vttDecoder) this.vttDecoder = new StreamVttDecoder();
    try {
      const result = this.vttDecoder.decodeSegment(text, {
        segmentSeq: segment.segmentSeq,
        segmentDurationSec: segment.durationSec,
        capturedAtMs: Date.now(),
        discontinuity: segment.discontinuity || 0,
      });
      if (result && result.cues && result.cues.length) {
        this.onDecoded({ type: "CUES_DECODED", segmentSeq: segment.segmentSeq, capturedAtMs: Date.now(), cues: result.cues });
      }
    } catch (error) {
      console.warn("[TBN-Sub] WebVTT 分片解码失败", String(error && error.message || error));
    }
  }

  /**
   * Decode off the main thread when Chrome allows it. A page may not start a worker whose script lives
   * in the extension (even a web-accessible one): then the segment is decoded inline, which costs a few
   * milliseconds per 3.2 s segment — measured, not assumed (Probe P8: median < 20 ms per 350 KB).
   */
  startDecoder() {
    if (this.worker || this.inlineDecoder) return;
    try {
      this.worker = new Worker(chrome.runtime.getURL(WORKER_URL), { type: "module" });
      this.worker.onmessage = (event) => this.onDecoded(event.data);
      this.worker.onerror = () => {
        console.warn("[TBN-Sub] 解码线程不可用，改用主线程解码");
        this.worker = null;
        this.inlineDecoder = new StreamCueDecoder();
      };
    } catch (error) {
      console.info("[TBN-Sub] 浏览器不允许从这里启动 Worker，改用主线程解码：", String(error && error.message || error));
      this.worker = null;
      this.inlineDecoder = new StreamCueDecoder();
    }
  }

  decode(segment, buffer) {
    const payload = {
      segmentSeq: segment.segmentSeq,
      segmentDurationSec: segment.durationSec,
      capturedAtMs: Date.now(),
    };
    if (this.worker) {
      this.worker.postMessage({ type: "DECODE_SEGMENT", ...payload, buffer }, [buffer]);
      return;
    }
    if (!this.inlineDecoder) return;
    try {
      const result = this.inlineDecoder.decodeSegment(new Uint8Array(buffer), payload);
      this.onDecoded({
        type: "CUES_DECODED",
        segmentSeq: payload.segmentSeq,
        capturedAtMs: payload.capturedAtMs,
        cues: result.cues,
        decodeMs: result.decodeMs,
        droppedParityPairs: result.droppedParityPairs,
        nonSpeechCues: result.nonSpeechCues,
      });
    } catch (error) {
      console.warn("[TBN-Sub] 分片解码失败", String(error && error.message || error));
    }
  }

  onDecoded(message) {
    if (!message || message.type !== "CUES_DECODED" || !message.cues || !message.cues.length) return;
    for (const cue of message.cues) {
      this.recentCues.push(cue);
      this.cueByKey.set(cue.normalizedText, cue);
      this.cueById.set(cue.cueId, cue);
      if (this.queue) this.queue.push(cue);
    }
    if (this.recentCues.length > RECENT_CUE_CACHE) {
      const dropped = this.recentCues.slice(0, this.recentCues.length - RECENT_CUE_CACHE);
      this.recentCues = this.recentCues.slice(-RECENT_CUE_CACHE);
      for (const cue of dropped) this.cueById.delete(cue.cueId);
    }
    if (this.cueByKey.size > RECENT_CUE_CACHE * 2) {
      this.cueByKey = new Map(this.recentCues.map((cue) => [cue.normalizedText, cue]));
    }
    this.pendingCues += message.cues.length;
    this.paint();
  }

  // ---------- translation ----------

  ensureTickTimer() {
    if (this.tickTimer) return;
    this.tickTimer = setInterval(() => this.paint(), TICK_MS);
  }

  stopTickTimer() {
    if (!this.tickTimer) return;
    clearInterval(this.tickTimer);
    this.tickTimer = null;
  }

  startPacing() {
    if (this.engine) {
      this.ensureTickTimer();
      return;
    }
    const preset = getPreset(this.config.activePresetId) || getPreset("balanced-hq");
    this.engine = new PacingEngine({
      config: this.config,
      onNotice: (notice) => this.onOverloadSkip(notice),
      expectedShowAtMs: (item) => this.expectedShowAtMs(item),
    });
    this.queue = new CoalescingQueue({
      minBatchCues: preset.minBatchCues,
      maxBatchCues: preset.maxBatchCues,
      coalesceWaitMs: preset.coalesceWaitMs,
      bibleLookupMode: preset.bibleLookupMode,
      hintLookup: (cues) => this.scriptureHints(cues),
      sentenceBoundaryEnabled: this.config.sentenceBoundaryEnabled !== false,
      sentenceHoldMs: Number.isInteger(this.config.sentenceHoldMs) ? this.config.sentenceHoldMs : 2500,
      onDispatch: (batch) => this.dispatch(batch),
    });
    this.ensureTickTimer();
  }

  /**
   * The backlog was skipped. The engine reports each skipped cue as the picture moves on — a line
   * at a time — while the runtime logs want one entry per stretch of falling behind, with every cue
   * skipped in it added up. So the first skip is reported at once and the rest of the same stretch
   * (anything within OVERLOAD_REPORT_MS) waits for the next entry.
   */
  onOverloadSkip(notice) {
    this.ui.notify(notice.messageZh, 3);
    const count = Number(notice.seconds) || 0;
    const now = Date.now();
    if (now - this.overloadReportedAtMs < OVERLOAD_REPORT_MS) {
      this.overloadSkipped += count;
      return;
    }
    this.overloadReportedAtMs = now;
    const event = { kind: "overload_skip", skippedCount: count + this.overloadSkipped };
    if (Number.isFinite(notice.lagSec)) event.lagSec = notice.lagSec;
    this.overloadSkipped = 0;
    this.reportRuntimeEvent(event);
  }

  /**
   * A pacing anomaly or the caption transport in use, for workspace\.runtime_logs\ (FR-025). It
   * travels to the service worker as RUNTIME_EVENT (extension-messaging.md §3.1), which writes it.
   */
  reportRuntimeEvent(payload) {
    if (!this.port) return;
    const event = {
      channelSlug: this.channelSlug || undefined,
      streamKind: this.activeStream ? this.activeStream.kind : undefined,
      ...payload,
    };
    try {
      this.port.postMessage({ type: "RUNTIME_EVENT", payload: event });
    } catch {
      // the service worker is gone: this one event is simply not recorded
    }
  }

  // ---------- on demand (VOD): one episode, its own timeline ----------

  /** The active preset's batching and the viewer's display settings, as the episode's timeline takes them. */
  configureVod(controller) {
    const config = this.config || {};
    const preset = getPreset(config.activePresetId) || getPreset("balanced-hq");
    controller.configure({
      maxBatchCues: preset.maxBatchCues,
      bibleLookupMode: preset.bibleLookupMode,
      hintLookup: (cues) => this.scriptureHints(cues),
      minHoldMs: config.minHoldMs,
      displayMergeEnabled: config.displayMergeEnabled !== false,
      displayMergeMaxChars: config.displayMergeMaxChars,
      displayMergeShortThreshold: config.displayMergeShortThreshold,
      subtitleLayoutMode: config.subtitleLayoutMode === "popon" ? "popon" : "rollup",
    });
  }

  /**
   * Start the episode's timeline from its caption track: the sidecar the player's own playlist item
   * names, else a track a request on the page revealed (`descriptor`). Once per episode — a track
   * named later never replaces one already under way. Returns whether a timeline was started.
   */
  startVod(descriptor = null) {
    if (this.mediaMode !== "vod" || this.vod || !this.active) return false;
    const url = descriptor ? descriptor.playlistUrl || descriptor.lowestUrl : this.vodCaptionUrl;
    if (!url) return false;
    const kind = descriptor ? descriptor.kind : "vod-vtt";
    try {
      this.vod = new VodController({
        mediaKey: this.mediaId || this.channelSlug,
        trackUrl: url,
        trackKind: kind,
        onDispatch: (batch) => this.dispatch(batch),
        onSeek: () => this.onVodSeek(),
      });
    } catch (error) {
      console.warn("[TBN-Sub] 点播时间轴未能建立", error && error.message ? error.message : error);
      return false;
    }
    const controller = this.vod;
    const hadNoCaptions = Boolean(this.vodNoCaptions);
    this.vodTrack = { url, kind };
    this.vodLine = null;
    this.vodNoCaptions = "";
    this.noCaptionsSinceMs = 0;
    if (hadNoCaptions && this.statusText === "无英文字幕") {
      // A track arrived after the grace window declared no-captions: restore the real status at
      // once instead of leaving "无英文字幕" on screen until the next 25 s health check.
      if (this.hostState === "online") this.setStatus(this.statusForHost("online"), false);
      else if (this.hostState === "auth-error" || this.hostState === "workspace-error") {
        this.setStatus(this.statusForHost(this.hostState), true);
      } else this.setStatus("准备中", false);
    }
    this.activeStream = { kind, source: "jwp-vod", playlistUrl: url, variantUrl: url };
    this.configureVod(controller);
    controller.setSession(this.sessionId);
    // The caption transport now in use belongs in the runtime logs (FR-027).
    this.reportRuntimeEvent({ kind: "stream_detected", streamKind: "vod-vtt", reason: "jwp-vod" });
    controller.update(this.positionMs, { playing: this.isPlaying() && !this.adPlaying, adPlaying: this.adPlaying });
    controller.load().then((result) => this.onVodLoaded(controller, result), () => {});
    return true;
  }

  /** The episode's track has been read (or, for the chunked kind, its table of chunks). */
  onVodLoaded(controller, result) {
    if (this.vod !== controller || !this.active) return; // the episode changed while it was being read
    if (!result.ok) {
      this.setStatus("字幕轨道读取失败", true); // the timeline asks again by itself a little later
      return;
    }
    if (result.reason === "empty-track") this.declareNoCaptions("empty-track");
    if (this.positionMs !== null) controller.update(this.positionMs, { playing: this.isPlaying() && !this.adPlaying, adPlaying: this.adPlaying });
  }

  /** The episode is over for us: its timeline and cache go with it, and nothing more is sent for it. */
  stopVod() {
    if (this.vod) this.vod.destroy();
    this.vod = null;
    this.vodTrack = null;
    this.vodLine = null;
    this.vodNoCaptions = "";
    this.noCaptionsSinceMs = 0;
    this.positionMs = null;
    this.positionAtMs = 0;
  }

  /** The viewer jumped: what was on screen belongs to where they came from. */
  onVodSeek() {
    this.vodLine = null;
    if (this.ui) this.ui.clearLine(); // the roll-up stack included
  }

  /**
   * An episode is only called caption-less once it has plainly been playing without any track for a
   * moment: tracks can be a little late, and an ad or a pause says nothing either way.
   */
  checkNoCaptions() {
    if (this.mediaMode !== "vod" || !this.active || this.vod || this.vodNoCaptions || this.vodTrack) return;
    const settled = this.vodTracksReady && !this.hasCaptionTrack && !this.vodCaptionUrl && this.isPlaying() && !this.adPlaying;
    if (!settled) {
      this.noCaptionsSinceMs = 0;
      return;
    }
    this.noCaptionsSinceMs = this.noCaptionsSinceMs || Date.now();
    if (Date.now() - this.noCaptionsSinceMs >= NO_CAPTIONS_GRACE_MS) this.declareNoCaptions("no-caption-track");
  }

  /**
   * Nothing to translate (FR-026): say so calmly, once, and leave it at that — no ASR, no batch, and
   * the native captions (there are none) stay exactly as they are.
   */
  declareNoCaptions(reason) {
    if (this.vodNoCaptions) return;
    this.vodNoCaptions = reason;
    this.hasChineseOutput = false;
    this.vodLine = null;
    if (this.ui) {
      this.ui.clearLine();
      this.ui.notify("该点播节目无英文字幕，已暂停翻译", 5);
    }
    this.setStatus("无英文字幕", false);
    this.reportRuntimeEvent({ kind: "no_captions", reason });
  }

  /** On demand nothing is paced: the episode's position alone says what is on screen. */
  paintVod() {
    const positionMs = this.vodPositionMs();
    const line = !this.vodNoCaptions && this.vod && positionMs !== null
      ? this.vod.displayAt(positionMs, Date.now(), { adPlaying: this.adPlaying })
      : null;
    this.vodLine = line;
    if (this.config.displayMode === "en-only") {
      this.ui.clearLine(); // 原英文 shows the player's own caption track
    } else if (line) {
      if (!this.hasChineseOutput) {
        // The first Chinese line is ready: only now hide the native English captions.
        this.hasChineseOutput = true;
        this.ui.setState(this.barState());
      }
      this.ui.showLine({ cueId: line.cueId, zhText: line.zhText, enText: line.enText, mode: this.config.displayMode });
    } else {
      this.ui.clearLine();
    }
    this.checkNoCaptions();
  }

  /** The on-demand rows of the HUD: where the episode is, and how far ahead it is translated. */
  vodHudLines() {
    const clock = (ms) => {
      const seconds = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
      const hours = Math.floor(seconds / 3600);
      const minutes = Math.floor((seconds % 3600) / 60);
      return (hours ? hours + ":" + String(minutes).padStart(2, "0") : minutes) + ":" + String(seconds % 60).padStart(2, "0");
    };
    const lines = [{ text: "点播  " + (this.vodNoCaptions ? "无英文字幕"
      : clock(this.vodPositionMs()) + " / " + (this.durationSec ? clock(this.durationSec * 1000) : "-")) }];
    if (!this.vod) return lines;
    const stats = this.vod.stats();
    lines.push({ text: `缓冲  提前 ${stats.bufferAheadSec.toFixed(0)}s  窗口 ${stats.lookaheadSec}s  在途 ${stats.inFlight}` });
    lines.push({ text: `字幕  已翻 ${stats.translatedCues}/${stats.totalCues}  待翻 ${stats.pending}` + (stats.givenUp ? `  放弃 ${stats.givenUp}` : "") });
    if (stats.chunksTotal) lines.push({ text: `分片  ${stats.chunksLoaded}/${stats.chunksTotal}` });
    if (stats.seekCount) lines.push({ text: `跳转  ${stats.seekCount} 次` });
    return lines;
  }

  dispatch(batch) {
    if (!this.port) this.connectPort();
    if (!this.port) return;
    this.port.postMessage({
      type: "DISPATCH_BATCH",
      payload: {
        batch: {
          batchId: batch.batchId,
          sessionId: batch.sessionId,
          cueIds: batch.cueIds,
          coveredSpeechSec: batch.coveredSpeechSec,
          scriptureHints: batch.scriptureHints,
          presetId: this.config.activePresetId,
        },
        cues: batch.cues.map((cue) => ({ cueId: cue.cueId, rawText: cue.rawText, pts90k: cue.pts90k })),
      },
    });
  }

  /** One translated cue. `batchId` is the batch it belongs to (an episode takes only what its batch in flight delivers). */
  onTranslatedCue(translated, batchId) {
    if (!translated || translated.parseStatus === "missing") return;
    if (this.vod) {
      if (this.vod.onTranslated({ batchId, translatedCue: translated })) this.paint();
      return;
    }
    // Still streaming for a batch this queue never sent (an episode's, before a switch to a live
    // channel): it is nobody's cue here.
    if (batchId && this.queue && !this.queue.find(batchId)) return;
    const coveredIds = translated.coveredCueIds && translated.coveredCueIds.length ? translated.coveredCueIds : [translated.cueId];
    const covered = coveredIds.map((cueId) => this.cueById.get(cueId)).filter(Boolean);
    const first = covered.length ? covered[0] : this.recentCues.find((item) => item.cueId === coveredIds[0]);
    const anchorKeys = [...new Set(covered.map((cue) => cue.normalizedText).filter(Boolean))];
    if (!anchorKeys.length && first && first.normalizedText) anchorKeys.push(first.normalizedText);
    const maxCoveredId = coveredIds.reduce((max, id) => Math.max(max, Number(id) || 0), Number(translated.cueId) || 0);
    if (this.engine && this.engine.awaitingStartupSync && this.startupFloorCueId > 0 && maxCoveredId < this.startupFloorCueId) {
      // Unseen pre-playback cue whose translation returned after the live playhead already moved
      // past it: drop silently instead of queuing behind-the-picture history.
      return;
    }
    // One merged translation covers several English cues: bilingual mode shows all of the source text
    // it stands for, not only the first line.
    const enText = covered.length > 1
      ? covered.map((cue) => normalize(cue.rawText)).filter(Boolean).join(" / ")
      : (first ? first.rawText : "");
    this.engine.enqueue({
      cueId: translated.cueId,
      zhText: translated.zhText,
      enText,
      readyAtMs: translated.readyAtMs || Date.now(),
      anchorKey: anchorKeys[0] || null,
      anchorKeys,
      ptsMs: first ? (first.pts90k / 90000) * 1000 : null,
      capturedAtMs: first && Number.isFinite(first.capturedAtMs) ? first.capturedAtMs : null,
    });
    this.paint();
  }

  onBatchFinished(payload) {
    const telemetry = payload.telemetry || null;
    if (telemetry) {
      this.lastRecord = telemetry;
      this.telemetry.push(telemetry);
      if (this.telemetry.length > 3000) this.telemetry = this.telemetry.slice(-3000);
    }
    const status = payload.status || "completed";
    this.turnStage = "idle";
    if (telemetry) this.pendingCues = Math.max(0, this.pendingCues - telemetry.cueCount);
    if (status === "failed" || status === "aborted") {
      this.setStatus(status === "failed" ? "翻译失败" : "翻译超时", true);
    } else {
      this.setStatus(this.statusForHost(this.hostState), this.hostState !== "online");
    }
    if (this.vod) this.vod.batchFinished(payload.batchId, status);
    if (this.queue) this.queue.turnFinished(payload.batchId, status);
    this.paint();
  }

  /** Explicit citations ("Romans 8:28") for the hybrid preset: resolved before the turn. */
  scriptureHints(cues) {
    return scriptureHintsFor(cues);
  }

  // ---------- drawing ----------

  paint() {
    if (!this.ui) return;
    if (this.mediaMode === "vod") {
      // An episode has no queue to advance: its own position says what is on screen.
      this.paintVod();
    } else if (this.engine) {
      // The queue keeps advancing whatever is drawn, so switching back is seamless.
      const line = this.engine.tick();
      // 原英文 shows the player's own caption track: the overlay must not compete with it.
      if (this.config.displayMode === "en-only") this.ui.clearLine();
      else if (line) {
        if (!this.hasChineseOutput) {
          // The first Chinese line is ready: only now hide the native English captions.
          this.hasChineseOutput = true;
          this.ui.setState(this.barState());
        }
        this.ui.showLine({ cueId: line.cueId, zhText: line.zhText, enText: line.enText, mode: this.config.displayMode });
      } else this.ui.clearLine();
    }
    this.refreshHud();
  }

  refreshHud() {
    if (!this.ui || !this.ui.hudVisible) return;
    const stats = this.engine ? this.engine.stats() : { waiting: 0, showing: null, skipped: 0, lagSec: null };
    const record = this.lastRecord;
    // The session's whole cost so far, not just the last turn: every recorded turn adds up.
    const totals = this.telemetry.reduce((sum, item) => ({
      input: sum.input + (item.inputTokens || 0),
      cache: sum.cache + (item.cacheReadTokens || 0),
      output: sum.output + (item.outputTokens || 0),
    }), { input: 0, cache: 0, output: 0 });
    const stage = { idle: "空闲", thinking: "思考中", lookup: "查经中", generating: "生成中" }[this.turnStage] || this.turnStage;
    const lines = [
      { text: `服务  ${this.hostState === "online" ? "在线" : this.hostState}`, tone: this.hostState === "online" ? "" : "error" },
      { text: `会话  ${this.sessionId ? this.sessionId.slice(0, 24) : "（无）"}` },
      { text: `阶段  ${stage}` },
    ];
    if (this.mediaMode === "vod") {
      lines.push(...this.vodHudLines());
    } else {
      lines.push({ text: `字幕  显示 #${stats.showing === null ? "-" : stats.showing}  待播 ${stats.waiting}  待翻 ${this.pendingCues}` });
      lines.push({ text: `延时  ${stats.lagSec === null ? "-" : (stats.lagSec >= 0 ? "+" : "") + stats.lagSec.toFixed(1) + "s"}${stats.skipped ? `  跳过 ${stats.skipped}` : ""}` });
      lines.push({ text: `锚点  ${this.anchorMatched}/${this.anchorSeen} 条对上` });
    }
    if (record) {
      const seconds = (value) => (value === null || value === undefined ? "-" : (value / 1000).toFixed(1) + "s");
      lines.push({ text: `上轮  ${seconds(record.totalTurnMs)}  R=${record.throughputRatioR}` });
      lines.push({ text: `分解  首字 ${seconds(record.ttftMs)} 思考 ${seconds(record.thinkingMs)} 工具 ${seconds(record.toolMs)}` });
      lines.push({ text: `解析  ${record.parsedCueCount}/${record.cueCount}  漏 ${record.missingCueCount}` });
    }
    if (this.telemetry.length) {
      const hitRate = totals.input + totals.cache ? (totals.cache / (totals.input + totals.cache)) * 100 : 0;
      lines.push({ text: `累计  ${this.telemetry.length} 轮  缓存 ${hitRate.toFixed(0)}%  入 ${totals.input + totals.cache} / 出 ${totals.output} tok` });
    }
    if (record && record.errorCode) lines.push({ text: `错误  ${record.errorCode}`, tone: "error" });
    this.ui.setHud(lines);
  }

  // ---------- viewer actions ----------

  barState() {
    const config = this.config || {};
    return {
      enabled: config.enabled !== false,
      displayMode: config.displayMode || "zh-only",
      hasChineseOutput: Boolean(this.hasChineseOutput),
      statusText: this.statusText,
      statusBad: this.statusBad,
      style: {
        layoutMode: config.subtitleLayoutMode === "popon" ? "popon" : "rollup",
        rollupRows: Math.min(3, Math.max(2, Number(config.subtitleRollupRows) || 2)),
        sizeMode: config.subtitleSizeMode === "fixed" ? "fixed" : "responsive",
        fontScale: typeof config.subtitleFontScale === "number" ? config.subtitleFontScale : 1,
        fontSizePx: config.subtitleFontSizePx || 26,
        backdropOpacity: config.subtitleBackdropOpacity === undefined ? 0.68 : config.subtitleBackdropOpacity,
        lineHeight: config.subtitleLineHeight || 1.4,
        bottomMarginPct: config.subtitleBottomMarginPct === undefined ? 8 : config.subtitleBottomMarginPct,
      },
    };
  }

  setStatus(text, bad) {
    this.statusText = text;
    this.statusBad = Boolean(bad);
    if (this.ui) this.ui.setState(this.barState());
  }

  async toggleTranslation() {
    const enabled = !this.config.enabled;
    this.config = await this.store.save({ enabled });
    this.ui.setState(this.barState());
    if (!enabled) {
      this.teardownTranslation();
      this.ui.notify("翻译已关闭，原生英文字幕已恢复", 2);
    } else {
      this.ui.notify("翻译已打开", 2);
      this.watchPage();
      // Turning translation back on during playback resumes at once (no wait for the next state poll).
      if (this.isPlaying() && !this.active && !this.attaching) this.attach();
    }
  }

  async cycleDisplayMode() {
    const next = OverlayUi.nextDisplayMode(this.config.displayMode);
    this.config = await this.store.save({ displayMode: next });
    this.ui.setState(this.barState());
    if (this.mediaMode === "vod") {
      // An episode redraws its line on the next paint; nothing is kept from a live queue.
      if (this.vodLine) {
        this.ui.showLine({ cueId: this.vodLine.cueId, zhText: this.vodLine.zhText, enText: this.vodLine.enText, mode: next });
      }
    } else if (this.engine && this.engine.showing) {
      this.ui.showLine({
        cueId: this.engine.showing.cueId,
        zhText: this.engine.showing.zhText,
        enText: this.engine.showing.enText,
        mode: next,
      });
    }
  }

  async toggleHud() {
    const visible = !this.config.hudVisible;
    this.config = await this.store.save({ hudVisible: visible });
    this.ui.setHudVisible(visible);
    this.ui.setState(this.barState());
    if (visible) this.refreshHud();
  }

  newProgram() {
    this.ui.notify("正在新建翻译会话…", 4);
    if (this.port) this.port.postMessage({ type: "SESSION_NEW_PROGRAM", payload: { channelSlug: this.channelSlug } });
  }

  compactContext() {
    this.ui.notify("正在压缩上下文…", 4);
    if (this.port) this.port.postMessage({ type: "SESSION_COMPACT", payload: {} });
  }

  exportLogs() {
    if (this.port) this.port.postMessage({ type: "EXPORT_TELEMETRY", payload: { filename: "tbn-sub-telemetry.jsonl" } });
  }

  download(filename, text) {
    const blob = new Blob([text], { type: "application/x-ndjson;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = filename || "tbn-sub-telemetry.jsonl";
    link.style.display = "none";
    document.documentElement.appendChild(link);
    link.click();
    setTimeout(() => {
      link.remove();
      URL.revokeObjectURL(url);
    }, 1000);
  }
}

/** One instance per page (the loader can run twice on a restored page). */
if (!window.__tbnSubPage) {
  window.__tbnSubPage = new PageTranslator();
  window.__tbnSubPage.start().catch((error) => console.error("[TBN-Sub] 启动失败", error));
}
