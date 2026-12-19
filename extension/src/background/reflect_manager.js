// Autonomous periodic self-iteration coordinator (contract §2.2b, data-model.md §13).
//
// It keeps ONE persistent [TBN-Reflect] session, completely separate from the single [TBN-Sub]
// translation session (Plan A). Periodically (or on demand) it reviews the incremental [TBN-Sub]
// conversation history, asks the reflection session to evolve the workspace rules/glossary/hosts/
// channel cards, and when a file was updated it asks the caller to hot-sync the [TBN-Sub] prompt.
// The reflection session needs non-interactive write access (`danger-full-access`) because
// `workspace-write` on this host maps to interactive approval (R18).
import { MODEL_ID, REFLECT_DEFAULT_TITLE } from "../shared/constants.js";
import { isReflectSessionTitle } from "../shared/validators.js";
import {
  PROMPT_RULES_MAX_CHARS, renderReflectPrompt, sanitizeRulesBlock, shortHash,
} from "../shared/harness_render.js";
import { dsh, providerFor, streamReflectTurn } from "./dsh_client.js";

export const REFLECT_PERMISSION_PRESET = "danger-full-access";
export const REFLECT_REASONING_EFFORT = "max";
export const MIN_REFLECT_TURNS = 5;
export const MAX_HISTORY_PAGES = 3;
export const HISTORY_PAGE_SIZE = 100;
export const MAX_DIGEST_CHARS = 30000;
export const REFLECT_STATE_KEY = "tbnSubReflectState";
export const DAY_MS = 24 * 60 * 60 * 1000;

const OUTCOME_VALUES = new Set(["idle", "running", "updated", "no-change", "skipped-empty", "error"]);

/** ReflectionState (data-model.md §13) with safe defaults. */
export function defaultReflectState() {
  return {
    lastReflectAtMs: 0,
    lastReflectedSeq: 0,
    lastReflectedSessionId: "",
    lastOutcome: "idle",
    lastSummaryZh: "",
    lastUpdatedFiles: [],
    promptRulesLength: 0,
    promptRulesHash: "",
  };
}

export function normalizeReflectState(raw) {
  const base = defaultReflectState();
  if (!raw || typeof raw !== "object") return base;
  const nonNegativeInt = (value) => {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
  };
  const state = {
    lastReflectAtMs: nonNegativeInt(raw.lastReflectAtMs),
    lastReflectedSeq: nonNegativeInt(raw.lastReflectedSeq),
    lastReflectedSessionId: typeof raw.lastReflectedSessionId === "string" ? raw.lastReflectedSessionId.slice(0, 128) : "",
    lastOutcome: OUTCOME_VALUES.has(raw.lastOutcome) ? raw.lastOutcome : "idle",
    lastSummaryZh: typeof raw.lastSummaryZh === "string" ? raw.lastSummaryZh.slice(0, 500) : "",
    lastUpdatedFiles: Array.isArray(raw.lastUpdatedFiles)
      ? raw.lastUpdatedFiles.filter((item) => typeof item === "string" && item.trim()).map((item) => item.trim()).slice(0, 50)
      : [],
    promptRulesLength: Math.min(PROMPT_RULES_MAX_CHARS, nonNegativeInt(raw.promptRulesLength)),
    promptRulesHash: typeof raw.promptRulesHash === "string" ? raw.promptRulesHash.slice(0, 32) : "",
  };
  if (typeof raw.reflectPromptHash === "string" && raw.reflectPromptHash) {
    state.reflectPromptHash = raw.reflectPromptHash.slice(0, 32);
  }
  return state;
}

/** Independent chrome.storage.local area for ReflectionState (never bundled, never exported). */
export function createReflectStateStore(area) {
  return {
    async load() {
      const stored = await area.get(REFLECT_STATE_KEY);
      return normalizeReflectState(stored && stored[REFLECT_STATE_KEY]);
    },
    async save(state) {
      await area.set({ [REFLECT_STATE_KEY]: normalizeReflectState(state) });
    },
  };
}

