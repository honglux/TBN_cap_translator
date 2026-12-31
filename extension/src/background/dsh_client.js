// Client of the local DSH web service, inside the extension's service worker (contract
// dsh-web-service-client.md). Loopback only: the API key never leaves chrome.storage.local.
import { NdjsonParser } from "../engine/ndjson_parser.js";
import { MODEL_ID } from "../shared/constants.js";

const TERMINAL = new Set(["turn_end", "done", "error", "http_error", "transport_error"]);

/** GET /models names the provider that owns a model; POST /sessions only honours reasoningEffort with it. */
const PROVIDER_TTL_MS = 300000; // the host does not change providers mid-viewing
const providers = new Map(); // base URL -> { provider, atMs }
/** DSH 0.4.0 omits `path` on GET /workspaces; resolved session `cwd` values are cached per client. */
let workspacePathCaches = new WeakMap(); // client -> Map<baseUrl|workspaceId, { path, atMs }>

export class HostError extends Error {
  constructor(code, message, status = null) {
    super(message);
    this.code = code;
    this.status = status;
  }
}

/** Does an error text say the model account has run out of quota? */
export function looksLikeQuotaExhaustion(text) {
  const value = String(text || "").toLowerCase();
  return ["quota", "insufficient", "balance", "额度", "余额", "rate limit", "ratelimit", "too many requests", "exhausted"]
    .some((sign) => value.includes(sign));
}

/**
 * One request to the host. Loopback traffic must not go through the system proxy: the extension's
 * host permissions cover 127.0.0.1 and Chrome connects directly for them.
 */
async function request(config, path, { method = "GET", body = null, signal = null, timeoutMs = 30000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  if (signal) signal.addEventListener("abort", onAbort, { once: true });
  try {
    const response = await fetch(config.dshBaseUrl.replace(/\/+$/, "") + path, {
      method,
      headers: {
        Authorization: "Bearer " + config.dshApiKey,
        ...(body === null ? {} : { "Content-Type": "application/json; charset=utf-8" }),
      },
      body: body === null ? undefined : JSON.stringify(body),
      signal: controller.signal,
      cache: "no-store",
      credentials: "omit",
    });
    if (response.status === 401) throw new HostError("AUTH_401", "API Key 被拒绝（401）", 401);
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new HostError("HTTP_" + response.status, `请求失败（${response.status}）：${text.slice(0, 200)}`, response.status);
    }
    const document = await response.json().catch(() => ({}));
    if (document && document.ok === false) {
      throw new HostError(document.code || "ERROR", document.error || "请求失败", response.status);
    }
    return document.data === undefined ? document : document.data;
  } catch (error) {
    if (error instanceof HostError) throw error;
    const name = error && error.name;
    if (name === "AbortError") throw new HostError("TIMEOUT", "连接本机 DSH 超时");
    throw new HostError("HOST_UNREACHABLE", "连不上本机 DSH（127.0.0.1）");
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onAbort);
  }
}

/**
 * Read a workspace text file as raw UTF-8: GET /fs/download?path=<abs>&inline=1 (contract §2.1).
 * The host streams the file itself (not a JSON envelope); HTTP 404 means the file does not exist yet.
 */
async function readRawText(config, absPath, { signal = null, timeoutMs = 15000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  if (signal) signal.addEventListener("abort", onAbort, { once: true });
  try {
    const response = await fetch(config.dshBaseUrl.replace(/\/+$/, "") + "/fs/download?path="
      + encodeURIComponent(absPath) + "&inline=1", {
      method: "GET",
      headers: { Authorization: "Bearer " + config.dshApiKey },
      signal: controller.signal,
      cache: "no-store",
      credentials: "omit",
    });
    if (response.status === 404) return null;
    if (response.status === 401) throw new HostError("AUTH_401", "API Key 被拒绝（401）", 401);
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new HostError("HTTP_" + response.status, `请求失败（${response.status}）：${text.slice(0, 200)}`, response.status);
    }
    return await response.text();
  } catch (error) {
    if (error instanceof HostError) throw error;
    if (error && error.name === "AbortError") throw new HostError("TIMEOUT", "连接本机 DSH 超时");
    throw new HostError("HOST_UNREACHABLE", "连不上本机 DSH（127.0.0.1）");
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener("abort", onAbort);
  }
}

