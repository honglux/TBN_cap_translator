// Strict single-session mode (v1 Plan A): the extension always keeps and reuses ONE persistent
// [TBN-Sub] session in the configured DSH workspace. Refreshing, switching channels, clicking UI
// controls, or recovering from a stalled turn (via POST /sessions/{id}/cancel) never spawns a second
// session; a new session is created only when no active [TBN-Sub] session exists on the host at all.
import { MODEL_ID, getPreset } from "../shared/constants.js";
import { isOwnedSessionTitle, makeSessionTitle } from "../shared/validators.js";
import { renderLayeredHarnessPrompt } from "../shared/harness_render.js";
import { dsh, HostError, providerFor } from "./dsh_client.js";

export const READ_ONLY_PRESET = "read-only";

export class SessionManager {
  constructor({ store, now = Date.now }) {
    this.store = store;
    this.now = now;
    this.session = null; // TranslationSession (data-model §4)
    this.layers = null; // { promptRulesHash, channelCardHash, channelSlug }: dynamic layers last rendered
    this.health = "online";
    this.messageZh = "";
    this.opening = null;
  }

  /** The session the extension is using, if any. */
  get current() {
    return this.session;
  }

  /**
   * Hashes of the dynamic prompt layers the session's Head Prompt was last rendered with — L2
   * workspace/prompt_rules.md and L2b workspace/channels/<slug>.md — or null before the first
   * render. The runtime logs cite them to tell which rules a channel switch left in force.
   */
  get layerHashes() {
    return this.layers ? { ...this.layers } : null;
  }

  /** Note the dynamic layers of a rendered prompt (an unreadable workspace list keeps the last ones). */
  rememberLayers(prompt) {
    if (!prompt) return;
    this.layers = {
      promptRulesHash: prompt.promptRulesHash || "",
      channelCardHash: prompt.channelCardHash || "",
      channelSlug: prompt.channelSlug || "",
    };
  }

  /**
   * Head Prompt of a preset, rendered with this workspace's absolute paths, then layered (contract
   * §7.1): L1 protocol core + L2 workspace/prompt_rules.md + L2b workspace/channels/<slug>.md.
   * The two dynamic files are read through the host (GET /fs/download) and silently ignored when
   * absent (404), comment-only or over their cap.
   */
  async promptFor(config, preset, channelSlug = "") {
    const workspaces = await dsh.workspaces(config);
    const list = Array.isArray(workspaces) ? workspaces : [];
    const chosen = list.find((item) => item.id === config.workspaceId);
    const workspacePath = (chosen && chosen.path) || "";
    if (!workspacePath) {
      throw new HostError("WORKSPACE_ERROR",
        `工作区 ${config.workspaceId || "(空)"} 没有路径（${list.length} 个工作区：${list.slice(0, 3).map((item) => item.id).join(", ")}）`);
    }
    const basePath = workspacePath.replace(/[\\/]+$/, "");
    let bibleAvailable = false;
    try {
      const entries = await dsh.directoryEntries(config, basePath + "\\bible\\cnvs_en");
      bibleAvailable = Array.isArray(entries) && entries.length > 0;
    } catch {
      bibleAvailable = false; // no visible Bible library: the no-Bible-reference Head Prompt
    }
    const template = config.customSystemPrompt && config.customSystemPrompt.trim()
      ? config.customSystemPrompt
      : preset.harnessPromptTemplate;
    let promptRules = "";
    try {
      const raw = await dsh.readTextFile(config, basePath + "\\prompt_rules.md");
      if (typeof raw === "string") promptRules = raw;
    } catch {
      promptRules = ""; // unreadable right now: keep the L1 (+L2b) prompt without the dynamic layer
    }
    const slug = typeof channelSlug === "string" && /^[a-z0-9-]+$/.test(channelSlug) ? channelSlug : "";
    let channelCard = "";
    // An on-demand episode ("vod-<slug>") has no channel card of its own. Not asking for one keeps
    // every episode on exactly the same L1 + L2 prompt — no 404 per episode, and the session's prefix
    // cache carries straight over from one episode to the next.
    if (slug && !slug.startsWith("vod-")) {
      try {
        const raw = await dsh.readTextFile(config, basePath + "\\channels\\" + slug + ".md");
        if (typeof raw === "string") channelCard = raw;
      } catch {
        channelCard = "";
      }
    }
    const rendered = renderLayeredHarnessPrompt(template, {
      workspacePath, bibleAvailable, promptRules, channelSlug: slug, channelCard,
    });
    return {
      text: rendered.text,
      workspacePath,
      bibleAvailable,
      promptRulesLength: rendered.promptRulesLength,
      promptRulesHash: rendered.promptRulesHash,
      channelSlug: rendered.channelSlug,
      channelCardLength: rendered.channelCardLength,
      channelCardHash: rendered.channelCardHash,
      rejectedRules: rendered.rejectedRules,
      rejectedChannelCard: rendered.rejectedChannelCard,
    };
  }

