// Dedicated dynamic card-title translation coordinator ([TBN-Title], contract §1–§4).
//
// Keeps ONE persistent [TBN-Title] session strictly isolated from [TBN-Sub] (live/VOD subtitles)
// and [TBN-Reflect] (periodic reflection): it owns its own single-flight queue, so translating Home
// Top-3 cards never blocks, resets or queues behind live subtitle turns. New cards are batched
// (<= 40 per turn) into the session, validated to 1..4 Han characters, and persisted into both
// chrome.storage.local (instant offline render) and <workspacePath>\title_translations.json
// (read-only style reference for the [TBN-Title] Agent).
import { MODEL_ID, TITLE_DEFAULT_TITLE } from "../shared/constants.js";
import { isConfigured, isTitleSessionTitle } from "../shared/validators.js";
import { renderTitleHeadPrompt, shortHash } from "../shared/harness_render.js";
import { pinnedTitleEntries } from "../shared/channel_labels.js";
import {
  MAX_TITLE_BATCH_SIZE, buildTitleBatchPrompt, isValidCardKey, mergeTitleEntries,
  normalizeTitleStoreFile, parseTitleBatchResponse, serializeTitleStoreFile,
} from "../shared/title_protocol.js";
import { dsh, providerFor, streamTitleTurn } from "./dsh_client.js";

export const TITLE_CACHE_KEY = "tbnSubTitleCache";
export const TITLE_FILE_NAME = "title_translations.json";
export const TITLE_REASONING_EFFORT = "max";
export const TITLE_PERMISSION_PRESET = "read-only";
export const TITLE_STALL_TIMEOUT_MS = 180000;
export const TITLE_HARD_TIMEOUT_MS = 1200000;
export const TITLE_FAILURE_COOLDOWN_MS = 600000;
/** A card is skipped after this many failed/omitted attempts (data-model.md §5 CooldownEntry). */
export const TITLE_MAX_FAILURES = 2;
/** Small non-portable runtime state (prompt hash of the [TBN-Title] session). */
export const TITLE_STATE_KEY = "tbnSubTitleState";

const CARD_KINDS = Object.freeze(["live", "media", "series", "link", "unknown"]);
const TITLE_EN_MAX = 160;
const SHELF_MAX = 80;

const isoNow = (ms) => {
  const value = Number.isFinite(Number(ms)) ? Number(ms) : Date.now();
  return new Date(value).toISOString();
};

const errorText = (error) => String(error && error.message ? error.message : error).slice(0, 200);

/** Absolute path of the workspace title reference file. */
export function titleFilePath(workspacePath) {
  return String(workspacePath || "").replace(/[\\/]+$/, "") + "\\" + TITLE_FILE_NAME;
}

function chunkItems(items, size) {
  const chunks = [];
  for (let index = 0; index < items.length; index += size) chunks.push(items.slice(index, index + size));
  return chunks;
}

function sameEntries(left = {}, right = {}) {
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    const a = left[key];
    const b = right[key];
    if (!b) return false;
    if (a.zh !== b.zh || (a.source || "ai") !== (b.source || "ai")
      || (a.titleEn || "") !== (b.titleEn || "") || (a.shelfTitle || "") !== (b.shelfTitle || "")) return false;
  }
  return true;
}

/** In-memory chrome.storage.local stand-in (Node unit tests without a chrome object). */
function createMemoryArea() {
  const data = {};
  return {
    async get(keys) {
      const list = typeof keys === "string" ? [keys] : Array.isArray(keys) ? keys : Object.keys(keys || {});
      const out = {};
      for (const key of list) if (key in data) out[key] = structuredClone(data[key]);
      return out;
    },
    async set(values) {
      for (const [key, value] of Object.entries(values || {})) data[key] = structuredClone(value);
    },
  };
}

