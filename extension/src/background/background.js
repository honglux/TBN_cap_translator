// MV3 service worker: watches the player's own live session, keeps the persistent [TBN-Sub] session,
// runs one translation turn at a time, and keeps the telemetry the HUD exports.
//
// The port to each live channel page stays open while translating; that is what keeps this worker
// alive across turns (contract extension-messaging.md §3).
import { DEFAULT_WORKSPACE_TITLE, HEALTH_CHECK_MS, MODEL_ID, QUALITY_PRESETS, getPreset } from "../shared/constants.js";
import { bookOf } from "../shared/bible.js";
import { configStore } from "../shared/storage.js";
import { isConfigured, validateConfig } from "../shared/validators.js";
import { buildBatchPrompt } from "../shared/harness_render.js";
import { classifyPlaylistUrl, shouldAdoptPlaylist } from "../engine/hls_poller.js";
import {
  dsh, hostHealth, looksLikeQuotaExhaustion, rememberWorkspacePath, resetProviderCache,
  resolveWorkspacePath, streamTurn,
} from "./dsh_client.js";
import { SessionManager } from "./session_manager.js";
import { ReflectManager, createReflectStateStore } from "./reflect_manager.js";
import { TitleManager } from "./title_manager.js";
import { RUNTIME_LOG_STREAM_KINDS, RuntimeLogger } from "./runtime_logger.js";
/** Where the captured playlist of each tab survives a service-worker restart (MV3 unloads it). */
const PLAYLIST_STORE_KEY = "tbnSubPlaylists";

const tabs = new Map(); // tabId -> { lowestUrl, variantUrl, capturedAtMs }
const clients = new Map(); // port -> { tabId, channelSlug, streamKind, attached }
const telemetry = []; // TurnTelemetryRecord ring buffer, newest last
const verseCache = new Map(); // book code -> verse lines of that book
let turnQueue = [];
let running = false;
let turnIndex = 0;
let healthTimer = null;

const sessions = new SessionManager({ store: configStore });
const reflectStateStore = typeof chrome !== "undefined" && chrome.storage && chrome.storage.local
  ? createReflectStateStore(chrome.storage.local) : null;
const reflect = new ReflectManager({ store: configStore, client: dsh, stateStore: reflectStateStore });
// Dedicated dynamic card-title coordinator ([TBN-Title]): independent of `running`/`turnQueue` and
// of config.enabled — it serves Home Top-3 browse cards under the unified channelLabelsEnabled switch.
const titleManager = new TitleManager({ store: configStore, client: dsh });
// Runtime observability logs (FR-025, data-model.md §14): what the [TBN-Sub] conversation cannot
// show on its own — channel attaches, switches and detaches, the latency breakdown of every turn,
// stalls, compactions, host errors. They go to workspace\.runtime_logs\ for [TBN-Reflect] to read.
const runtimeLogs = new RuntimeLogger({ client: dsh, loadConfig: () => configStore.load() });

// ---------- playlist capture ----------

/** Read the persisted playlist map (chrome.storage.session dies with the browser, not with the worker). */
async function persistedPlaylists() {
  try {
    const stored = await chrome.storage.session.get(PLAYLIST_STORE_KEY);
    const value = stored && stored[PLAYLIST_STORE_KEY];
    return value && typeof value === "object" ? value : {};
  } catch {
    return {};
  }
}

/** The playlist of a tab, from memory or from the copy that outlived the previous worker. */
async function knownPlaylist(tabId) {
  const memory = tabs.get(tabId);
  if (memory) return memory;
  const all = await persistedPlaylists();
  const saved = all[String(tabId)];
  if (!saved || !saved.lowestUrl) return null;
  tabs.set(tabId, saved);
  return saved;
}

async function rememberPlaylist(tabId, record) {
  tabs.set(tabId, record);
  try {
    const all = await persistedPlaylists();
    all[String(tabId)] = record;
    await chrome.storage.session.set({ [PLAYLIST_STORE_KEY]: all });
  } catch {
    // no session storage: the in-memory map still serves this worker's lifetime
  }
}

async function forgetPlaylist(tabId) {
  tabs.delete(tabId);
  try {
    const all = await persistedPlaylists();
    if (String(tabId) in all) {
      delete all[String(tabId)];
      await chrome.storage.session.set({ [PLAYLIST_STORE_KEY]: all });
    }
  } catch {
    // nothing persisted to forget
  }
}

/**
 * Record a classified playlist for a tab (StreamPlaylistDescriptor, data-model.md §1.1). A lower-
 * priority capture never overwrites a higher-priority one (MediaTailor CEA-608 stays on linear
 * channels; FAST WebVTT is never downgraded to its master). The record is only broadcast when it
 * actually replaces the previous one.
 */