/** In-memory store for tests (same interface as createReflectStateStore). */
export function createMemoryReflectStateStore(initial = null) {
  let current = normalizeReflectState(initial);
  return {
    async load() { return normalizeReflectState(current); },
    async save(state) { current = normalizeReflectState(state); return current; },
    peek() { return current; },
  };
}

/** Days-since-last-run clock: true when automatic reflection is due. */
export function isReflectionDue(config, state, nowMs = Date.now()) {
  if (!config || config.selfIterationEnabled === false) return false;
  const rawDays = Number(config.reflectIntervalDays);
  const intervalDays = Number.isInteger(rawDays) && rawDays >= 1 && rawDays <= 30 ? rawDays : 7;
  const last = state && Number.isFinite(Number(state.lastReflectAtMs)) ? Number(state.lastReflectAtMs) : 0;
  if (last <= 0) return true; // no baseline yet; markBaseline() runs first on attach
  return nowMs - last >= intervalDays * DAY_MS;
}

/** Plain text of a history message content (string, array of parts, or { text }). */
function stripSystemReminders(text) {
  return String(text ?? "").replace(/<system-reminder>[\s\S]*?<\/system-reminder>\s*/gi, "").trim();
}

/** DSH 0.2/0.3 injects synthetic user messages (clock samples, policy changes) between turns. */
function isSyntheticHostUserMessage(text) {
  return /^(?:Time sampled while preparing turn\b|The user changed the approval policy\b)/i.test(text);
}

function messageText(content) {
  if (typeof content === "string") return stripSystemReminders(content);
  if (Array.isArray(content)) {
    return stripSystemReminders(content.map((part) => {
      if (typeof part === "string") return part;
      return part && typeof part.text === "string" ? part.text : "";
    }).filter(Boolean).join("\n"));
  }
  if (content && typeof content.text === "string") return stripSystemReminders(content.text);
  return "";
}

/**
 * Messages with seq > afterSeq → paired turns [{ startSeq, endSeq, user, assistant }] and the
 * highest seq seen. Non user/assistant messages and DSH synthetic reminders still advance maxSeq
 * so they are not re-read, and never split a real user [BATCH] from its assistant reply.
 */
export function extractNewTurns(messages, afterSeq = 0) {
  const list = Array.isArray(messages) ? [...messages] : [];
  list.sort((a, b) => Number((a && a.seq) || 0) - Number((b && b.seq) || 0));
  const turns = [];
  let maxSeq = Number(afterSeq) || 0;
  let current = null;
  const flush = () => {
    if (current && (current.user || current.assistant)) turns.push(current);
    current = null;
  };
  for (const message of list) {
    if (!message || typeof message !== "object") continue;
    const seq = Number(message.seq);
    if (!Number.isFinite(seq) || seq <= afterSeq) continue;
    if (seq > maxSeq) maxSeq = seq;
    const role = message.role;
    if (role !== "user" && role !== "assistant") continue;
    const text = messageText(message.content);
    if (!text) continue;
    if (role === "user") {
      if (isSyntheticHostUserMessage(text)) continue;
      flush();
      current = { startSeq: seq, endSeq: seq, user: text, assistant: "" };
    } else if (!current) {
      current = { startSeq: seq, endSeq: seq, user: "", assistant: text };
    } else {
      current.assistant = current.assistant ? `${current.assistant}\n${text}` : text;
      current.endSeq = seq;
    }
  }
  flush();
  return { turns, maxSeq };
}

/** Turn → text block for the reflection prompt. */
function formatTurn(turn) {
  const start = Number(turn.startSeq);
  const end = Number(turn.endSeq);
  const span = start === end ? `${start}` : `${start}-${end}`;
  const parts = [];
  if (turn.user) parts.push(`用户: ${turn.user}`);
  if (turn.assistant) parts.push(`助手: ${turn.assistant}`);
  return `[seq ${span}]\n${parts.join("\n")}`;
}