function normalizeRequestItem(raw) {
  if (!raw || typeof raw !== "object") return null;
  const cardKey = typeof raw.cardKey === "string" ? raw.cardKey.trim() : "";
  if (!isValidCardKey(cardKey)) return null;
  const titleEn = typeof raw.titleEn === "string" ? raw.titleEn.replace(/\s+/g, " ").trim().slice(0, TITLE_EN_MAX) : "";
  if (!titleEn) return null; // never send an empty request for a card with no English clue
  const shelfTitle = typeof raw.shelfTitle === "string"
    ? raw.shelfTitle.replace(/\s+/g, " ").trim().slice(0, SHELF_MAX) : "";
  const cardKind = CARD_KINDS.includes(raw.cardKind) ? raw.cardKind : "unknown";
  return {
    cardKey,
    mediaId: typeof raw.mediaId === "string" ? raw.mediaId.slice(0, 32) : "",
    slug: typeof raw.slug === "string" ? raw.slug.slice(0, 80) : "",
    titleEn,
    shelfTitle,
    cardKind,
    rowIndex: Number.isInteger(raw.rowIndex) && raw.rowIndex >= 0 ? raw.rowIndex : 0,
  };
}

/** The ProgramCardItem fields kept on a TitleTranslationBatch record. */
const batchItemOf = (item) => ({
  cardKey: item.cardKey, mediaId: item.mediaId || "", slug: item.slug || "",
  titleEn: item.titleEn, shelfTitle: item.shelfTitle || "", cardKind: item.cardKind || "unknown",
  rowIndex: item.rowIndex || 0,
});

export class TitleManager {
  constructor({
    store = null,
    client = dsh,
    providerFor: resolveProvider = providerFor,
    streamTurn = streamTitleTurn,
    cacheArea = null,
    now = Date.now,
  } = {}) {
    this.store = store;
    this.client = client;
    this.resolveProvider = resolveProvider;
    this.streamTurn = streamTurn;
    this.cacheArea = cacheArea || (typeof chrome !== "undefined" && chrome.storage && chrome.storage.local
      ? chrome.storage.local : createMemoryArea());
    this.now = now;
    this.inFlight = new Set(); // cardKeys accepted and not yet settled
    this.cooldowns = new Map(); // cardKey -> { failures, retryAfterMs } (in-memory only)
    this.jobs = []; // serialized single-flight title jobs
    this.active = false;
    this.batchSeq = 0;
    this.batches = []; // recent TitleTranslationBatch records (bounded)
    this.hydratedKey = "";
    this.hydratedWorkspacePath = "";
    this.hydratePromise = null;
    this.hydratePromiseKey = "";
    this.promptHash = "";
    this.promptHashLoaded = false;
    this.pinnedKeyCache = null;
  }

  // ---------- storage helpers ----------

  pinnedKeySet() {
    if (!this.pinnedKeyCache) {
      this.pinnedKeyCache = new Set(pinnedTitleEntries("").map((entry) => entry.cardKey));
    }
    return this.pinnedKeyCache;
  }

  async loadState() {
    try {
      const stored = await this.cacheArea.get(TITLE_STATE_KEY);
      const state = stored && stored[TITLE_STATE_KEY];
      return state && typeof state === "object" ? { ...state } : {};
    } catch {
      return {};
    }
  }

  async saveState(patch) {
    try {
      const current = await this.loadState();
      const next = { ...current, ...patch };
      await this.cacheArea.set({ [TITLE_STATE_KEY]: next });
      return next;
    } catch {
      return {};
    }
  }

  async readCache() {
    try {
      const stored = await this.cacheArea.get(TITLE_CACHE_KEY);
      return normalizeTitleStoreFile(stored && stored[TITLE_CACHE_KEY]);
    } catch {
      return normalizeTitleStoreFile(null);
    }
  }

  async writeCache(file) {
    await this.cacheArea.set({ [TITLE_CACHE_KEY]: file });
  }

  // ---------- workspace resolution & file sync ----------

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

  /** Safe overwrite protocol of dsh-web-service 0.10.4: remove old file then upload (contract §4). */
  async writeWorkspaceFile(config, workspacePath, absPath, file) {
    await this.client.removeFile(config, absPath);
    await this.client.uploadTextFile(config, workspacePath, TITLE_FILE_NAME, serializeTitleStoreFile(file));
  }