async function capturePlaylist(tabId, info) {
  let channelSlug = "";
  for (const client of clients.values()) {
    if (client.tabId === tabId && client.channelSlug) channelSlug = client.channelSlug;
  }
  const record = {
    lowestUrl: info.playlistUrl,
    playlistUrl: info.playlistUrl,
    variantUrl: info.variantUrl,
    kind: info.kind,
    source: info.source,
    channelSlug,
    capturedAtMs: Date.now(),
  };
  const previous = tabs.get(tabId) || (await knownPlaylist(tabId));
  const switchedChannel = previous && previous.channelSlug && channelSlug && previous.channelSlug !== channelSlug;
  if (!switchedChannel && previous && !shouldAdoptPlaylist(previous, record)) return;
  await rememberPlaylist(tabId, record);
  // The caption transport of this tab, for the envelope of its runtime log entries.
  if (RUNTIME_LOG_STREAM_KINDS.includes(record.kind)) {
    for (const client of clients.values()) if (client.tabId === tabId) client.streamKind = record.kind;
  }
  for (const [port, client] of clients) {
    if (client.tabId !== tabId || !client.attached) continue;
    post(port, "PLAYLIST_CAPTURED", record);
  }
}

chrome.webRequest.onBeforeRequest.addListener(
  (details) => {
    const info = classifyPlaylistUrl(details.url);
    if (!info) return;
    capturePlaylist(details.tabId, info).catch(() => {});
  },
  { urls: ["https://*/*"] },
);

chrome.tabs.onRemoved.addListener((tabId) => {
  forgetPlaylist(tabId);
});

// ---------- port hub ----------

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "tbn-sub-session") return;
  const tabId = port.sender && port.sender.tab ? port.sender.tab.id : -1;
  clients.set(port, { tabId, channelSlug: "", streamKind: null, attached: false });
  port.onDisconnect.addListener(() => {
    clients.delete(port);
    if (![...clients.values()].some((client) => client.attached)) stopHealthWatch();
  });
  port.onMessage.addListener((message) => {
    handle(port, message).catch((error) => console.warn("[TBN-Sub] 后台处理出错", error && error.message ? error.message : error));
  });
});

function post(port, type, payload) {
  try {
    port.postMessage({ type, payload });
  } catch {
    // the page went away; onDisconnect cleans up
  }
}

function broadcast(type, payload) {
  for (const [port, client] of clients) if (client.attached) post(port, type, payload);
}

async function handle(port, message) {
  const client = clients.get(port);
  if (!client || !message || typeof message.type !== "string") return;
  const payload = message.payload || {};
  switch (message.type) {
    case "ATTACH_CHANNEL":
      await attachChannel(port, client, payload.channelSlug || "");
      break;
    case "DETACH_CHANNEL": {
      const wasAttached = client.attached;
      client.attached = false;
      turnQueue = [];
      if (payload.reason === "nav-away" || payload.reason === "channel-switch" || payload.reason === "unload") {
        forgetPlaylist(client.tabId);
      }
      // Logged while the session is still known, and written at once: the page may be going away.
      if (wasAttached) logChannelDetached(client, payload.reason || "detach");
      break;
    }
    case "RUNTIME_EVENT":
      // Content-side pacing anomalies and the caption transport in use (extension-messaging.md §3.1).
      acceptRuntimeEvent(client, payload);
      break;
    case "DISPATCH_BATCH":
      await enqueueBatch(port, client, payload);
      break;
    case "SESSION_NEW_PROGRAM":
      // Strict single-session mode (Plan A): keep reusing the single persistent session.
      client.attached = true;
      if (!sessions.current) {
        await attachChannel(port, client, payload.channelSlug || client.channelSlug);
      } else {
        post(port, "SESSION_STATUS", { session: sessions.current, hostState: "online", messageZh: "当前为单会话模式，继续沿用现有会话" });
      }
      break;
    case "SESSION_COMPACT": {
      const config = await configStore.load();
      let result;
      try {
        result = await sessions.compact(config);
      } catch (error) {
        // The session keeps its history and Head Prompt; the failed attempt still belongs in the logs.
        logRuntimeEvent(client, "compact", { compacted: false, reason: String(error && error.code ? error.code : "COMPACT_ERROR") });
        throw error;
      }
      logRuntimeEvent(client, "compact", {
        compacted: Boolean(result.compacted),
        reason: result.compacted ? "" : String(result.reasonZh || ""),
      });
      post(port, "SESSION_STATUS", {
        session: sessions.current,
        hostState: "online",
        messageZh: result.compacted ? "上下文已压缩，翻译规则保持不变" : (result.reasonZh || "没有可压缩的历史"),
      });
      break;
    }
    case "HEALTH_CHECK": {
      const config = await configStore.load();
      const state = await hostHealth(config);
      noteHostState(state, "health-check");
      post(port, "SESSION_STATUS", { session: sessions.current, hostState: state, messageZh: statusMessage(state) });
      break;
    }
    case "CONFIG_UPDATED": {
      const previous = await configStore.load();
      const next = validateConfig(payload.config).config;
      await configStore.replace(next);
      if (next.dshBaseUrl !== previous.dshBaseUrl) resetProviderCache();
      await applyRuntimeConfig(next);
      break;
    }
    case "EXPORT_TELEMETRY": {
      const config = await configStore.load();
      post(port, "TELEMETRY_EXPORT", { filename: `tbn-sub-${stamp()}.jsonl`, text: exportTelemetry(sessions.current, config) });
      break;
    }
    default:
      break;
  }
}

