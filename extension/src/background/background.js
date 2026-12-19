// MV3 service worker: watches the player's own live session, keeps the persistent [TBN-Sub] session,
// runs one translation turn at a time, and keeps the telemetry the HUD exports.
//
// The port to each live channel page stays open while translating; that is what keeps this worker
// alive across turns (contract extension-messaging.md §3).
import { DEFAULT_WORKSPACE_TITLE, HEALTH_CHECK_MS, MODEL_ID, QUALITY_PRESETS, getPreset } from "../shared/constants.js";
import { bookOf } from "../shared/bible.js";
import { configStore } from "../shared/storage.js";
import { validateConfig } from "../shared/validators.js";
import { buildBatchPrompt } from "../shared/harness_render.js";
import { classifyPlaylistUrl, shouldAdoptPlaylist } from "../engine/hls_poller.js";
import { dsh, hostHealth, looksLikeQuotaExhaustion, resetProviderCache, streamTurn } from "./dsh_client.js";
import { SessionManager } from "./session_manager.js";
import { ReflectManager, createReflectStateStore } from "./reflect_manager.js";
/** Where the captured playlist of each tab survives a service-worker restart (MV3 unloads it). */
const PLAYLIST_STORE_KEY = "tbnSubPlaylists";

const tabs = new Map(); // tabId -> { lowestUrl, variantUrl, capturedAtMs }
const clients = new Map(); // port -> { tabId, channelSlug, attached }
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
  clients.set(port, { tabId, channelSlug: "", attached: false });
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
    case "DETACH_CHANNEL":
      client.attached = false;
      turnQueue = [];
      if (payload.reason === "nav-away" || payload.reason === "channel-switch") forgetPlaylist(client.tabId);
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
      const result = await sessions.compact(config);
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
    client.attached = false;
    stopHealthWatch();
    return;
  }
  client.channelSlug = channelSlug;
  client.attached = true;
  const session = await sessions.attach({
    config,
    channelSlug,
    onStatus: (status) => post(port, "SESSION_STATUS", status),
  }).catch((error) => {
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
    if (captured && captured.channelSlug && channelSlug && captured.channelSlug !== channelSlug) {
      // Same-tab channel switch: the saved playlist belongs to the previous channel; drop it.
      await forgetPlaylist(client.tabId);
    } else if (captured) {
      post(port, "PLAYLIST_CAPTURED", captured);
    }
    startHealthWatch();
    // Periodic self-iteration: first attach starts the due clock; when due it runs concurrently in
    // its own [TBN-Reflect] session (never blocks live [TBN-Sub] translation). Reload the config
    // after attach because sessions.attach() may just have persisted activeSessionId.
    reflect.markBaseline()
      .then(() => configStore.load())
      .then((fresh) => reflect.maybeRunDue({
        config: fresh,
        onRulesUpdated: async () => {
          const latest = await configStore.load();
          await applyRuntimeConfig(latest, sessions.current ? sessions.current.channelSlug : "");
        },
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

if (configStore) {
  // chrome.storage.local.onChanged: every save from the settings page or another tab lands here.
  let lastBaseUrl = "";
  configStore.onChanged((config) => {
    if (lastBaseUrl && config.dshBaseUrl !== lastBaseUrl) resetProviderCache();
    lastBaseUrl = config.dshBaseUrl;
    if (!config.enabled) {
      // Master switch turned off: stop background health checks and drop queued batches immediately.
      turnQueue = [];
      for (const client of clients.values()) client.attached = false;
      stopHealthWatch();
      return;
    }
    applyRuntimeConfig(config).catch(() => {});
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
    onCue: (cue) => post(port, "CUE_TRANSLATED", { translatedCue: { ...cue, readyAtMs: Date.now() } }),
  });
}

/**
 * One automatic retry of the same batch (contract §3). In strict single-session mode (Plan A), a
 * stalled turn is cancelled via POST /sessions/{id}/cancel and retried on the SAME persistent session
 * rather than spawning a second session.
 */
async function retryBatch(port, client, config, preset, batch, cues, prompt, result) {
  const health = await hostHealth(config);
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
    post(port, "BATCH_FINISHED", {
      batchId: batch.batchId,
      status: "failed",
      telemetry: record || failedRecord(session, batch, preset, message),
    });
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
    const workspaces = await dsh.workspaces(config);
    const workspace = workspaces.find((item) => item.id === config.workspaceId);
    if (!workspace || !workspace.path) return null;
    const directory = workspace.path.replace(/[\\/]+$/, "") + "\\bible\\cnvs_en";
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
        sendResponse({
          ok: true,
          statusCode: 200,
          status,
          models: (models.models || []).map((model) => model.id),
          workspaces: (workspaces || []).map((workspace) => ({ id: workspace.id, name: workspace.title || workspace.name, path: workspace.path })),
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
  if (message.type === "RUN_REFLECTION_NOW") {
    (async () => {
      try {
        const config = await configStore.load();
        const result = await reflect.run({
          config,
          force: message.payload && message.payload.force !== false,
          onRulesUpdated: async () => {
            const fresh = await configStore.load();
            await applyRuntimeConfig(fresh, sessions.current ? sessions.current.channelSlug : "");
          },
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