  /**
   * First-run reference seeding (FR-005, contract §4): when title_translations.json answers 404,
   * upload the initial TitleTranslationStoreFile seeded with the 19 pinned Live Channels (plus any
   * browser-cache entries) BEFORE the first [TBN-Title] turn, so the Agent always finds a populated
   * read-only style reference on turn 1.
   */
  async ensureSeededReferenceFile(config, workspacePath = null) {
    const wsPath = workspacePath || await this.workspacePathFor(config);
    const absPath = titleFilePath(wsPath);
    const text = await this.client.readTextFile(config, absPath);
    if (text !== null && text !== undefined) {
      return { seeded: false, workspacePath: wsPath, file: normalizeTitleStoreFile(text) };
    }
    const nowIso = isoNow(this.now());
    const cacheFile = await this.readCache();
    const file = mergeTitleEntries({
      pinned: pinnedTitleEntries(nowIso),
      cache: cacheFile,
      updatedAtIso: nowIso,
    });
    await this.writeWorkspaceFile(config, wsPath, absPath, file);
    return { seeded: true, workspacePath: wsPath, file };
  }

  /**
   * Best-effort workspace → browser-cache hydration (SYNC_TITLE_CACHE / before first turn).
   * Workspace entries take precedence over the browser cache for non-pinned keys so manual edits
   * show up; pinned 19 are always authoritative and written back if the file lacks them.
   */
  async hydrate(config, workspacePath = null, { force = false } = {}) {
    if (!isConfigured(config)) return { ok: false, unconfigured: true };
    const key = `${config.workspaceId}|${config.dshBaseUrl}`;
    if (!force && this.hydratedKey === key) return { ok: true, workspacePath: this.hydratedWorkspacePath };
    if (this.hydratePromise && this.hydratePromiseKey === key) return this.hydratePromise;
    const promise = this.hydrateInternal(config, workspacePath, key);
    this.hydratePromise = promise;
    this.hydratePromiseKey = key;
    try {
      return await promise;
    } finally {
      if (this.hydratePromise === promise) {
        this.hydratePromise = null;
        this.hydratePromiseKey = "";
      }
    }
  }

  async hydrateInternal(config, workspacePath, key) {
    const wsPath = workspacePath || await this.workspacePathFor(config);
    const absPath = titleFilePath(wsPath);
    const seeded = await this.ensureSeededReferenceFile(config, wsPath);
    const nowIso = isoNow(this.now());
    const pinned = pinnedTitleEntries(nowIso);
    if (seeded.seeded) {
      await this.writeCache(seeded.file);
    } else {
      const cacheFile = await this.readCache();
      const merged = mergeTitleEntries({
        pinned,
        workspace: seeded.file,
        cache: cacheFile,
        updatedAtIso: nowIso,
      });
      await this.writeCache(merged);
      if (seeded.file.pinnedCount < pinned.length || !sameEntries(seeded.file.entries, merged.entries)) {
        await this.writeWorkspaceFile(config, wsPath, absPath, merged);
      }
    }
    this.hydratedKey = key;
    this.hydratedWorkspacePath = wsPath;
    return { ok: true, workspacePath: wsPath, seeded: seeded.seeded };
  }

  /** Merge fresh workspace entries + cache + newly validated AI titles, cache first, then file. */
  async persistMerged(config, workspacePath, incomingEntries) {
    const absPath = titleFilePath(workspacePath);
    const nowIso = isoNow(this.now());
    let workspaceFile = null;
    try {
      const text = await this.client.readTextFile(config, absPath);
      if (text !== null && text !== undefined) workspaceFile = normalizeTitleStoreFile(text);
    } catch {
      workspaceFile = null;
    }
    const cacheFile = await this.readCache();
    const merged = mergeTitleEntries({
      pinned: pinnedTitleEntries(nowIso),
      workspace: workspaceFile || {},
      cache: cacheFile,
      incoming: incomingEntries,
      updatedAtIso: nowIso,
    });
    await this.writeCache(merged); // safety net: the browser cache is always updated first
    try {
      await this.writeWorkspaceFile(config, workspacePath, absPath, merged);
    } catch {
      // Workspace sync is retried on the next hydration/batch; the titles already rendered from cache.
    }
    return merged;
  }

  // ---------- dedicated [TBN-Title] session ----------