/**
 * One request whose outcome is the HTTP status alone (no JSON envelope to unwrap): the workspace
 * file-system writes of contract §2.1. Returns the raw Response; only a refused key (401) and
 * transport failures are raised here, the caller decides what the other statuses mean.
 */
async function rawRequest(config, path, { method = "POST", headers = {}, body = null, timeoutMs = 30000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(config.dshBaseUrl.replace(/\/+$/, "") + path, {
      method,
      headers: { Authorization: "Bearer " + config.dshApiKey, ...headers },
      body,
      signal: controller.signal,
      cache: "no-store",
      credentials: "omit",
    });
    if (response.status === 401) throw new HostError("AUTH_401", "API Key 被拒绝（401）", 401);
    return response;
  } catch (error) {
    if (error instanceof HostError) throw error;
    if (error && error.name === "AbortError") throw new HostError("TIMEOUT", "连接本机 DSH 超时");
    throw new HostError("HOST_UNREACHABLE", "连不上本机 DSH（127.0.0.1）");
  } finally {
    clearTimeout(timer);
  }
}

async function refusedStatus(response, what) {
  const text = await response.text().catch(() => "");
  throw new HostError("HTTP_" + response.status, `${what}失败（${response.status}）：${text.slice(0, 200)}`, response.status);
}