  /**
   * Attach to the single persistent [TBN-Sub] session: always re-use the saved one (or an existing
   * active [TBN-Sub] session in the same workspace) and only bootstrap a new one when none exists.
   * `onStatus` receives { session, hostState, messageZh }.
   */
  async attach({ config, channelSlug, onStatus = null }) {
    if (this.opening) return this.opening;
    this.opening = this.attachOnce({ config, channelSlug, onStatus }).finally(() => {
      this.opening = null;
    });
    return this.opening;
  }

  /**
   * Look for an already-active [TBN-Sub] session in `workspaceId` when local storage has no saved id
   * (e.g. after reinstalling the extension or opening another profile on the same DSH host).
   * Archived sessions have had their session system-prompt cleared, so `hasSystemPrompt === true`
   * distinguishes live sessions from archived historical ones.
   */
  async findReusableSession(config) {
    let list;
    try {
      list = await dsh.listSessions(config, config.workspaceId);
    } catch {
      return null;
    }
    if (!Array.isArray(list) || !list.length) return null;
    const sorted = [...list].sort((a, b) => Number(b.updatedAt || 0) - Number(a.updatedAt || 0));
    for (const item of sorted.slice(0, 15)) {
      const id = item && (item.id || item.sessionId);
      if (!id) continue;
      const detail = await this.safeGetSession(config, id).catch(() => null);
      if (!detail || !isOwnedSessionTitle(detail.title || "")) continue;
      if (detail.systemPrompt && detail.systemPrompt.hasSystemPrompt === false) continue;
      return detail;
    }
    return null;
  }