  async safeGetSession(config, sessionId) {
    try {
      return await this.client.getSession(config, sessionId);
    } catch (error) {
      if (error && (error.code === "HTTP_404" || error.status === 404)) return null;
      throw error;
    }
  }

  usableTitleSession(detail, config) {
    if (!detail || !isTitleSessionTitle(detail.title || "")) return false;
    if (detail.systemPrompt && detail.systemPrompt.hasSystemPrompt === false) return false;
    const workspaceId = detail.workspaceId || detail.workspace_id || "";
    if (workspaceId && config.workspaceId && workspaceId !== config.workspaceId) return false;
    return true;
  }

  /**
   * Ensure the single persistent [TBN-Title] session exists (3-step discovery/bootstrap), runs the
   * verbatim TITLE_HEAD_PROMPT, deepseek-flash + reasoningEffort "max" (same as [TBN-Reflect]) and
   * non-interactive read-only permission. Never touches [TBN-Sub], [TBN-Reflect] or user sessions.
   */
  async ensureTitleSession(config, workspacePath = null) {
    const wsPath = workspacePath || await this.workspacePathFor(config);
    const prompt = renderTitleHeadPrompt(wsPath);
    const promptHash = shortHash(prompt);
    const state = await this.loadState();

    let session = null;
    let sessionId = config.titleSessionId || "";
    if (sessionId) {
      const detail = await this.safeGetSession(config, sessionId);
      if (this.usableTitleSession(detail, config)) session = detail;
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
        let detail = null;
        try {
          detail = await this.safeGetSession(config, id);
        } catch {
          detail = null;
        }
        if (this.usableTitleSession(detail, config)) {
          session = detail;
          sessionId = id;
          break;
        }
      }
    }

    const updateWithModel = async () => {
      const provider = await Promise.resolve(this.resolveProvider(config)).catch(() => "");
      return this.client.updateSession(config, sessionId, {
        ...(provider ? { provider, model: MODEL_ID } : {}),
        reasoningEffort: TITLE_REASONING_EFFORT,
      });
    };

    if (session) {
      const storedEffort = session.model && session.model.reasoningEffort ? session.model.reasoningEffort : "";
      const promptMatches = state.sessionId === sessionId && state.promptHash === promptHash;
      if (!promptMatches) {
        const applied = await this.client.setSystemPrompt(config, sessionId, prompt);
        if (applied && applied.applied === false) throw new Error("SYSTEM_PROMPT_NOT_APPLIED");
      }
      if (storedEffort !== TITLE_REASONING_EFFORT) {
        if (session.model === null || session.model === undefined) {
          await updateWithModel();
        } else {
          try {
            await this.client.updateSession(config, sessionId, { reasoningEffort: TITLE_REASONING_EFFORT });
          } catch (error) {
            if (error && (error.code === "HTTP_400" || error.status === 400)) await updateWithModel();
            else throw error;
          }
        }
      }
      await this.client.setPermission(config, sessionId, TITLE_PERMISSION_PRESET);
      if (config.titleSessionId !== sessionId && this.store) await this.store.save({ titleSessionId: sessionId });
      if (state.sessionId !== sessionId || state.promptHash !== promptHash) {
        await this.saveState({ sessionId, promptHash });
      }
      this.promptHash = promptHash;
      return { sessionId, workspacePath: wsPath, promptHash };
    }