export const dsh = {
  status: (config, options) => request(config, "/system/status", options),
  models: (config, options) => request(config, "/models", options),
  workspaces: (config, options) => request(config, "/workspaces", options),
  createWorkspace: (config, path, title) => request(config, "/workspaces", { method: "POST", body: { path, title } }),
  /**
   * Entries of a local directory. The host answers `{ data: { path, entries, … } }`; callers want the
   * array (0.9.4 changed this from a bare array — reading `data` directly silently emptied the list).
   */
  directoryEntries: async (config, path, options) => {
    const data = await request(config, "/fs/list?path=" + encodeURIComponent(path) + "&all=1", options);
    if (Array.isArray(data)) return data;
    return data && Array.isArray(data.entries) ? data.entries : [];
  },
  /** GET /fs/download — raw UTF-8 text of a workspace file, or null on HTTP 404. */
  readTextFile: (config, absPath, options) => readRawText(config, absPath, options),
  /**
   * POST /fs/mkdir — one subdirectory inside the workspace. The host answers 200 when it created
   * the directory and 409 ALREADY_EXISTS when it is already there: both mean "ready".
   */
  mkdir: async (config, parentPath, name, { timeoutMs = 15000 } = {}) => {
    const response = await rawRequest(config, "/fs/mkdir", {
      method: "POST",
      headers: { "Content-Type": "application/json; charset=utf-8" },
      body: JSON.stringify({ path: parentPath, name }),
      timeoutMs,
    });
    if (response.status === 409) return { ready: true, existed: true };
    if (!response.ok) await refusedStatus(response, "创建目录");
    return { ready: true, existed: false };
  },
  /**
   * POST /fs/upload — persist one raw UTF-8 text file (the body is the file content itself, not
   * JSON). The host de-dupes a colliding file name with a `-1`, `-2` suffix and answers 200.
   */
  uploadTextFile: async (config, dirPath, filename, text, { timeoutMs = 30000 } = {}) => {
    const body = String(text ?? "");
    if (!body) throw new HostError("EMPTY_UPLOAD", "上传的文件内容不能为空");
    const response = await rawRequest(config, "/fs/upload?path=" + encodeURIComponent(dirPath)
      + "&filename=" + encodeURIComponent(filename), {
      method: "POST",
      headers: { "Content-Type": "application/octet-stream" },
      body,
      timeoutMs,
    });
    if (!response.ok) await refusedStatus(response, "写入文件");
    // { ok, data } envelope or a bare object: either way the stored name is what we want to know.
    const document = await response.json().catch(() => null);
    const data = document && document.data !== undefined ? document.data : document;
    return { uploaded: true, filename: (data && (data.filename || data.name)) || filename };
  },
  /**
   * DELETE /fs/remove — delete one workspace file. 200 removed it, 404 means it was already gone:
   * both count as success, so a prune never fails on a file another run removed first.
   */
  removeFile: async (config, absPath, { timeoutMs = 15000 } = {}) => {
    const response = await rawRequest(config, "/fs/remove?path=" + encodeURIComponent(absPath), {
      method: "DELETE", timeoutMs,
    });
    if (response.status === 404) return { removed: false, absent: true };
    if (!response.ok) await refusedStatus(response, "删除文件");
    return { removed: true, absent: false };
  },
  /** GET /sessions/{id}/history — cold-safe paginated message history (contract §2.1). */
  sessionHistory: async (config, sessionId, { maxMessages = 100, beforeSeq = null } = {}, options) => {
    let path = "/sessions/" + encodeURIComponent(sessionId) + "/history?maxMessages=" + encodeURIComponent(maxMessages);
    if (beforeSeq !== null && beforeSeq !== undefined) path += "&beforeSeq=" + encodeURIComponent(beforeSeq);
    const data = await request(config, path, options);
    return {
      messages: Array.isArray(data && data.messages) ? data.messages : [],
      hasMore: Boolean(data && data.hasMore),
      totalMessages: Number(data && data.totalMessages) || 0,
      totalEvents: Number(data && data.totalEvents) || 0,
    };
  },
  listSessions: async (config, workspaceId, options) => {
    const query = workspaceId ? "?workspaceId=" + encodeURIComponent(workspaceId) : "";
    const data = await request(config, "/sessions" + query, options);
    return Array.isArray(data) ? data : [];
  },
  getSession: (config, sessionId) => request(config, "/sessions/" + encodeURIComponent(sessionId)),
  createSession: (config, body) => request(config, "/sessions", { method: "POST", body }),
  /** PUT /sessions/{id} — the only reliable way to change reasoningEffort on a live session. */
  updateSession: (config, sessionId, patch) => request(config, "/sessions/" + encodeURIComponent(sessionId),
    { method: "PUT", body: patch }),
  setSystemPrompt: (config, sessionId, systemPrompt) => request(config, "/sessions/" + encodeURIComponent(sessionId) + "/system-prompt",
    { method: "PUT", body: { systemPrompt } }),
  setPermission: (config, sessionId, preset) => request(config, "/sessions/" + encodeURIComponent(sessionId) + "/permission",
    { method: "PUT", body: { preset } }),
  cancelSession: (config, sessionId) => request(config, "/sessions/" + encodeURIComponent(sessionId) + "/cancel",
    { method: "POST", body: {} }),
  compact: (config, sessionId) => request(config, "/sessions/" + encodeURIComponent(sessionId) + "/compact", { method: "POST", body: {} }),
  deleteSession: (config, sessionId) => request(config, "/sessions/" + encodeURIComponent(sessionId), { method: "DELETE" }),
};

/**
 * The provider that owns MODEL_ID (`deepseek-account` on this host). `POST /sessions` without it
 * ignores reasoningEffort and leaves the session at the host default ("max").
 */