  async attachOnce({ config, channelSlug, onStatus }) {
    const preset = getPreset(config.activePresetId) || getPreset("balanced-hq");
    const report = (state, messageZh) => {
      this.health = state;
      this.messageZh = messageZh || "";
      if (onStatus) onStatus({ session: this.session, hostState: state, messageZh: this.messageZh });
    };

    const health = await this.checkHealth(config);
    report(health, health === "online" ? "" : health === "auth-error" ? "API Key 无效，请在设置里重新填写" : "连不上本机 DSH，请确认 DSH 正在运行");
    if (health !== "online") return null;

    if (!config.workspaceId) {
      report("workspace-error", "还没有选择翻译工作区（设置页 → 翻译工作区）");
      return null;
    }

    const meta = (await this.store.loadMeta()) || {};
    let existing = null;
    let savedId = config.activeSessionId || "";
    if (savedId) {
      const probe = await this.safeGetSession(config, savedId);
      if (probe && isOwnedSessionTitle(probe.title || "") && !(probe.systemPrompt && probe.systemPrompt.hasSystemPrompt === false)) {
        existing = probe;
      } else {
        savedId = "";
        await this.store.save({ activeSessionId: "" });
      }
    }
    if (!existing) {
      const discovered = await this.findReusableSession(config);
      if (discovered) {
        existing = discovered;
        savedId = discovered.id || discovered.sessionId;
        await this.store.save({ activeSessionId: savedId });
      }
    }
    if (existing && savedId) {
      // The Head Prompt is rendered with this workspace's paths and decides between the Bible-aware
      // and the §2.1 no-Bible form; knowing which one the session carries is part of its identity.
      const slug = channelSlug || existing.channelSlug || (this.session && this.session.channelSlug) || "";
      let prompt = null;
      try {
        prompt = await this.promptFor(config, preset, slug);
      } catch {
        prompt = null; // the workspace list is unavailable right now: keep the prompt it already has
      }
      const bibleAvailable = prompt ? prompt.bibleAvailable : Boolean(meta.bibleAvailable);
      const extras = prompt ? {
        promptRulesHash: prompt.promptRulesHash,
        channelSlug: prompt.channelSlug,
        channelCardHash: prompt.channelCardHash,
      } : {};
      const wanted = fingerprint(preset, config.customSystemPrompt, bibleAvailable, extras);
      const reasoningEffort = await this.applyReasoningEffort(config, savedId, preset, existing);
      this.session = {
        sessionId: savedId,
        title: existing.title,
        channelSlug: slug,
        workspaceId: config.workspaceId,
        presetId: preset.presetId,
        model: MODEL_ID,
        reasoningEffort,
        permissionMode: READ_ONLY_PRESET,
        systemPrompt: "",
        bibleAvailable,
        lifecycleState: "ready",
        turnCount: meta.turnCount || 0,
        compactionCount: meta.compactionCount || 0,
        createdAtMs: existing.createdAt || this.now(),
        lastActiveAtMs: this.now(),
      };
      if (prompt && meta.promptFingerprint !== wanted) {
        await dsh.setSystemPrompt(config, savedId, prompt.text);
        await this.store.saveMeta({ ...meta, promptFingerprint: wanted, systemPromptLength: prompt.text.length,
          bibleAvailable: prompt.bibleAvailable, workspacePath: prompt.workspacePath,
          promptRulesLength: prompt.promptRulesLength, promptRulesHash: prompt.promptRulesHash,
          channelCardHash: prompt.channelCardHash });
        this.session.systemPrompt = prompt.text;
      } else if (prompt) {
        await this.store.saveMeta({ ...meta, bibleAvailable: prompt.bibleAvailable, workspacePath: prompt.workspacePath,
          promptRulesLength: prompt.promptRulesLength, promptRulesHash: prompt.promptRulesHash,
          channelCardHash: prompt.channelCardHash });
      }
      this.rememberLayers(prompt); // the session now carries exactly these layers
      report("online", "");
      return this.session;
    }

    this.session = { ...(this.session || {}), lifecycleState: "initializing" };
    const slug = channelSlug || (this.session && this.session.channelSlug) || "";
    const prompt = await this.promptFor(config, preset, slug);
    const title = makeSessionTitle(slug || "tbn", new Date(this.now()));
    let created;
    try {
      const provider = await providerFor(config).catch(() => "");
      created = await dsh.createSession(config, {
        workspaceId: config.workspaceId,
        title,
        model: MODEL_ID,
        ...(provider ? { provider } : {}),
        reasoningEffort: preset.reasoningEffort,
      });
      const sessionId = created.sessionId || created.id;
      // POST /sessions without a provider silently keeps the host default ("max"): PUT the effort
      // once more so what the preset promises is what the session actually runs.
      const reasoningEffort = await this.applyReasoningEffort(config, sessionId, preset, {});
      const applied = await dsh.setSystemPrompt(config, sessionId, prompt.text);
      if (applied.applied !== true) throw new HostError("SYSTEM_PROMPT_NOT_APPLIED", "会话没有接受 Head Prompt");
      this.rememberLayers(prompt);
      const access = await dsh.setPermission(config, sessionId, READ_ONLY_PRESET);
      this.session = {
        sessionId,
        title,
        channelSlug: slug || "tbn",
        workspaceId: config.workspaceId,
        presetId: preset.presetId,
        model: MODEL_ID,
        reasoningEffort,
        permissionMode: access.preset || READ_ONLY_PRESET,
        systemPrompt: prompt.text,
        bibleAvailable: prompt.bibleAvailable,
        lifecycleState: "ready",
        turnCount: 0,
        compactionCount: 0,
        createdAtMs: this.now(),
        lastActiveAtMs: this.now(),
      };
      await this.store.save({ activeSessionId: sessionId });
      await this.store.saveMeta({
        promptFingerprint: fingerprint(preset, config.customSystemPrompt, prompt.bibleAvailable, {
          promptRulesHash: prompt.promptRulesHash,
          channelSlug: prompt.channelSlug,
          channelCardHash: prompt.channelCardHash,
        }),
        systemPromptLength: prompt.text.length,
        bibleAvailable: prompt.bibleAvailable,
        workspacePath: prompt.workspacePath,
        promptRulesLength: prompt.promptRulesLength,
        promptRulesHash: prompt.promptRulesHash,
        channelCardHash: prompt.channelCardHash,
        reasoningEffort,
        turnCount: 0,
        compactionCount: 0,
      });
      report("online", "");
      return this.session;
    } catch (error) {
      const code = error && error.code ? error.code : "SESSION_ERROR";
      report(code === "AUTH_401" ? "auth-error" : "offline",
        code === "AUTH_401" ? "API Key 无效" : code === "WORKSPACE_ERROR" ? "翻译工作区不可用" : "建立翻译会话失败：" + (error.message || code));
      this.session = null;
      throw error;
    }
  }