/** Digest of the newest turns, capped at maxChars (oldest turns dropped first). */
export function formatReflectionDigest(turns, { maxChars = MAX_DIGEST_CHARS } = {}) {
  const list = Array.isArray(turns) ? turns : [];
  if (!list.length) return "";
  const limit = Math.max(0, Math.trunc(Number(maxChars) || 0));
  if (!limit) return "";
  const blocks = list.map(formatTurn);
  const chosen = [];
  let total = 0;
  for (let index = blocks.length - 1; index >= 0; index--) {
    const separator = chosen.length ? 2 : 0;
    const size = blocks[index].length + separator;
    if (total + size > limit) break;
    chosen.unshift(blocks[index]);
    total += size;
  }
  if (chosen.length) return chosen.join("\n\n");
  const newest = blocks[blocks.length - 1];
  return newest.length > limit ? newest.slice(newest.length - limit) : newest;
}

/**
 * The final JSON verdict of a reflection reply: the last line (or a fenced JSON block) with
 * { status: "updated" | "no_change", files: [...], summaryZh: "..." }. Returns null when absent.
 */
export function parseReflectVerdict(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return null;
  const lines = raw.split(/\r?\n/);
  const tryJson = (candidate) => {
    let cleaned = String(candidate ?? "").trim();
    cleaned = cleaned.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/i, "").trim();
    if (!cleaned.startsWith("{") || !cleaned.endsWith("}")) return null;
    let parsed;
    try {
      parsed = JSON.parse(cleaned);
    } catch {
      return null;
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    if (parsed.status !== "updated" && parsed.status !== "no_change") return null;
    const files = Array.isArray(parsed.files)
      ? parsed.files.filter((item) => typeof item === "string").map((item) => item.trim()).filter(Boolean)
      : [];
    const summaryZh = typeof parsed.summaryZh === "string" ? parsed.summaryZh.trim() : "";
    return { status: parsed.status, files, summaryZh };
  };
  for (let index = lines.length - 1; index >= 0; index--) {
    const line = lines[index].trim();
    if (!line) continue;
    if (line.startsWith("```")) {
      // Either a one-line fence or the closing fence of a multi-line JSON block.
      const single = tryJson(line);
      if (single) return single;
      const block = [];
      for (let above = index - 1; above >= 0; above--) {
        if (lines[above].trim().startsWith("```")) {
          const hit = tryJson(lines.slice(above + 1, index).join("\n"));
          if (hit) return hit;
          break;
        }
        block.unshift(lines[above]);
      }
      continue;
    }
    if (line.endsWith("```")) {
      const hit = tryJson(line);
      if (hit) return hit;
      continue;
    }
    const hit = tryJson(line);
    if (hit) return hit;
  }
  return null;
}

export class ReflectManager {
  constructor({
    store,
    client = dsh,
    providerFor: resolveProvider = providerFor,
    streamTurn = streamReflectTurn,
    stateStore = null,
    now = Date.now,
  } = {}) {
    this.store = store;
    this.client = client;
    this.resolveProvider = resolveProvider;
    this.streamTurn = streamTurn;
    this.stateStore = stateStore || (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local
      ? createReflectStateStore(chrome.storage.local)
      : createMemoryReflectStateStore());
    this.now = now;
    this.running = false;
  }

  async loadState() {
    return normalizeReflectState(await this.stateStore.load());
  }

  async saveState(state) {
    const normalized = normalizeReflectState(state);
    await this.stateStore.save(normalized);
    return normalized;
  }

  /** Start the due clock on first attach so a fresh install does not reflect on day 0. */
  async markBaseline(nowMs = this.now()) {
    const state = await this.loadState();
    if (!state.lastReflectAtMs) {
      state.lastReflectAtMs = nowMs;
      await this.saveState(state);
    }
    return state;
  }