async function attachChannel(port, client, channelSlug) {
  const config = await configStore.load();
  if (!config.enabled) {
    if (client.attached) logChannelDetached(client, "disabled");
    client.attached = false;
    stopHealthWatch();
    return;
  }
  // What the single persistent session was on before this attach: another channel makes it a switch.
  const before = sessions.current
    ? { channelSlug: sessions.current.channelSlug || "", ...(sessions.layerHashes || {}) }
    : null;
  client.channelSlug = channelSlug;
  client.attached = true;
  const session = await sessions.attach({
    config,
    channelSlug,
    onStatus: (status) => post(port, "SESSION_STATUS", status),
  }).catch((error) => {
    noteHostState(hostStateOf(error), "attach", { code: String((error && error.code) || "") });
    post(port, "SESSION_STATUS", {
      session: null,
      hostState: error.code === "AUTH_401" ? "auth-error" : "offline",
      messageZh: error.message || "会话建立失败",
    });
    return null;
  });
  if (session) {
    post(port, "SESSION_STATUS", { session, hostState: "online", messageZh: "" });
    const captured = await knownPlaylist(client.tabId);
    const isVodCaptured = Boolean(captured) && (
      captured.source === "jwp-vod" || captured.kind === "vod-vtt" || captured.kind === "vod-vtt-hls"
    );
    const staleChannel = Boolean(captured && captured.channelSlug && channelSlug && captured.channelSlug !== channelSlug);
    const staleVod = Boolean(isVodCaptured && captured.channelSlug !== channelSlug);
    if (staleChannel || staleVod) {
      // Same-tab channel/episode switch (or an unattributed VOD track from a prior unattached page):
      // drop it rather than replaying one video's captions onto another.
      await forgetPlaylist(client.tabId);
    } else if (captured) {
      // The transport outlives the worker that captured it; the next stream_detected event refines it.
      if (RUNTIME_LOG_STREAM_KINDS.includes(captured.kind)) client.streamKind = captured.kind;
      post(port, "PLAYLIST_CAPTURED", captured);
    }
    noteHostState("online", "attach");
    logChannelAttached(session, channelSlug, before, client, Boolean(before || config.activeSessionId));
    startHealthWatch();
    // Periodic self-iteration: first attach starts the due clock; when due it runs concurrently in
    // its own [TBN-Reflect] session (never blocks live [TBN-Sub] translation). Reload the config
    // after attach because sessions.attach() may just have persisted activeSessionId.
    reflect.markBaseline()
      .then(() => configStore.load())
      .then((fresh) => reflect.maybeRunDue({
        config: fresh,
        onRulesUpdated: () => applyUpdatedRules(),
        // The latest runtime logs must be on disk before [TBN-Reflect] starts reading them (FR-024).
        flushRuntimeLogs,
      }))
      .catch((error) => console.warn("[TBN-Sub] 反思调度出错", error && error.message ? error.message : error));
  }
}

// ---------- one turn at a time ----------

/**
 * A settings change (preset, Head Prompt, API key) applies to the session that is already running:
 * reasoningEffort and the session Head Prompt are pushed through PUT instead of waiting for the next
 * session. Failures are reported, never thrown at the settings page.
 */
async function applyRuntimeConfig(config, channelSlug = "") {
  if (!sessions.current) return null;
  try {
    const session = await sessions.syncRuntime(config, channelSlug || sessions.current.channelSlug || "");
    if (session) broadcast("SESSION_STATUS", { session, hostState: "online", messageZh: "" });
    return session;
  } catch (error) {
    broadcast("SESSION_STATUS", {
      session: sessions.current,
      hostState: "online",
      messageZh: "设置已保存，但会话同步失败：" + String(error && error.message ? error.message : error).slice(0, 120),
    });
    return null;
  }
}

/**
 * A reflection reported workspace files it updated: when the L2 rules or the L2b channel card really
 * moved, the re-rendered Head Prompt goes into the live session at once, and the logs record the
 * new hashes — the moment later translations start answering differently.
 */
async function applyUpdatedRules() {
  const before = sessions.layerHashes;
  const latest = await configStore.load();
  await applyRuntimeConfig(latest, sessions.current ? sessions.current.channelSlug : "");
  logRulesUpdate(before);
}

if (configStore) {
  // chrome.storage.local.onChanged: every save from the settings page or another tab lands here.
  let lastBaseUrl = "";
  configStore.onChanged((config, previous) => {
    if (lastBaseUrl && config.dshBaseUrl !== lastBaseUrl) resetProviderCache();
    lastBaseUrl = config.dshBaseUrl;
    if (!config.enabled) {
      // Master switch turned off: stop background health checks and drop queued batches immediately.
      // The setting is logged before the pages leave, so the detach written at once carries it.
      logConfigChange(previous, config);
      turnQueue = [];
      for (const client of clients.values()) {
        if (client.attached) logChannelDetached(client, "disabled");
        client.attached = false;
      }
      stopHealthWatch();
      return;
    }
    applyRuntimeConfig(config)
      .then(() => logConfigChange(previous, config))
      .catch(() => {});
  });
}