  /**
   * Make sure the session runs the preset's reasoning effort. GET /sessions/{id} reports what the host
   * really stored, so an unchanged session costs nothing; a changed one is updated through PUT.
   * Cold sessions on DSH 0.3.x report `model: null` and reject effort-only PUTs with 400
   * NO_MODEL_SELECTION, so we pass provider + model alongside reasoningEffort whenever model is unset.
   */
  async applyReasoningEffort(config, sessionId, preset, existing) {
    const stored = existing && existing.model ? existing.model.reasoningEffort : "";
    if (stored === preset.reasoningEffort) return preset.reasoningEffort;
    const cold = existing && existing.model === null;
    const withModel = async () => {
      const provider = await providerFor(config).catch(() => "");
      return dsh.updateSession(config, sessionId, {
        ...(provider ? { provider, model: MODEL_ID } : {}),
        reasoningEffort: preset.reasoningEffort,
      });
    };
    let updated;
    if (cold) {
      updated = await withModel();
    } else {
      try {
        updated = await dsh.updateSession(config, sessionId, { reasoningEffort: preset.reasoningEffort });
      } catch (error) {
        if (error && (error.code === "HTTP_400" || error.status === 400)) {
          updated = await withModel();
        } else {
          throw error;
        }
      }
    }
    const applied = updated && updated.model && updated.model.selected ? updated.model.selected.reasoningEffort : "";
    return applied || preset.reasoningEffort;
  }

  /**
   * The settings changed while a session is live (preset switch, edited Head Prompt, a Bible library
   * that appeared): apply them to the session that is already running, not only to the next one.
   */
  async syncRuntime(config, channelSlug = "") {
    const session = this.session;
    if (!session || !session.sessionId) return null;
    const preset = getPreset(config.activePresetId) || getPreset("balanced-hq");
    session.reasoningEffort = await this.applyReasoningEffort(config, session.sessionId, preset, {});
    session.presetId = preset.presetId;
    const slug = channelSlug || session.channelSlug || "";
    session.channelSlug = slug;
    const meta = (await this.store.loadMeta()) || {};
    let prompt = null;
    try {
      prompt = await this.promptFor(config, preset, slug);
    } catch {
      prompt = null;
    }
    if (prompt) {
      const wanted = fingerprint(preset, config.customSystemPrompt, prompt.bibleAvailable, {
        promptRulesHash: prompt.promptRulesHash,
        channelSlug: prompt.channelSlug,
        channelCardHash: prompt.channelCardHash,
      });
      if (meta.promptFingerprint !== wanted) {
        await dsh.setSystemPrompt(config, session.sessionId, prompt.text);
        session.systemPrompt = prompt.text;
        await this.store.saveMeta({ ...meta, promptFingerprint: wanted, systemPromptLength: prompt.text.length,
          bibleAvailable: prompt.bibleAvailable, workspacePath: prompt.workspacePath,
          promptRulesLength: prompt.promptRulesLength, promptRulesHash: prompt.promptRulesHash,
          channelCardHash: prompt.channelCardHash });
      } else {
        await this.store.saveMeta({ ...meta, bibleAvailable: prompt.bibleAvailable, workspacePath: prompt.workspacePath,
          promptRulesLength: prompt.promptRulesLength, promptRulesHash: prompt.promptRulesHash,
          channelCardHash: prompt.channelCardHash });
      }
      this.rememberLayers(prompt);
      session.bibleAvailable = prompt.bibleAvailable;
    }
    await this.store.saveMeta({ ...(await this.store.loadMeta() || {}), reasoningEffort: session.reasoningEffort });
    return session;
  }