export async function providerFor(config, { force = false } = {}) {
  const key = String(config.dshBaseUrl || "");
  const cached = providers.get(key);
  if (!force && cached && Date.now() - cached.atMs < PROVIDER_TTL_MS) return cached.provider;
  const data = await dsh.models(config);
  const list = Array.isArray(data) ? data : (data && Array.isArray(data.models) ? data.models : []);
  const hit = list.find((model) => model && model.id === MODEL_ID);
  const provider = (hit && hit.provider) || (data && data.defaultModel && data.defaultModel.provider) || "";
  if (provider) providers.set(key, { provider, atMs: Date.now() });
  return provider;
}

/** Forget the provider and workspace-path lookups (the settings page changed the host). */
export function resetProviderCache() {
  providers.clear();
  workspacePathCaches = new WeakMap();
}

function workspaceCacheFor(client) {
  let cache = workspacePathCaches.get(client);
  if (!cache) {
    cache = new Map();
    workspacePathCaches.set(client, cache);
  }
  return cache;
}

const workspaceCacheKey = (config, workspaceId) => `${String((config && config.dshBaseUrl) || "")}|${String(workspaceId || "")}`;

/** Remember a newly created or resolved workspace path so DSH 0.4.0 empty workspaces resolve too. */
export function rememberWorkspacePath(config, workspaceId, path, client = dsh) {
  const clean = String(path || "").trim();
  if (!clean || !workspaceId || !client) return;
  workspaceCacheFor(client).set(workspaceCacheKey(config, workspaceId), { path: clean, atMs: Date.now() });
}

const directWorkspacePath = (workspace) => String(
  (workspace && (workspace.path || workspace.cwd || workspace.rootPath || workspace.directory)) || "",
).trim();

/**
 * Resolve the absolute local path of a workspace across both DSH 0.3.x (which returns `path` on
 * GET /workspaces) and DSH 0.4.0+ (which omits `path` on GET /workspaces and reports `cwd` on
 * GET /sessions/{id}). Returns "" when the workspace does not exist or has no resolvable path.
 */
export async function resolveWorkspacePath(config, { client = dsh, force = false, workspace = null } = {}) {
  const workspaceId = String((workspace && workspace.id) || (config && config.workspaceId) || "").trim();
  if (!workspaceId || !client) return "";
  let chosen = workspace;
  if (!chosen) {
    const workspaces = await client.workspaces(config);
    const list = Array.isArray(workspaces) ? workspaces : [];
    chosen = list.find((item) => item && item.id === workspaceId) || null;
  }
  if (!chosen) return "";
  const direct = directWorkspacePath(chosen);
  if (direct) {
    rememberWorkspacePath(config, workspaceId, direct, client);
    return direct;
  }
  const cache = workspaceCacheFor(client);
  const key = workspaceCacheKey(config, workspaceId);
  const cached = cache.get(key);
  if (!force && cached && Date.now() - cached.atMs < PROVIDER_TTL_MS) return cached.path;
  if (typeof client.getSession !== "function") return "";

  const candidates = [];
  const pushId = (id) => {
    const value = typeof id === "string" ? id.trim() : "";
    if (value && !candidates.includes(value)) candidates.push(value);
  };
  if (config && config.workspaceId === workspaceId) {
    pushId(config.titleSessionId);
    pushId(config.activeSessionId);
    pushId(config.reflectSessionId);
  }
  if (Array.isArray(chosen.sessionIds)) {
    for (const id of chosen.sessionIds.slice(0, 6)) pushId(id);
  }
  if (!candidates.length && typeof client.listSessions === "function") {
    try {
      const list = await client.listSessions(config, workspaceId);
      const sorted = [...(Array.isArray(list) ? list : [])]
        .sort((a, b) => Number((b && b.updatedAt) || 0) - Number((a && a.updatedAt) || 0));
      for (const item of sorted.slice(0, 6)) pushId(item && (item.id || item.sessionId));
    } catch {
      // fall through: return "" below
    }
  }
  for (const sessionId of candidates.slice(0, 6)) {
    let detail = null;
    try {
      detail = await client.getSession(config, sessionId);
    } catch {
      detail = null;
    }
    if (!detail || typeof detail !== "object") continue;
    const detailWorkspaceId = detail.workspaceId || detail.workspace_id || "";
    if (detailWorkspaceId && detailWorkspaceId !== workspaceId) continue;
    const cwd = String(detail.cwd || detail.workspacePath || detail.path || "").trim();
    if (cwd) {
      rememberWorkspacePath(config, workspaceId, cwd, client);
      return cwd;
    }
  }
  return "";
}