async function enqueueBatch(port, client, payload) {
  const config = await configStore.load();
  if (!config.enabled) return;
  const batch = payload.batch || {};
  const cues = payload.cues || [];
  if (!cues.length) return;
  if (running) {
    turnQueue.push({ port, client, batch, cues });
    return;
  }
  await runBatch(port, client, batch, cues, config);
}

/** Errors worth one more attempt (contract §3). Auth and quota are never retried. */
function isRetryable(errorCode) {
  if (!errorCode) return false;
  if (errorCode === "AUTH_401" || errorCode === "QUOTA_EXHAUSTED") return false;
  if (errorCode === "STALL_TIMEOUT" || errorCode === "HARD_TIMEOUT") return true;
  if (errorCode === "HOST_UNREACHABLE" || errorCode === "STREAM_CLOSED" || errorCode === "TIMEOUT") return true;
  return /^HTTP_5\d\d$/.test(errorCode);
}

/** One batch through the current session: the same prompt, streamed once. */
async function streamBatch(port, config, preset, batch, cues, prompt) {
  return streamTurn(config, sessions.current.sessionId, prompt, {
    batchId: batch.batchId,
    cueIds: batch.cueIds,
    presetId: preset.presetId,
    turnIndex,
    coveredSpeechSec: batch.coveredSpeechSec,
    stallTimeoutMs: preset.stallTimeoutMs,
    hardTimeoutMs: preset.hardTimeoutMs,
    onEvent: (event) => {
      const stage = event.type === "reasoning" ? "thinking"
        : event.type === "tool_call" || event.type === "tool_result" ? "lookup"
          : event.type === "delta" ? "generating" : null;
      if (stage) post(port, "TURN_STAGE", { batchId: batch.batchId, stage, elapsedMs: event.tMs });
    },
    // `batchId` rides along so an on-demand episode can drop cues still streaming for a previous one.
    onCue: (cue) => post(port, "CUE_TRANSLATED", { batchId: batch.batchId, translatedCue: { ...cue, readyAtMs: Date.now() } }),
  });
}

/**
 * One automatic retry of the same batch (contract §3). In strict single-session mode (Plan A), a
 * stalled turn is cancelled via POST /sessions/{id}/cancel and retried on the SAME persistent session
 * rather than spawning a second session.
 */
async function retryBatch(port, client, config, preset, batch, cues, prompt, result) {
  const health = await hostHealth(config);
  noteHostState(health, "retry");
  if (health !== "online") {
    post(port, "SESSION_STATUS", {
      session: sessions.current,
      hostState: health,
      messageZh: health === "auth-error" ? "API Key 无效，已停止重试" : "连不上本机 DSH，已停止重试",
    });
    return { result, retried: false };
  }
  const stalled = result.errorCode === "STALL_TIMEOUT" || result.errorCode === "HARD_TIMEOUT";
  if (stalled) {
    // The hung run is cancelled on the SAME persistent session (Plan A) before the batch goes again.
    logRuntimeEvent(client, "stall_cancel", { reason: result.errorCode, batchId: batch.batchId, retried: true });
    await sessions.endTurn(config, { stalled: true });
    post(port, "SESSION_STATUS", { session: sessions.current, hostState: "online", messageZh: "上一轮超时，已取消并在当前会话重试本批" });
    await new Promise((resolve) => setTimeout(resolve, 400));
    if (!sessions.current) return { result, retried: false };
  }
  batch.retryCount = 1;
  post(port, "TURN_STAGE", { batchId: batch.batchId, stage: "thinking", elapsedMs: 0 });
  const again = await streamBatch(port, config, preset, batch, cues, prompt);
  return { result: again, retried: true };
}