  async safeGetSession(config, sessionId) {
    try {
      return await dsh.getSession(config, sessionId);
    } catch (error) {
      if (error.code === "HTTP_404") return null;
      throw error;
    }
  }

  async checkHealth(config) {
    try {
      await dsh.status(config, { timeoutMs: 8000 });
      return "online";
    } catch (error) {
      return error.code === "AUTH_401" ? "auth-error" : "offline";
    }
  }

  /** A turn is about to run: one at a time, by construction of the caller. */
  beginTurn() {
    if (this.session) this.session.lifecycleState = "busy";
  }

  /**
   * A turn finished (whatever its outcome). In strict single-session mode (v1 Plan A), a stalled turn
   * cancels the hung run via POST /sessions/{id}/cancel and keeps the SAME persistent session instead
   * of spawning a new session.
   */
  async endTurn(config, { stalled = false } = {}) {
    if (!this.session) return;
    const meta = (await this.store.loadMeta()) || {};
    if (stalled) {
      await dsh.cancelSession(config, this.session.sessionId).catch(() => {});
      this.session.lastActiveAtMs = this.now();
      this.session.lifecycleState = "ready";
      await this.store.saveMeta({ ...meta, stalledAtMs: this.now(), turnCount: this.session.turnCount });
      return;
    }
    this.session.turnCount += 1;
    this.session.lastActiveAtMs = this.now();
    this.session.lifecycleState = "ready";
    await this.store.saveMeta({ ...meta, turnCount: this.session.turnCount });
  }

  /** Manual "Compact Context": the Head Prompt survives it. */
  async compact(config) {
    if (!this.session) return { compacted: false, reasonZh: "没有进行中的会话" };
    this.session.lifecycleState = "compacting";
    try {
      let result;
      try {
        result = await dsh.compact(config, this.session.sessionId);
      } catch (error) {
        // This host answers 501 when the compaction service is not loaded: the session keeps its
        // history and its Head Prompt, so nothing is lost — the viewer is simply told it is off.
        if (error.code === "HTTP_501") return { compacted: false, reasonZh: "本机 DSH 未启用上下文压缩（HTTP 501）" };
        throw error;
      }
      const meta = (await this.store.loadMeta()) || {};
      if (result && result.compacted) {
        this.session.compactionCount += 1;
        await this.store.saveMeta({ ...meta, compactionCount: this.session.compactionCount });
      }
      return { compacted: Boolean(result && result.compacted) };
    } finally {
      this.session.lifecycleState = "ready";
    }
  }

  /** Strict single-session mode (Plan A): never clears activeSessionId or creates a new session. */
  async reset() {
    return this.session;
  }

  /** Detach without deleting anything (navigation away, translation switched off). */
  detach() {
    if (this.session) this.session.lifecycleState = "ready";
  }
}

/**
 * Identifies the Head Prompt a session was bootstrapped with: the preset's template (a preset switch
 * changes the prompt even when the custom text stays empty), the custom text, whether the local
 * Bible library was visible, and the dynamic layer hashes (L2 workspace/prompt_rules.md and L2b
 * workspace/channels/<slug>.md). Without any dynamic layer the result is unchanged from before.
 */
export function fingerprint(preset, customPrompt, bibleAvailable = false, extras = {}) {
  const text = customPrompt && customPrompt.trim() ? customPrompt : preset.harnessPromptTemplate;
  let hash = 0;
  let value = preset.presetId + "\u0000" + (bibleAvailable ? "bible" : "no-bible") + "\u0000" + text;
  const rulesHash = (extras && extras.promptRulesHash) || "";
  const cardHash = (extras && extras.channelCardHash) || "";
  if (rulesHash || cardHash) {
    value += "\u0000" + rulesHash + "\u0000" + (cardHash ? `${extras.channelSlug || ""}:${cardHash}` : "");
  }
  for (let n = 0; n < value.length; n++) hash = (hash * 31 + value.charCodeAt(n)) | 0;
  return preset.presetId + ":" + value.length + ":" + (hash >>> 0).toString(16);
}