/** Health as the HUD shows it: "online", "offline", "auth-error". */
export async function hostHealth(config) {
  try {
    await dsh.status(config, { timeoutMs: 8000 });
    return "online";
  } catch (error) {
    return error.code === "AUTH_401" ? "auth-error" : "offline";
  }
}

/**
 * One streaming turn. Returns a promise of { record, cues, deltas, outcome, errorCode }.
 *
 * `onEvent({ type, data, tMs })` sees every frame (for the HUD stage indicator); `onCue(translatedCue)`
 * sees each parsed cue as soon as its line is complete. The turn stops on turn_end, on an error, or
 * when it stalls (no reasoning / tool / delta for stallTimeoutMs) or runs past hardTimeoutMs.
 */
export async function streamTurn(config, sessionId, prompt, {
  batchId, cueIds, presetId, turnIndex, coveredSpeechSec,
  stallTimeoutMs = 25000, hardTimeoutMs = 60000, onEvent = null, onCue = null, signal = null,
} = {}) {
  const started = performance.now();
  const parser = new NdjsonParser({ cueIds, batchId });
  const record = {
    recordId: "turn-" + Math.random().toString(16).slice(2, 10) + Date.now().toString(16),
    sessionId, batchId, presetId, turnIndex, cueCount: cueIds.length,
    coveredSpeechSec: Math.round(coveredSpeechSec * 100) / 100,
    ttftMs: null, thinkingMs: 0, toolMs: 0, totalTurnMs: 0, throughputRatioR: 0, toolCallCount: 0,
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheHitRate: 0,
    parsedCueCount: 0, missingCueCount: 0, outcome: "error", errorCode: null, timestampMs: Date.now(),
  };
  const deltas = [];
  const cues = [];
  const openCalls = [];
  let mark = 0;
  let stepStartMs = 0;
  let firstOutputMs = null;
  let stepReasoningCounted = false;
  let outcome = "error";
  let errorCode = "STREAM_CLOSED";

  const controller = new AbortController();
  if (signal) signal.addEventListener("abort", () => controller.abort(), { once: true });
  let stallTimer = null;
  let hardTimer = null;
  let aborted = null;
  const armStall = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      aborted = "STALL_TIMEOUT";
      controller.abort();
    }, stallTimeoutMs);
  };
  hardTimer = setTimeout(() => {
    aborted = "HARD_TIMEOUT";
    controller.abort();
  }, hardTimeoutMs);

  const consume = (event) => {
    const elapsed = Math.round(performance.now() - started);
    event.tMs = elapsed;
    if (onEvent) onEvent(event);
    const kind = event.type;
    if (kind === "delta") {
      if (record.ttftMs === null) record.ttftMs = elapsed;
      if (firstOutputMs === null) firstOutputMs = elapsed;
      const chunk = event.data && event.data.delta ? event.data.delta : "";
      deltas.push(chunk);
      for (const cue of parser.push(chunk)) {
        cues.push(cue);
        if (onCue) onCue(cue);
      }
    } else if (kind === "reasoning") {
      const hasReasoningText = Boolean(event.data
        && String(event.data.delta ?? event.data.reasoning ?? event.data.thinking ?? "").trim());
      if (firstOutputMs === null) {
        // Streaming or pre-output reasoning: measure directly from the previous progress mark.
        record.thinkingMs += Math.max(0, elapsed - mark);
        stepReasoningCounted = true;
      } else if (!stepReasoningCounted && hasReasoningText) {
        // dsh-web-service 0.10.4 flushes the step's aggregated reasoning block right AFTER the
        // step's delta/tool_call frames (so elapsed - mark is ~0 ms). Credit the pre-output span
        // of this step so HUD and runtime logs reflect actual reasoning latency.
        record.thinkingMs += Math.max(0, firstOutputMs - stepStartMs);
        stepReasoningCounted = true;
      }
    } else if (kind === "tool_call") {
      if (firstOutputMs === null) firstOutputMs = elapsed;
      record.toolCallCount++;
      openCalls.push(elapsed);
    } else if (kind === "tool_result") {
      if (openCalls.length) record.toolMs += Math.max(0, elapsed - openCalls.shift());
      if (!openCalls.length) {
        stepStartMs = elapsed;
        firstOutputMs = null;
        stepReasoningCounted = false;
      }
    } else if (kind === "usage") {
      const usage = (event.data && event.data.usage) || {};
      record.inputTokens += Number(usage.inputTokens) || 0;
      record.outputTokens += Number(usage.outputTokens) || 0;
      record.cacheReadTokens += Number(usage.cacheReadTokens) || 0;
    }
    if (kind === "reasoning" || kind === "tool_call" || kind === "tool_result" || kind === "delta") {
      mark = elapsed;
      armStall();
    }
  };

  armStall();
  try {
    const response = await fetch(config.dshBaseUrl.replace(/\/+$/, "") + "/sessions/" + encodeURIComponent(sessionId) + "/prompt-stream", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + config.dshApiKey,
        "Content-Type": "application/json; charset=utf-8",
        Accept: "text/event-stream",
      },
      body: JSON.stringify({ prompt, mode: "normal" }),
      signal: controller.signal,
      cache: "no-store",
      credentials: "omit",
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      throw new HostError(response.status === 401 ? "AUTH_401" : "HTTP_" + response.status, text.slice(0, 200), response.status);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    let name = null;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, "");
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (line === "") {
          name = null;
          continue;
        }
        if (line.startsWith("event:")) {
          name = line.slice(6).trim();
          continue;
        }
        if (line.startsWith(":")) continue; // ": ping" does not reset the stall timer
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (payload === "" || payload === "[DONE]") continue;
        let data = null;
        try {
          data = JSON.parse(payload);
        } catch {
          continue;
        }
        const type = data === "done" ? "done" : (name || classify(data));
        name = null;
        consume({ type, data });
        if (type === "turn_end") {
          outcome = "ok";
          errorCode = null;
        }
        if (type === "error") {
          outcome = "error";
          errorCode = looksLikeQuotaExhaustion(JSON.stringify(data)) ? "QUOTA_EXHAUSTED" : "TURN_ERROR";
        }
        if (TERMINAL.has(type)) {
          try {
            reader.cancel();
          } catch {
            // the stream is over anyway
          }
          break;
        }
      }
      if (outcome === "ok" || (errorCode && errorCode !== "STREAM_CLOSED")) break;
    }
    for (const cue of parser.push("")) cues.push(cue);
    for (const cue of parser.flush()) {
      cues.push(cue);
      if (onCue) onCue(cue);
    }
  } catch (error) {
    if (error instanceof HostError) {
      errorCode = error.code;
      if (errorCode === "AUTH_401") outcome = "error";
    } else if (error && error.name === "AbortError") {
      errorCode = aborted || "STALL_TIMEOUT";
      outcome = "timeout";
    } else {
      errorCode = "HOST_UNREACHABLE";
    }
  } finally {
    clearTimeout(stallTimer);
    clearTimeout(hardTimer);
  }
  const result = parser.finish();
  for (const cue of result.missing) cues.push(cue);
  // A merged entry covers several input cues: count what is covered, not the number of lines.
  const parsed = cues.reduce((total, cue) => total + (cue.parseStatus === "missing" ? 0 : cue.coveredCueIds.length), 0);
  const missing = cueIds.length - parsed;
  if (outcome === "ok" && missing) outcome = "partial";
  if (outcome === "ok") errorCode = null;
  record.parsedCueCount = parsed;
  record.missingCueCount = missing;
  record.totalTurnMs = Math.round(performance.now() - started);
  record.throughputRatioR = coveredSpeechSec > 0 ? Math.round((record.totalTurnMs / 1000 / coveredSpeechSec) * 1000) / 1000 : 0;
  const totalInput = record.inputTokens + record.cacheReadTokens;
  record.cacheHitRate = totalInput ? Math.round((record.cacheReadTokens / totalInput) * 1000) / 1000 : 0;
  record.outcome = outcome;
  record.errorCode = errorCode;
  record.timestampMs = Date.now();
  return { record, cues, deltas: deltas.join(""), outcome, errorCode };
}