async function runBatch(port, client, batch, cues, config) {
  if (!sessions.current) {
    const session = await sessions.attach({
      config,
      channelSlug: client.channelSlug,
      onStatus: (status) => post(port, "SESSION_STATUS", status),
    }).catch(() => null);
    if (!session) return;
    logChannelAttached(session, client.channelSlug, null, client, Boolean(config.activeSessionId));
  }
  const preset = getPreset(batch.presetId || config.activePresetId) || getPreset("balanced-hq");
  running = true;
  sessions.beginTurn();
  turnIndex += 1;
  post(port, "TURN_STAGE", { batchId: batch.batchId, stage: "thinking", elapsedMs: 0 });
  let record = null;
  let session = sessions.current;
  try {
    const hints = await resolveHints(config, preset, batch).catch(() => []);
    const prompt = buildBatchPrompt({
      presetId: preset.presetId, batchId: batch.batchId, cues, scriptureHints: hints,
      channelSlug: client.channelSlug || "",
    });
    let result = await streamBatch(port, config, preset, batch, cues, prompt);
    if ((batch.retryCount || 0) === 0 && isRetryable(result.errorCode) && result.outcome !== "ok") {
      ({ result } = await retryBatch(port, client, config, preset, batch, cues, prompt, result));
    }
    record = result.record;
    session = sessions.current || session;
    telemetry.push(record);
    if (telemetry.length > 3000) telemetry.splice(0, telemetry.length - 3000);
    const status = result.outcome === "ok" ? "completed" : result.outcome === "partial" ? "partial"
      : result.outcome === "timeout" ? "aborted" : "failed";
    const stalled = result.errorCode === "STALL_TIMEOUT" || result.errorCode === "HARD_TIMEOUT";
    logTurn(record, client, { status, retryCount: batch.retryCount || 0 });
    if (stalled) {
      // A retry that stalled too: endTurn() cancels it, and this is the last trace of the turn.
      logRuntimeEvent(client, "stall_cancel", { reason: result.errorCode, batchId: batch.batchId, retried: false });
    }
    if (result.errorCode === "QUOTA_EXHAUSTED") {
      post(port, "SESSION_STATUS", { session, hostState: "offline", messageZh: "模型额度已用尽，翻译暂停；额度恢复后会继续" });
    }
    post(port, "BATCH_FINISHED", { batchId: batch.batchId, status, telemetry: record });
    await sessions.endTurn(config, { stalled });
    if (stalled) {
      post(port, "SESSION_STATUS", { session: sessions.current, hostState: "online", messageZh: "上一轮超时已取消，继续使用当前会话" });
    }
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    const failed = record || failedRecord(session, batch, preset, message);
    post(port, "BATCH_FINISHED", {
      batchId: batch.batchId,
      status: "failed",
      telemetry: failed,
    });
    if (!record) logTurn(failed, client, { status: "failed", retryCount: batch.retryCount || 0 });
    post(port, "SESSION_STATUS", {
      session: sessions.current,
      hostState: error.code === "AUTH_401" ? "auth-error" : "offline",
      messageZh: message.slice(0, 160),
    });
    await sessions.endTurn(config, { stalled: false }).catch(() => {});
  } finally {
    running = false;
    if (turnQueue.length && [...clients.values()].some((item) => item.attached)) {
      const next = turnQueue.shift();
      const fresh = await configStore.load();
      runBatch(next.port, next.client, next.batch, next.cues, fresh).catch(() => {});
    }
  }
}

function failedRecord(session, batch, preset, message) {
  return {
    recordId: "turn-" + Date.now().toString(16),
    sessionId: session ? session.sessionId : "",
    batchId: batch.batchId,
    presetId: preset.presetId,
    turnIndex,
    cueCount: batch.cueIds.length,
    coveredSpeechSec: batch.coveredSpeechSec || 0,
    ttftMs: null, thinkingMs: 0, toolMs: 0, totalTurnMs: 0, throughputRatioR: 0, toolCallCount: 0,
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheHitRate: 0,
    parsedCueCount: 0, missingCueCount: batch.cueIds.length,
    outcome: "error",
    errorCode: looksLikeQuotaExhaustion(message) ? "QUOTA_EXHAUSTED" : "TURN_ERROR",
    timestampMs: Date.now(),
  };
}

// ---------- runtime logs (data-model.md §14) ----------

/** The TurnTelemetryRecord fields a "turn" entry carries, by name (data-model.md §14). */
const TURN_LOG_FIELDS = Object.freeze([
  "batchId", "cueCount", "coveredSpeechSec", "ttftMs", "thinkingMs", "toolMs", "totalTurnMs",
  "throughputRatioR", "toolCallCount", "inputTokens", "outputTokens", "cacheReadTokens", "cacheHitRate",
  "parsedCueCount", "missingCueCount", "outcome", "errorCode",
]);
/** What the page may report as RUNTIME_EVENT (extension-messaging.md §3.1). */
const CONTENT_RUNTIME_EVENTS = Object.freeze(["overload_skip", "stream_detected", "host_error", "no_captions"]);
/** Settings that are bookkeeping rather than a choice: their change is not an event. */
const UNLOGGED_CONFIG_KEYS = Object.freeze(["activeSessionId", "reflectSessionId", "titleSessionId"]);

/** The HUD's vocabulary for a failed host call. */
function hostStateOf(error) {
  const code = String((error && error.code) || "");
  if (code === "AUTH_401") return "auth-error";
  if (code === "WORKSPACE_ERROR") return "workspace-error";
  return "offline";
}

/**
 * The envelope every runtime log entry shares: the session, channel, caption transport and preset
 * in force. An explicit `channelSlug` / `streamKind` overrides what the session and the attached
 * page say (a switch is logged once the session has already moved on; a detach after the page stopped).
 */
function logEnvelope({ channelSlug, streamKind, presetId, sessionId } = {}) {
  const session = sessions.current;
  const page = [...clients.values()].find((client) => client.attached) || null;
  return {
    sessionId: sessionId !== undefined ? sessionId : (session ? session.sessionId : ""),
    channelSlug: channelSlug !== undefined ? channelSlug
      : (session && session.channelSlug) || (page ? page.channelSlug : "") || "",
    streamKind: streamKind !== undefined ? streamKind : ((page && page.streamKind) || null),
    presetId: presetId !== undefined ? presetId : (session ? session.presetId : ""),
  };
}

/**
 * The one way an entry reaches the logger. Observability is never allowed to disturb what the
 * viewer is watching: an entry that cannot be queued is dropped, not thrown at a turn.
 */