    const provider = await Promise.resolve(this.resolveProvider(config)).catch(() => "");
    const created = await this.client.createSession(config, {
      workspaceId: config.workspaceId,
      title: TITLE_DEFAULT_TITLE,
      model: MODEL_ID,
      ...(provider ? { provider } : {}),
      reasoningEffort: TITLE_REASONING_EFFORT,
    });
    const newId = created.sessionId || created.id;
    sessionId = newId;
    if (created && created.model === null) {
      await updateWithModel();
    } else {
      try {
        await this.client.updateSession(config, newId, { reasoningEffort: TITLE_REASONING_EFFORT });
      } catch (error) {
        if (error && (error.code === "HTTP_400" || error.status === 400)) await updateWithModel();
        else throw error;
      }
    }
    const applied = await this.client.setSystemPrompt(config, newId, prompt);
    if (applied && applied.applied === false) throw new Error("SYSTEM_PROMPT_NOT_APPLIED");
    await this.client.setPermission(config, newId, TITLE_PERMISSION_PRESET);
    if (this.store) await this.store.save({ titleSessionId: newId });
    await this.saveState({ sessionId: newId, promptHash });
    this.promptHash = promptHash;
    return { sessionId: newId, workspacePath: wsPath, promptHash };
  }

  // ---------- failure cooldown (in-memory, data-model.md §5 CooldownEntry) ----------

  inCooldown(cardKey, nowMs = this.now()) {
    const entry = this.cooldowns.get(cardKey);
    if (!entry) return false;
    if (entry.retryAfterMs > nowMs) return true;
    if (entry.retryAfterMs && entry.retryAfterMs <= nowMs) this.cooldowns.delete(cardKey);
    return false;
  }

  recordFailure(cardKey, nowMs = this.now()) {
    const entry = this.cooldowns.get(cardKey) || { failures: 0, retryAfterMs: 0 };
    entry.failures += 1;
    if (entry.failures >= TITLE_MAX_FAILURES) entry.retryAfterMs = nowMs + TITLE_FAILURE_COOLDOWN_MS;
    this.cooldowns.set(cardKey, entry);
    return entry;
  }

  markFailureAll(items, nowMs = this.now()) {
    for (const item of items || []) this.recordFailure(item.cardKey, nowMs);
  }

  recordBatch(batch) {
    this.batches.push(batch);
    if (this.batches.length > 100) this.batches.splice(0, this.batches.length - 100);
  }

  // ---------- request queue (cross-tab dedupe, single-flight) ----------

  /**
   * Accept untranslated Home Top-3 cards from one or more tabs. Deduplicates against the pinned 19,
   * the browser/workspace cache, in-flight cards and cooldown, then processes them serially in
   * chunks of <= 40. Resolves { ok, queued, translated }.
   */
  async requestCards(config, items = []) {
    if (!config || config.channelLabelsEnabled === false) return { ok: true, queued: 0, translated: 0 };
    if (!isConfigured(config)) return { ok: true, queued: 0, translated: 0 };
    // Merge the workspace reference first so manual edits / prior runs are never re-requested
    // (offline degrades to the local browser cache).
    try {
      await this.hydrate(config);
    } catch {
      // silent: dedupe against the local cache, the batch turn will fail gracefully if still offline
    }
    const nowMs = this.now();
    const cache = await this.readCache();
    const pinned = this.pinnedKeySet();
    const accepted = [];
    const seen = new Set();
    for (const raw of Array.isArray(items) ? items : []) {
      const item = normalizeRequestItem(raw);
      if (!item || seen.has(item.cardKey)) continue;
      if (pinned.has(item.cardKey)) continue; // the 19 curated Live Channels are never sent to AI
      if (cache.entries[item.cardKey]) continue;
      if (this.inFlight.has(item.cardKey)) continue;
      if (this.inCooldown(item.cardKey, nowMs)) continue;
      seen.add(item.cardKey);
      accepted.push(item);
    }
    if (!accepted.length) return { ok: true, queued: 0, translated: 0 };
    for (const item of accepted) this.inFlight.add(item.cardKey);
    return new Promise((resolve) => {
      this.jobs.push({ config, items: accepted, resolve });
      this.pump();
    });
  }

  async pump() {
    if (this.active) return;
    this.active = true;
    try {
      while (this.jobs.length) {
        const job = this.jobs.shift();
        let result;
        try {
          result = await this.processJob(job.config, job.items);
        } catch (error) {
          result = { ok: false, queued: job.items.length, translated: 0, errorZh: errorText(error) };
        }
        for (const item of job.items) this.inFlight.delete(item.cardKey);
        try {
          job.resolve(result);
        } catch {
          // a closed message channel has no listener left: nothing to do
        }
      }
    } finally {
      this.active = false;
      if (this.jobs.length) this.pump();
    }
  }

  /** The unified card-label switch, read fresh before every turn (never tied to config.enabled). */
  async switchIsOff() {
    if (!this.store) return false;
    try {
      const fresh = await this.store.load();
      return Boolean(fresh && fresh.channelLabelsEnabled === false);
    } catch {
      return false;
    }
  }

  async processJob(config, items) {
    if (await this.switchIsOff()) return { ok: true, queued: items.length, translated: 0 };

    let workspacePath = "";
    try {
      const hydrated = await this.hydrate(config);
      workspacePath = hydrated.workspacePath || "";
    } catch (error) {
      return { ok: false, queued: items.length, translated: 0, errorZh: errorText(error) };
    }

    let ensured;
    try {
      ensured = await this.ensureTitleSession(config, workspacePath);
      workspacePath = ensured.workspacePath || workspacePath;
    } catch (error) {
      return { ok: false, queued: items.length, translated: 0, errorZh: errorText(error) };
    }

    const refFilePath = titleFilePath(workspacePath);
    let translated = 0;
    let transportFailed = false;
    let lastErrorCode = "";

    for (const chunk of chunkItems(items, MAX_TITLE_BATCH_SIZE)) {
      if (await this.switchIsOff()) break;
      const batchId = `title-${String(++this.batchSeq).padStart(4, "0")}`;
      const batchRecord = { batchId, items: chunk.map(batchItemOf), status: "running" };
      this.recordBatch(batchRecord);

      const prompt = buildTitleBatchPrompt(chunk, { batchId, refFilePath });
      let result;
      try {
        result = await this.streamTurn(config, ensured.sessionId, prompt, {
          stallTimeoutMs: TITLE_STALL_TIMEOUT_MS,
          hardTimeoutMs: TITLE_HARD_TIMEOUT_MS,
        });
      } catch (error) {
        result = { ok: false, outcome: "error", errorCode: (error && error.code) || "TITLE_ERROR", text: "" };
      }

      if (!result || !result.ok) {
        try {
          await this.client.cancelSession(config, ensured.sessionId);
        } catch {
          // best effort: cancel a stalled title turn
        }
        const errorCode = (result && result.errorCode) || "TITLE_ERROR";
        batchRecord.status = "failed";
        transportFailed = true;
        lastErrorCode = errorCode;
        // Stall/hard timeout and turn errors put the cards on bounded cooldown (contract §1);
        // offline/auth/quota are global transport failures, not per-card faults.
        if (!["AUTH_401", "HOST_UNREACHABLE", "QUOTA_EXHAUSTED", "TIMEOUT"].includes(errorCode)) {
          this.markFailureAll(chunk, this.now());
        }
        if (["AUTH_401", "HOST_UNREACHABLE", "QUOTA_EXHAUSTED", "TIMEOUT"].includes(errorCode)) break;
        continue;
      }

      const nowIso = isoNow(this.now());
      const allowedKeys = chunk.map((item) => item.cardKey);
      const parsed = parseTitleBatchResponse(result.text, allowedKeys);
      const accepted = {};
      for (const [cardKey, hit] of Object.entries(parsed.entries)) {
        const item = chunk.find((entry) => entry.cardKey === cardKey);
        if (!item || !hit.zh) continue;
        accepted[cardKey] = {
          cardKey,
          zh: hit.zh,
          titleEn: item.titleEn,
          shelfTitle: item.shelfTitle || "",
          source: "ai",
          updatedAtIso: nowIso,
        };
      }
      if (Object.keys(accepted).length) {
        await this.persistMerged(config, workspacePath, accepted);
        for (const cardKey of Object.keys(accepted)) this.cooldowns.delete(cardKey);
        translated += Object.keys(accepted).length;
      }
      const failedKeys = new Set([...parsed.rejected, ...parsed.omitted]);
      for (const cardKey of failedKeys) this.recordFailure(cardKey, this.now());
      batchRecord.status = failedKeys.size === 0 ? "completed"
        : Object.keys(accepted).length ? "partial" : "failed";
    }

    const ok = !transportFailed;
    return {
      ok,
      queued: items.length,
      translated,
      ...(transportFailed && lastErrorCode ? { errorZh: `标题翻译未完成（${lastErrorCode}）` } : {}),
    };
  }
}