function classify(data) {
  if (!data || typeof data !== "object") return "other";
  if ("reasoning" in data || "thinking" in data) return "reasoning";
  if ("result" in data) return "tool_result";
  if ("id" in data && "name" in data && ("arguments" in data || "input" in data)) return "tool_call";
  if ("usage" in data) return "usage";
  if ("reason" in data) return "turn_end";
  if ("error" in data || "message" in data) return "error";
  if ("delta" in data) return "delta";
  if ("sessionId" in data) return "connected";
  return "other";
}

/**
 * One long-running reflection turn (contract §2.2b): streams the final text back and counts tool
 * calls. Reflection is non-real-time background work, so it gets generous headroom: the stall
 * timer (180 s) is re-armed only by real progress frames (reasoning / tool_call / tool_result /
 * delta), never by `: ping` heartbeats, and the whole turn is capped at 1200 s (20 min). A light
 * MV3 Service Worker keepalive heartbeat runs while streaming so Chrome does not unload the worker
 * mid-reflection if the user closes TBN+ tabs.
 * Returns { ok, text, outcome, errorCode, toolCallCount, totalTurnMs }.
 */
export async function streamReflectTurn(config, sessionId, prompt, {
  stallTimeoutMs = 180000, hardTimeoutMs = 1200000, signal = null, onEvent = null,
} = {}) {
  const started = performance.now();
  const parts = [];
  let outcome = "error";
  let errorCode = "STREAM_CLOSED";
  let toolCallCount = 0;

  const controller = new AbortController();
  if (signal) signal.addEventListener("abort", () => controller.abort(), { once: true });
  let stallTimer = null;
  let hardTimer = null;
  let keepaliveTimer = null;
  let aborted = null;
  const armStall = () => {
    clearTimeout(stallTimer);
    stallTimer = setTimeout(() => {
      aborted = "STALL_TIMEOUT";
      controller.abort();
    }, stallTimeoutMs);
  };
  hardTimer = setTimeout(() => {
    aborted = "HARD_TIMEOUT";
    controller.abort();
  }, hardTimeoutMs);
  if (typeof chrome !== "undefined" && chrome.runtime && typeof chrome.runtime.getPlatformInfo === "function") {
    keepaliveTimer = setInterval(() => {
      try {
        chrome.runtime.getPlatformInfo(() => {});
      } catch {
        // ignore if runtime context is tearing down
      }
    }, 20000);
    if (keepaliveTimer && typeof keepaliveTimer.unref === "function") keepaliveTimer.unref();
  }

  const consume = (event) => {
    const elapsed = Math.round(performance.now() - started);
    event.tMs = elapsed;
    if (onEvent) onEvent(event);
    const kind = event.type;
    if (kind === "delta") {
      const chunk = event.data && typeof event.data.delta === "string" ? event.data.delta : "";
      if (chunk) parts.push(chunk);
    } else if (kind === "tool_call") {
      toolCallCount++;
    }
    if (kind === "reasoning" || kind === "tool_call" || kind === "tool_result" || kind === "delta") {
      armStall();
    }
  };

  armStall();
  try {
    const response = await fetch(config.dshBaseUrl.replace(/\/+$/, "") + "/sessions/" + encodeURIComponent(sessionId) + "/prompt-stream", {
      method: "POST",
      headers: {
        Authorization: "Bearer " + config.dshApiKey,
        "Content-Type": "application/json; charset=utf-8",
        Accept: "text/event-stream",
      },
      body: JSON.stringify({ prompt, mode: "normal" }),
      signal: controller.signal,
      cache: "no-store",
      credentials: "omit",
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      if (response.status === 401) throw new HostError("AUTH_401", text.slice(0, 200), 401);
      const code = looksLikeQuotaExhaustion(text) ? "QUOTA_EXHAUSTED" : "HTTP_" + response.status;
      throw new HostError(code, text.slice(0, 200), response.status);
    }
    const reader = response.body.getReader();
    const decoder = new TextDecoder("utf-8");
    let buffer = "";
    let name = null;
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let newline = buffer.indexOf("\n");
      while (newline >= 0) {
        const line = buffer.slice(0, newline).replace(/\r$/, "");
        buffer = buffer.slice(newline + 1);
        newline = buffer.indexOf("\n");
        if (line === "") {
          name = null;
          continue;
        }
        if (line.startsWith("event:")) {
          name = line.slice(6).trim();
          continue;
        }
        if (line.startsWith(":")) continue; // ": ping" does not reset the stall timer
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (payload === "" || payload === "[DONE]") continue;
        let data = null;
        try {
          data = JSON.parse(payload);
        } catch {
          continue;
        }
        const type = data === "done" ? "done" : (name || classify(data));
        name = null;
        consume({ type, data });
        if (type === "turn_end") {
          outcome = "ok";
          errorCode = null;
        }
        if (type === "error") {
          outcome = "error";
          errorCode = looksLikeQuotaExhaustion(JSON.stringify(data)) ? "QUOTA_EXHAUSTED" : "TURN_ERROR";
        }
        if (TERMINAL.has(type)) {
          try {
            reader.cancel();
          } catch {
            // the stream is over anyway
          }
          break;
        }
      }
      if (outcome === "ok" || (errorCode && errorCode !== "STREAM_CLOSED")) break;
    }
  } catch (error) {
    if (error instanceof HostError) {
      errorCode = error.code;
    } else if (error && error.name === "AbortError") {
      errorCode = aborted || "STALL_TIMEOUT";
      outcome = "timeout";
    } else {
      errorCode = "HOST_UNREACHABLE";
    }
  } finally {
    clearTimeout(stallTimer);
    clearTimeout(hardTimer);
    if (keepaliveTimer !== null) clearInterval(keepaliveTimer);
  }
  return {
    ok: outcome === "ok",
    text: parts.join(""),
    outcome,
    errorCode,
    toolCallCount,
    totalTurnMs: Math.round(performance.now() - started),
  };
}

/**
 * One dynamic card-title translation turn ([TBN-Title], title-translation.md §1): reuses the same
 * verified SSE streaming + 20 s MV3 `getPlatformInfo` keepalive as the reflection turn, with
 * reflection-aligned background timeouts (data-model.md TitleTranslationSession.stallTimeoutMs
 * 180000 / hardTimeoutMs 1200000; stall resets strictly on reasoning/tool_call/tool_result/delta).
 * Returns { ok, text, outcome, errorCode, toolCallCount, totalTurnMs }.
 */
export async function streamTitleTurn(config, sessionId, prompt, {
  stallTimeoutMs = 180000, hardTimeoutMs = 1200000, signal = null, onEvent = null,
} = {}) {
  return streamReflectTurn(config, sessionId, prompt, { stallTimeoutMs, hardTimeoutMs, signal, onEvent });
}