function write(entry) {
  try {
    runtimeLogs.log(entry);
  } catch {
    // a broken entry costs one line of log, never a subtitle
  }
}

/**
 * Everything buffered goes to disk now, and expired chunks are pruned while at it. Handed to the
 * reflection coordinator: [TBN-Reflect] must find the latest logs when it starts reading (FR-024).
 */
function flushRuntimeLogs() {
  return runtimeLogs.flushAndPrune();
}

/**
 * A successful attach. `channel_switch` when the single persistent session just moved from one
 * channel to another — naming the dynamic prompt layers left in force — else `channel_attach`.
 */
function logChannelAttached(session, channelSlug, before, client, reused) {
  const layers = sessions.layerHashes || {};
  const envelope = logEnvelope({
    channelSlug, streamKind: client.streamKind, presetId: session.presetId, sessionId: session.sessionId,
  });
  const switched = Boolean(before && before.channelSlug && channelSlug && before.channelSlug !== channelSlug);
  write(switched ? {
    ...envelope,
    event: "channel_switch",
    detail: {
      fromChannelSlug: before.channelSlug,
      toChannelSlug: channelSlug,
      promptRulesHash: layers.promptRulesHash || "",
      channelCardHash: layers.channelCardHash || "",
      fromPromptRulesHash: before.promptRulesHash || "",
      fromChannelCardHash: before.channelCardHash || "",
    },
  } : {
    ...envelope,
    event: "channel_attach",
    detail: { channelSlug, resumed: Boolean(reused), turnCount: Number(session.turnCount) || 0 },
  });
}

/** The viewer left this channel, or translation was switched off: on disk at once, the page may be closing. */
function logChannelDetached(client, reason) {
  write({
    ...logEnvelope({ channelSlug: client.channelSlug, streamKind: client.streamKind }),
    event: "channel_detach",
    detail: { reason: String(reason || "detach").slice(0, 40) },
  });
  runtimeLogs.flush().catch(() => {});
}

/**
 * One completed or failed translation turn with the full latency breakdown of its
 * TurnTelemetryRecord, stamped with the turn's own completion time. Timeouts and errors reach the
 * disk at once.
 */
function logTurn(record, client, { status = "", retryCount = 0 } = {}) {
  if (!record) return;
  const detail = {};
  for (const field of TURN_LOG_FIELDS) detail[field] = record[field] === undefined ? null : record[field];
  detail.status = status;
  if (retryCount) detail.retryCount = retryCount;
  write({
    ...logEnvelope({
      channelSlug: client.channelSlug, streamKind: client.streamKind, presetId: record.presetId, sessionId: record.sessionId,
    }),
    event: "turn",
    ...(Number.isFinite(record.timestampMs) ? { atMs: record.timestampMs } : {}),
    detail,
  });
}

/** A runtime anomaly the background saw itself (data-model.md §14, `runtime_event`). */
function logRuntimeEvent(client, kind, detail) {
  write({
    ...logEnvelope({ channelSlug: client.channelSlug, streamKind: client.streamKind }),
    event: "runtime_event",
    detail: { kind, ...detail },
  });
}

/** A pacing anomaly or the caption transport in use, reported by the page (extension-messaging.md §3.1). */
function acceptRuntimeEvent(client, payload) {
  payload = payload && typeof payload === "object" ? payload : {};
  const kind = String(payload.kind || "");
  if (!CONTENT_RUNTIME_EVENTS.includes(kind)) return;
  const streamKind = RUNTIME_LOG_STREAM_KINDS.includes(payload.streamKind) ? payload.streamKind : null;
  if (streamKind) client.streamKind = streamKind;
  const detail = { kind };
  if (Number.isFinite(payload.lagSec)) detail.lagSec = Math.round(payload.lagSec * 10) / 10;
  if (Number.isInteger(payload.skippedCount) && payload.skippedCount >= 0) detail.skippedCount = payload.skippedCount;
  if (payload.reason) detail.reason = String(payload.reason).slice(0, 160);
  write({
    ...logEnvelope({ channelSlug: payload.channelSlug || client.channelSlug, streamKind: streamKind || undefined }),
    event: "runtime_event",
    detail,
  });
}

/** The host state the logs last saw: trouble is written when it begins, not at every check. */
let lastHostState = "online";

/**
 * Record host trouble once per change of state: `offline`, `auth-error` or `workspace-error`. A
 * turn that merely timed out is already in its own "turn" entry, and recovering needs none — the
 * next successful turn shows it.
 */
function noteHostState(state, source, extra = {}) {
  if (state === lastHostState) return;
  const previous = lastHostState;
  lastHostState = state;
  if (state === "online") return;
  write({
    ...logEnvelope(),
    event: "runtime_event",
    detail: { kind: "host_error", reason: state, source, previous, ...extra },
  });
}

/**
 * A setting changed while the extension is live. Only the NAMES of the changed settings are logged
 * — a value could be the API key — plus the dynamic prompt layers now in force.
 */
