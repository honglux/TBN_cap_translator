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
import { StreamCueDecoder } from "../decoder/cea608_decoder.js";
import { StreamVttDecoder } from "../decoder/vtt_parser.js";
import { OverlayUi } from "./overlay_ui.js";
import { ChannelLabelOverlay } from "./channel_overlay.js";

const WORKER_URL = "src/decoder/decoder_worker.js";
const TICK_MS = 200;
const ANCHOR_OFFSETS = 9; // recent anchors averaged into the pts → wall-clock estimate
const OVERLOAD_REPORT_MS = 15000; // one overload_skip log entry per stretch of falling behind, not one per cue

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
    this.setStatus("准备中", false);
  }

  async start() {
    this.config = await this.store.load();
    this.buildUi();
    // Homepage / View All / channel-switcher card labels: independent of the translation Master
    // Switch (config.enabled) — an elder browsing channels keeps the labels even with translation off.
    this.channelLabels = new ChannelLabelOverlay();
    this.channelLabels.setEnabled(this.config.channelLabelsEnabled !== false);
    this.installListeners();
    this.installShortcuts();
    if (this.config.enabled) this.watchPage();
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
    });
    this.store.onChanged((config) => {
      const wasEnabled = this.config && this.config.enabled;
      const wasConfigured = isConfigured(this.config || {});
      this.config = config;
      if (this.channelLabels) this.channelLabels.setEnabled(config.channelLabelsEnabled !== false);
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
    const nextSlug = state.channelSlug || this.channelSlug;
    if (this.channelSlug && nextSlug !== this.channelSlug) {
      // Same-tab channel switch: drop the previous channel's stream before attaching the new one.
      if (this.active) this.detach("channel-switch");
      this.playlistByChannel.delete(this.channelSlug);
    }
    this.channelSlug = nextSlug;
    this.lastPlayerState = state.state || "";
    const host = document.querySelector(".jwplayer");
    if (!host) return;
    this.ui.mount(host);
    this.observeAnchors(host);
    if (this.engine) this.engine.setPaused(state.state !== "playing");
    this.applyPlaybackState();
    if (state.state === "playing" && this.config.enabled && !this.active && !this.attaching) this.attach();
    if ((!state.hasCaptionTrack || !state.captionsActive) && this.config && this.config.enabled) {
      window.postMessage({ source: "tbn-sub-content", type: "ENSURE_CAPTIONS_ON" }, "*");
    }
    this.ui.setState(this.barState());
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
  }

  /** Resume the stream where the picture is: a longer pause skips the segments nobody watched. */
  resumePoller() {
    const poller = this.poller;
    if (!poller) return;
    const gapMs = this.pausedAtMs ? Date.now() - this.pausedAtMs : 0;
    this.pausedAtMs = 0;
    if (gapMs > 5000) {
      poller.skipListed().finally(() => {
        if (this.poller === poller && this.isPlaying()) poller.start();
      });
      return;
    }
    poller.start();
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
    const anchored = this.engine.noteAnchor(text, Date.now());
    if (anchored) this.anchorMatched++;
    let cue = this.cueByKey.get(key);
    if (!cue && text.includes("\n")) {
      const lines = text.split("\n");
      for (let i = lines.length - 1; i >= 0 && !cue; i--) cue = this.cueByKey.get(normalizeAnchor(lines[i]));
    }
    if (cue) {
      // Learn when this broadcast puts a cue's pts on screen, so a cue whose caption text never
      // matched on screen can still be placed in time.
      this.anchorOffsets.push(Date.now() - (cue.pts90k / 90000) * 1000);
      if (this.anchorOffsets.length > ANCHOR_OFFSETS) this.anchorOffsets.shift();
    }
    this.paint();
  }

  /** Epoch ms at which the picture should reach this cue, from the anchors seen so far. */
  expectedShowAtMs(item) {
    if (!this.anchorOffsets.length) return null;
    const cue = this.cueByKey.get(item.anchorKey);
    if (!cue) return null;
    const sorted = [...this.anchorOffsets].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)] + (cue.pts90k / 90000) * 1000;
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
      this.startDecoder();
      this.startPacing();
      // Cues decoded in the first moments come from the window the picture has already played (the
      // stream leads by ~17 s). They were never on screen while the extension was attached, so they
      // are marked and left out instead of pushing every later cue behind them.
      this.attachAtMs = Date.now();
      this.pausedAtMs = 0; // a fresh attach starts from the live edge, not from an old pause
      this.hasChineseOutput = false; // native captions stay visible until the first Chinese line
      this.masterResolveToken += 1;
      this.port.postMessage({ type: "ATTACH_CHANNEL", payload: { channelSlug: this.channelSlug } });
      this.active = true;
      this.applyPlaybackState();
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
        this.setStatus(this.statusForHost(payload.hostState), payload.hostState !== "online");
        if (payload.messageZh) this.ui.notify(payload.messageZh, 5);
        break;
      case "TURN_STAGE":
        this.turnStage = payload.stage || "idle";
        if (this.queue && payload.batchId) this.queue.markStreaming(payload.batchId);
        break;
      case "CUE_TRANSLATED":
        this.onTranslatedCue(payload.translatedCue);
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
    if (state === "online") return this.sessionId ? "已连接" : "准备中";
    return state === "auth-error" ? "Key 无效" : state === "workspace-error" ? "工作区错误" : "离线";
  }

  // ---------- stream ----------

  /** Payload from the sniffer / worker: { lowestUrl, variantUrl, kind, source } or a plain URL string. */
  normalizePlaylist(payload, variantUrl) {
    if (payload && typeof payload === "object") {
      const raw = payload.variantUrl || payload.lowestUrl || payload.playlistUrl;
      if (!raw) return null;
      const classified = classifyPlaylistUrl(raw) || classifyPlaylistUrl(payload.lowestUrl || "");
      const lowest = payload.lowestUrl || (classified && classified.playlistUrl) || raw;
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
    this.lastPlaylist = info;
    this.lastPlaylistUrl = info.playlistUrl;
    if (this.channelSlug) this.playlistByChannel.set(this.channelSlug, info);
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
        initialKeep: 5,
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
    // WebVTT already skips the played history via initialKeep: its cues are all upcoming, so no
    // join-window filter (which would drop the very cues about to be shown).
    const isVtt = Boolean(this.activeStream && this.activeStream.kind === "webvtt");
    const joinWindow = !isVtt && this.attachAtMs ? Date.now() - this.attachAtMs < 4000 : false;
    for (const cue of message.cues) {
      this.recentCues.push(cue);
      this.cueByKey.set(cue.normalizedText, cue);
      this.cueById.set(cue.cueId, cue);
      if (joinWindow && cue.sourceKind !== "webvtt") cue.fromJoinWindow = true;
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

  startPacing() {
    if (this.engine) return;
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
    this.tickTimer = setInterval(() => this.paint(), TICK_MS);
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

  onTranslatedCue(translated) {
    if (!translated || translated.parseStatus === "missing") return;
    const coveredIds = translated.coveredCueIds && translated.coveredCueIds.length ? translated.coveredCueIds : [translated.cueId];
    const covered = coveredIds.map((cueId) => this.cueById.get(cueId)).filter(Boolean);
    const first = covered.length ? covered[0] : this.recentCues.find((item) => item.cueId === coveredIds[0]);
    if (first && first.fromJoinWindow && !this.engine.anchorByKey.has(first.normalizedText)) {
      // Its English caption was on screen before the extension started: showing it now would only put
      // the subtitle behind the picture for good.
      if (!this.joinNoticeShown) {
        this.joinNoticeShown = true;
        this.ui.notify("已从当前画面开始翻译", 3);
      }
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
      anchorKey: first ? first.normalizedText : null,
      ptsMs: first ? (first.pts90k / 90000) * 1000 : null,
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
    if (this.engine) {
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
      { text: `字幕  显示 #${stats.showing === null ? "-" : stats.showing}  待播 ${stats.waiting}  待翻 ${this.pendingCues}` },
      { text: `延时  ${stats.lagSec === null ? "-" : (stats.lagSec >= 0 ? "+" : "") + stats.lagSec.toFixed(1) + "s"}${stats.skipped ? `  跳过 ${stats.skipped}` : ""}` },
      { text: `锚点  ${this.anchorMatched}/${this.anchorSeen} 条对上` },
    ];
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
    if (this.engine && this.engine.showing) {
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