  /** For GET_REFLECTION_STATUS: { ok, state, due, running, nextDueAtMs }. */
  async status(config) {
    const state = await this.loadState();
    const nowMs = this.now();
    const rawDays = Number(config && config.reflectIntervalDays);
    const days = Number.isInteger(rawDays) && rawDays >= 1 && rawDays <= 30 ? rawDays : 7;
    const due = isReflectionDue(config, state, nowMs);
    const nextDueAtMs = state.lastReflectAtMs ? state.lastReflectAtMs + days * DAY_MS : 0;
    return { ok: true, state, due, running: this.running, nextDueAtMs };
  }

  async safeGetSession(config, sessionId) {
    try {
      return await this.client.getSession(config, sessionId);
    } catch (error) {
      if (error && (error.code === "HTTP_404" || error.status === 404)) return null;
      return null;
    }
  }

  /** Absolute path of the configured translation workspace. */
  async workspacePathFor(config) {
    const workspaces = await this.client.workspaces(config);
    const list = Array.isArray(workspaces) ? workspaces : [];
    const chosen = list.find((item) => item.id === config.workspaceId);
    if (!chosen || !chosen.path) {
      const error = new Error("翻译工作区不可用");
      error.code = "WORKSPACE_ERROR";
      throw error;
    }
    return chosen.path;
  }

  /**
   * The single persistent [TBN-Reflect] session: reuse the saved one (or discover an active one in
   * the same workspace — never a [TBN-Sub] session) or create it, then make sure it runs the verbatim
   * REFLECT_HEAD_PROMPT, reasoningEffort "max", and non-interactive danger-full-access.
   */
  async ensureReflectSession(config) {
    const workspacePath = await this.workspacePathFor(config);
    const prompt = renderReflectPrompt(workspacePath);
    const promptHash = shortHash(prompt);
    const state = await this.loadState();
    const usable = (detail) => Boolean(detail)
      && isReflectSessionTitle(detail.title || "")
      && !(detail.systemPrompt && detail.systemPrompt.hasSystemPrompt === false);

    let session = null;
    let sessionId = config.reflectSessionId || "";
    if (sessionId) {
      const detail = await this.safeGetSession(config, sessionId);
      if (usable(detail)) session = detail;
      else sessionId = "";
    }
    if (!session) {
      let list = [];
      try {
        list = await this.client.listSessions(config, config.workspaceId);
      } catch {
        list = [];
      }
      const sorted = [...(Array.isArray(list) ? list : [])]
        .sort((a, b) => Number((b && b.updatedAt) || 0) - Number((a && a.updatedAt) || 0));
      for (const item of sorted.slice(0, 20)) {
        const id = item && (item.id || item.sessionId);
        if (!id) continue;
        const detail = await this.safeGetSession(config, id);
        if (usable(detail)) {
          session = detail;
          sessionId = id;
          break;
        }
      }
    }

    if (session) {
      const storedEffort = session.model && session.model.reasoningEffort ? session.model.reasoningEffort : "";
      // Sync by fingerprint: when the local state has never recorded this prompt hash the session is
      // re-prompted once, guaranteeing it carries the exact REFLECT_HEAD_PROMPT.
      const promptMatches = state.reflectPromptHash === promptHash;
      if (!promptMatches) {
        const applied = await this.client.setSystemPrompt(config, sessionId, prompt);
        if (applied && applied.applied === false) throw new Error("SYSTEM_PROMPT_NOT_APPLIED");
      }
      if (storedEffort !== REFLECT_REASONING_EFFORT) {
        const updateWithModel = async () => {
          const provider = await Promise.resolve(this.resolveProvider(config)).catch(() => "");
          return this.client.updateSession(config, sessionId, {
            ...(provider ? { provider, model: MODEL_ID } : {}),
            reasoningEffort: REFLECT_REASONING_EFFORT,
          });
        };
        if (session.model === null) {
          await updateWithModel();
        } else {
          try {
            await this.client.updateSession(config, sessionId, { reasoningEffort: REFLECT_REASONING_EFFORT });
          } catch (error) {
            if (error && (error.code === "HTTP_400" || error.status === 400)) {
              await updateWithModel();
            } else {
              throw error;
            }
          }
        }
      }
      await this.client.setPermission(config, sessionId, REFLECT_PERMISSION_PRESET);
      if (config.reflectSessionId !== sessionId) await this.store.save({ reflectSessionId: sessionId });
      state.reflectPromptHash = promptHash;
      await this.saveState(state);
      return { sessionId, workspacePath, promptHash, state };
    }

    const provider = await Promise.resolve(this.resolveProvider(config)).catch(() => "");
    const created = await this.client.createSession(config, {
      workspaceId: config.workspaceId,
      title: REFLECT_DEFAULT_TITLE,
      model: MODEL_ID,
      ...(provider ? { provider } : {}),
      reasoningEffort: REFLECT_REASONING_EFFORT,
    });
    const newId = created.sessionId || created.id;
    await this.client.updateSession(config, newId, { reasoningEffort: REFLECT_REASONING_EFFORT });
    const applied = await this.client.setSystemPrompt(config, newId, prompt);
    if (applied && applied.applied === false) throw new Error("SYSTEM_PROMPT_NOT_APPLIED");
    await this.client.setPermission(config, newId, REFLECT_PERMISSION_PRESET);
    await this.store.save({ reflectSessionId: newId });
    state.reflectPromptHash = promptHash;
    await this.saveState(state);
    return { sessionId: newId, workspacePath, promptHash, state };
  }