function logConfigChange(previous, next) {
  if (!previous || !next) return;
  const changed = [];
  for (const key of Object.keys(next)) {
    if (UNLOGGED_CONFIG_KEYS.includes(key)) continue;
    if (JSON.stringify(next[key]) !== JSON.stringify(previous[key])) changed.push(key.slice(0, 64));
  }
  if (!changed.length) return;
  const layers = sessions.layerHashes || {};
  write({
    ...logEnvelope(),
    event: "runtime_event",
    detail: {
      kind: "config_change",
      source: "settings",
      changed,
      activePresetId: next.activePresetId || "",
      promptRulesHash: layers.promptRulesHash || "",
      channelCardHash: layers.channelCardHash || "",
    },
  });
}

/** Which dynamic prompt layers a reflection moved (L2 rules, L2b channel card): the rest is not an event. */
function logRulesUpdate(before) {
  const after = sessions.layerHashes;
  if (!after) return;
  const previous = before || {};
  const changed = [];
  if (previous.promptRulesHash !== after.promptRulesHash) changed.push("prompt_rules.md");
  if (previous.channelCardHash !== after.channelCardHash) changed.push("channels/" + (after.channelSlug || "") + ".md");
  if (!changed.length) return;
  write({
    ...logEnvelope(),
    event: "runtime_event",
    detail: {
      kind: "config_change",
      source: "reflection",
      changed,
      promptRulesHash: after.promptRulesHash,
      channelCardHash: after.channelCardHash,
    },
  });
}

/**
 * One best-effort retention sweep per worker start (FR-025): chunks older than 30 days go, nothing
 * else is touched, and nothing waits on the result. The same once-per-lifetime latch guards the
 * first flush, so a worker start never sweeps twice; every reflection flushes and prunes again.
 */
async function pruneRuntimeLogsAtStartup() {
  if (!configStore) return;
  try {
    const config = await configStore.load();
    // Switched off means idle: no request goes to the host until translation is on again.
    if (!config.enabled || !config.workspaceId) return;
    runtimeLogs.triggerPruneOnce();
  } catch {
    // best effort: the next flush prunes again
  }
}

// ---------- explicit citations, for the hybrid preset ----------

/** "Rom 4:19" (and the spellings a speaker uses) → the verse, read from the workspace library. */
async function resolveHints(config, preset, batch) {
  if (preset.bibleLookupMode !== "hybrid") return [];
  const hints = (batch.scriptureHints || []).filter((hint) => hint && hint.reference).slice(0, 5);
  const resolved = [];
  for (const hint of hints) {
    const verse = await readVerse(config, hint.reference).catch(() => null);
    if (verse) resolved.push({ reference: hint.reference, english: verse.english, cnvs: verse.chinese });
  }
  return resolved;
}

async function readVerse(config, reference) {
  const hit = String(reference).trim().match(/^(.+?)\s+(\d{1,3})\s*:\s*(\d{1,3})$/);
  if (!hit) return null;
  const book = bookOf(hit[1]);
  if (!book) return null;
  let lines = verseCache.get(book.code);
  if (!lines) {
    const workspacePath = await resolveWorkspacePath(config, { client: dsh });
    if (!workspacePath) return null;
    const directory = workspacePath.replace(/[\\/]+$/, "") + "\\bible\\cnvs_en";
    const entries = await dsh.directoryEntries(config, directory);
    const file = (entries || []).find((entry) => String(entry.name || "").includes("_" + book.code.toUpperCase() + "_"));
    if (!file) return null;
    const response = await fetch(config.dshBaseUrl.replace(/\/+$/, "") + "/fs/download?path="
      + encodeURIComponent(directory + "\\" + file.name), {
      headers: { Authorization: "Bearer " + config.dshApiKey },
      cache: "no-store",
      credentials: "omit",
    });
    if (!response.ok) return null;
    lines = (await response.text()).split(/\r?\n/).filter(Boolean);
    verseCache.set(book.code, lines);
  }
  const prefix = `${book.code} ${Number(hit[2])}:${Number(hit[3])} |`;
  const line = lines.find((row) => row.startsWith(prefix));
  if (!line) return null;
  const parts = line.split(" | ");
  if (parts.length < 3) return null;
  return { english: parts[1], chinese: parts[2] };
}

// ---------- health ----------

function startHealthWatch() {
  if (healthTimer) return;
  healthTimer = setInterval(async () => {
    if (![...clients.values()].some((client) => client.attached)) return;
    const config = await configStore.load();
    if (!config.enabled) {
      stopHealthWatch();
      return;
    }
    const state = await hostHealth(config);
    noteHostState(state, "health-check");
    broadcast("SESSION_STATUS", { session: sessions.current, hostState: state, messageZh: statusMessage(state) });
  }, HEALTH_CHECK_MS);
}

function stopHealthWatch() {
  if (!healthTimer) return;
  clearInterval(healthTimer);
  healthTimer = null;
}

function statusMessage(state) {
  if (state === "online") return "";
  if (state === "auth-error") return "API Key 无效，请在设置里重新填写";
  if (state === "workspace-error") return "翻译工作区不可用";
  return "连不上本机 DSH，请确认 DSH 正在运行";
}

// ---------- telemetry export (contract §6) ----------

function exportTelemetry(session, config) {
  const header = {
    type: "session_meta",
    sessionId: session ? session.sessionId : "",
    channelSlug: session ? session.channelSlug : "",
    presetId: config.activePresetId,
    exportedAtIso: new Date().toISOString(),
  };
  return [JSON.stringify(header), ...telemetry.map((record) => JSON.stringify({ type: "turn", ...record }))].join("\n") + "\n";
}

const stamp = () => new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);

// ---------- options page ----------

// The toolbar button has no popup: clicking it opens the settings page (the one place the key and the
// workspace are entered).
chrome.action.onClicked.addListener(() => {
  chrome.runtime.openOptionsPage();
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== "string") return false;
  if (message.type === "OPEN_OPTIONS") {
    chrome.runtime.openOptionsPage();
    sendResponse({ ok: true });
    return false;
  }
  if (message.type === "TEST_DSH_CONNECTION") {
    (async () => {
      const config = validateConfig(message.payload || {}).config;
      try {
        const status = await dsh.status(config, { timeoutMs: 10000 });
        const models = await dsh.models(config);
        const workspaces = await dsh.workspaces(config);
        const resolvedWorkspaces = await Promise.all((workspaces || []).map(async (workspace) => ({
          id: workspace.id,
          name: workspace.title || workspace.name,
          path: workspace.path || await resolveWorkspacePath(config, { client: dsh, workspace }).catch(() => ""),
        })));
        sendResponse({
          ok: true,
          statusCode: 200,
          status,
          models: (models.models || []).map((model) => model.id),
          workspaces: resolvedWorkspaces,
        });
      } catch (error) {
        sendResponse({ ok: false, statusCode: error.status || null, errorZh: error.message || String(error) });
      }
    })();
    return true;
  }
  if (message.type === "CREATE_TRANSLATION_WORKSPACE") {
    (async () => {
      const config = validateConfig(message.payload || {}).config;
      try {
        const created = await dsh.createWorkspace(config, message.payload.path, message.payload.name || DEFAULT_WORKSPACE_TITLE);
        if (created && created.id && message.payload.path) {
          rememberWorkspacePath(config, created.id, message.payload.path, dsh);
        }
        sendResponse({ ok: true, workspaceId: created.id });
      } catch (error) {
        sendResponse({ ok: false, errorZh: error.message || String(error) });
      }
    })();
    return true;
  }
  if (message.type === "PRESETS") {
    sendResponse({ ok: true, presets: QUALITY_PRESETS, model: MODEL_ID });
    return false;
  }
  if (message.type === "GET_REFLECTION_STATUS") {
    (async () => {
      try {
        const config = await configStore.load();
        const status = await reflect.status(config);
        const meta = await configStore.loadMeta().catch(() => null);
        if (status && status.state && !status.state.promptRulesLength && meta && meta.promptRulesLength > 0) {
          status.state = {
            ...status.state,
            promptRulesLength: meta.promptRulesLength,
            promptRulesHash: meta.promptRulesHash || "",
          };
        }
        sendResponse({ ok: true, ...status });
      } catch (error) {
        sendResponse({ ok: false, errorZh: error && error.message ? error.message : String(error) });
      }
    })();
    return true;
  }
  if (message.type === "SYNC_TITLE_CACHE") {
    (async () => {
      try {
        const config = await configStore.load();
        if (!config || config.channelLabelsEnabled === false || !isConfigured(config)) {
          sendResponse({ ok: true, skipped: true });
          return;
        }
        const result = await titleManager.hydrate(config, null, { force: true });
        sendResponse({ ok: true, ...(result || {}) });
      } catch (error) {
        sendResponse({ ok: false, errorZh: error && error.message ? error.message : String(error) });
      }
    })();
    return true;
  }
  if (message.type === "REQUEST_CARD_TITLES") {
    (async () => {
      try {
        const config = await configStore.load();
        const items = message.payload && Array.isArray(message.payload.items) ? message.payload.items : [];
        const result = await titleManager.requestCards(config, items);
        sendResponse(result && typeof result === "object" ? result : { ok: false, queued: 0, translated: 0 });
      } catch (error) {
        sendResponse({ ok: false, queued: 0, translated: 0, errorZh: error && error.message ? error.message : String(error) });
      }
    })();
    return true;
  }
  if (message.type === "RUN_REFLECTION_NOW") {
    (async () => {
      try {
        const config = await configStore.load();
        const result = await reflect.run({
          config,
          force: message.payload && message.payload.force !== false,
          onRulesUpdated: () => applyUpdatedRules(),
          flushRuntimeLogs,
        });
        sendResponse({
          ok: Boolean(result && result.ok),
          running: Boolean(result && result.running),
          skipped: Boolean(result && result.skipped),
          state: result && result.state,
          errorZh: result && result.errorZh,
        });
      } catch (error) {
        sendResponse({ ok: false, errorZh: error && error.message ? error.message : String(error) });
      }
    })();
    return true;
  }
  return false;
});

// No session is ever deleted by the extension: a "New Program" simply leaves the old [TBN-Sub] one
// behind, and sessions created outside this extension are never touched.

// Retention of the runtime logs, once per worker start (FR-025); it prunes again on every flush.
pruneRuntimeLogsAtStartup();