  /**
   * One reflection run. `force` bypasses the due clock and the <5-turn threshold (but still needs
   * >= 1 turn). Returns { ok, state, skipped?, running?, errorZh? }.
   */
  async run({ config, force = false, onRulesUpdated = null }) {
    if (this.running) {
      return { ok: false, running: true, state: await this.loadState() };
    }
    this.running = true;
    let state = defaultReflectState();
    try {
      state = await this.loadState();
      const translateSessionId = (config && config.activeSessionId) || "";
      if (!translateSessionId) {
        state.lastOutcome = "error";
        state.lastSummaryZh = "还没有翻译会话，无法反思";
        state = await this.saveState(state);
        return { ok: false, state, errorZh: state.lastSummaryZh };
      }
      if (state.lastReflectedSessionId !== translateSessionId) {
        state.lastReflectedSessionId = translateSessionId;
        state.lastReflectedSeq = 0;
      }

      // Pull incremental history: newest page first, paging backwards up to MAX_HISTORY_PAGES.
      const collected = [];
      let beforeSeq = null;
      for (let page = 0; page < MAX_HISTORY_PAGES; page++) {
        const result = await this.client.sessionHistory(config, translateSessionId, {
          maxMessages: HISTORY_PAGE_SIZE, beforeSeq,
        });
        const messages = result && Array.isArray(result.messages) ? result.messages : [];
        if (!messages.length) break;
        collected.unshift(...messages);
        const seqs = messages.map((message) => Number(message && message.seq)).filter((value) => Number.isFinite(value));
        const oldest = seqs.length ? Math.min(...seqs) : 0;
        if (!oldest || oldest <= state.lastReflectedSeq + 1) break;
        if (!(result && result.hasMore)) break;
        beforeSeq = oldest;
      }
      const { turns, maxSeq } = extractNewTurns(collected, state.lastReflectedSeq);

      if ((!force && turns.length < MIN_REFLECT_TURNS) || (force && turns.length === 0)) {
        state.lastOutcome = "skipped-empty";
        state.lastSummaryZh = turns.length === 0
          ? "自上次反思以来没有新的翻译记录，本次跳过"
          : `新增对话不足 ${MIN_REFLECT_TURNS} 轮（仅 ${turns.length} 轮），本次跳过`;
        state = await this.saveState(state);
        return { ok: true, skipped: true, state };
      }

      state.lastOutcome = "running";
      await this.saveState(state);

      const ensured = await this.ensureReflectSession(config);
      if (ensured && ensured.state && ensured.state.reflectPromptHash) {
        state.reflectPromptHash = ensured.state.reflectPromptHash;
      }
      state.lastOutcome = "running";

      const digest = formatReflectionDigest(turns, { maxChars: MAX_DIGEST_CHARS });
      const prompt = [
        `[REFLECT TASK | 增量对话 ${turns.length} 轮 | seq ${state.lastReflectedSeq}..${maxSeq}]`,
        `翻译会话 ${translateSessionId} 的增量记录（按会话规则审查）：`,
        "",
        digest,
        "",
        "仅在发现重复出现的系统性质量问题时才修改工作区文件（修改前备份到 .reflect_history）；否则保持不动。回复最后一行必须输出约定格式的 JSON 裁决。",
      ].join("\n");

      let result;
      try {
        result = await this.streamTurn(config, ensured.sessionId, prompt, {
          stallTimeoutMs: 60000, hardTimeoutMs: 240000,
        });
      } catch (error) {
        result = { ok: false, outcome: "error", errorCode: (error && error.code) || "REFLECT_ERROR", text: "" };
      }

      if (!result || !result.ok) {
        const errorCode = (result && result.errorCode) || "REFLECT_ERROR";
        try {
          await this.client.cancelSession(config, ensured.sessionId);
        } catch {
          // best effort: cancel a stalled reflection turn
        }
        state.lastOutcome = "error";
        state.lastSummaryZh = `反思执行失败（${errorCode}），未推进进度，下次会重试`;
        state = await this.saveState(state);
        return { ok: false, state, errorZh: state.lastSummaryZh };
      }

      const verdict = parseReflectVerdict(result.text);
      if (!verdict) {
        state.lastOutcome = "error";
        state.lastSummaryZh = "反思回复缺少可解析的 JSON 裁决，未推进审阅进度";
        state = await this.saveState(state);
        return { ok: false, state, errorZh: state.lastSummaryZh };
      }

      const nowMs = this.now();
      state.lastReflectedSeq = maxSeq;
      state.lastReflectedSessionId = translateSessionId;
      state.lastReflectAtMs = nowMs;
      if (verdict.status === "updated") {
        state.lastOutcome = "updated";
        state.lastUpdatedFiles = verdict.files;
        state.lastSummaryZh = verdict.summaryZh || "已更新工作区规则";
        try {
          const rulesRaw = await this.client.readTextFile(
            config,
            ensured.workspacePath.replace(/[\\/]+$/, "") + "\\prompt_rules.md",
          );
          const cleaned = sanitizeRulesBlock(rulesRaw || "", PROMPT_RULES_MAX_CHARS);
          state.promptRulesLength = cleaned.text.length;
          state.promptRulesHash = shortHash(cleaned.text);
        } catch {
          // keep the previous prompt_rules metadata
        }
        state = await this.saveState(state);
        if (typeof onRulesUpdated === "function") {
          try {
            await onRulesUpdated();
          } catch {
            // a hot-sync failure is reported by the caller; the verdict still counts
          }
        }
        return { ok: true, state };
      }

      state.lastOutcome = "no-change";
      state.lastUpdatedFiles = [];
      state.lastSummaryZh = verdict.summaryZh || "近期翻译质量稳定，未发现需调整的系统性问题";
      state = await this.saveState(state);
      return { ok: true, state };
    } catch (error) {
      state.lastOutcome = "error";
      state.lastSummaryZh = "反思流程异常：" + String(error && error.message ? error.message : error).slice(0, 180);
      state = await this.saveState(state).catch(() => normalizeReflectState(state));
      return { ok: false, state, errorZh: state.lastSummaryZh };
    } finally {
      this.running = false;
    }
  }

  /** Run when the interval elapsed (automatic trigger on attach / activity). */
  async maybeRunDue({ config, onRulesUpdated = null } = {}) {
    const state = await this.loadState();
    if (!isReflectionDue(config, state, this.now())) {
      return { ok: true, skipped: true, due: false, state };
    }
    return this.run({ config, force: false, onRulesUpdated });
  }
}
