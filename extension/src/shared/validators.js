// Runtime checks for the entities of data-model.md. Every value that crosses a boundary —
// chrome.storage.local, the page, the DSH host — goes through here before it is used.
import {
  BIBLE_LOOKUP_MODES,
  DEFAULT_CONFIG,
  DISPLAY_MODES,
  MODEL_ID,
  NON_PORTABLE_CONFIG_KEYS,
  REASONING_EFFORTS,
  REFLECT_SESSION_TITLE_PREFIX,
  SESSION_TITLE_PREFIX,
  SUBTITLE_LAYOUT_MODES,
  SUBTITLE_SIZE_MODES,
  TITLE_SESSION_TITLE_PREFIX,
} from "./constants.js";

/** Canonical anchor key of a caption: lower-case letters and digits only (data-model.md §1). */
export const normalizeText = (text) => String(text ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "");

const isInteger = (value) => typeof value === "number" && Number.isInteger(value);
const isFiniteNumber = (value) => typeof value === "number" && Number.isFinite(value);
const fail = (field, messageZh) => ({ ok: false, value: undefined, messageZh: `${field}：${messageZh}` });

const toNumber = (value) => {
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim() !== "") return Number(value);
  return NaN;
};

const range = (value, min, max, integer) => {
  const number = toNumber(value);
  const valid = integer ? isInteger(number) : isFiniteNumber(number);
  if (!valid) return { ok: false, reason: `必须是${integer ? "整数" : "数字"}` };
  if (number < min || number > max) return { ok: false, reason: `必须在 ${min} 到 ${max} 之间` };
  return { ok: true, value: number };
};

const isHttpUrl = (value) => {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:";
  } catch {
    return false;
  }
};

/** Built-in preset ids, or a custom one (data-model.md §7). */
const PRESET_ID = (value) => typeof value === "string" && (/^custom-[a-z0-9-]+$/.test(value) || value === "balanced-hq" || value === "max-quality-test" || value === "low-latency");

/**
 * Field-by-field rules of ExtensionConfig (data-model.md §6).
 * Each rule returns { ok, value } for a valid input or { ok: false, reason }.
 */
const CONFIG_RULES = Object.freeze({
  enabled: (value) => (typeof value === "boolean" ? { ok: true, value } : { ok: false, reason: "必须是开关值" }),
  dshBaseUrl: (value) => (typeof value === "string" && isHttpUrl(value.trim())
    ? { ok: true, value: value.trim() } : { ok: false, reason: "必须是 http:// 或 https:// 开头的地址" }),
  dshApiKey: (value) => (typeof value === "string" && /^$|^dsk_[A-Za-z0-9_-]{8,}$/.test(value.trim())
    ? { ok: true, value: value.trim() } : { ok: false, reason: "必须是以 dsk_ 开头的本机 DSH API Key" }),
  workspaceId: (value) => (typeof value === "string" && value.trim().length <= 128
    ? { ok: true, value: value.trim() } : { ok: false, reason: "过长" }),
  activePresetId: (value) => (PRESET_ID(value) ? { ok: true, value } : { ok: false, reason: "未知的预设" }),
  displayMode: (value) => (DISPLAY_MODES.includes(value) ? { ok: true, value } : { ok: false, reason: "未知的显示模式" }),
  hudVisible: (value) => (typeof value === "boolean" ? { ok: true, value } : { ok: false, reason: "必须是开关值" }),
  activeSessionId: (value) => (typeof value === "string" && value.length <= 128 ? { ok: true, value } : { ok: false, reason: "过长" }),
  selfIterationEnabled: (value) => (typeof value === "boolean" ? { ok: true, value } : { ok: false, reason: "必须是开关值" }),
  reflectIntervalDays: (value) => range(value, 1, 30, true),
  reflectSessionId: (value) => (typeof value === "string" && value.length <= 128 ? { ok: true, value } : { ok: false, reason: "过长" }),
  titleSessionId: (value) => (typeof value === "string" && value.length <= 128 ? { ok: true, value } : { ok: false, reason: "过长" }),
  maxLagSeconds: (value) => range(value, 10, 120, true),
  overloadSkipSeconds: (value) => range(value, 10, 180, true),
  minHoldMs: (value) => range(value, 1600, 3000, true),
  maxHoldMs: (value) => range(value, 1600, 8000, true),
  msPerChar: (value) => range(value, 80, 250, true),
  idleClearSeconds: (value) => range(value, 3, 30, true),
  strictMinHoldOnTime: (value) => (typeof value === "boolean" ? { ok: true, value } : { ok: false, reason: "必须是开关值" }),
  displayMergeEnabled: (value) => (typeof value === "boolean" ? { ok: true, value } : { ok: false, reason: "必须是开关值" }),
  displayMergeMaxChars: (value) => range(value, 16, 80, true),
  displayMergeShortThreshold: (value) => range(value, 4, 20, true),
  subtitleLayoutMode: (value) => (SUBTITLE_LAYOUT_MODES.includes(value) ? { ok: true, value } : { ok: false, reason: "未知的字幕布局" }),
  subtitleRollupRows: (value) => range(value, 2, 3, true),
  sentenceBoundaryEnabled: (value) => (typeof value === "boolean" ? { ok: true, value } : { ok: false, reason: "必须是开关值" }),
  sentenceHoldMs: (value) => range(value, 0, 5000, true),
  channelLabelsEnabled: (value) => (typeof value === "boolean" ? { ok: true, value } : { ok: false, reason: "必须是开关值" }),
  subtitleSizeMode: (value) => (SUBTITLE_SIZE_MODES.includes(value) ? { ok: true, value } : { ok: false, reason: "未知的字号模式" }),
  subtitleFontScale: (value) => range(value, 0.6, 2, false),
  subtitleFontSizePx: (value) => range(value, 14, 48, true),
  subtitleBackdropOpacity: (value) => range(value, 0, 1, false),
  subtitleLineHeight: (value) => range(value, 1.1, 2, false),
  subtitleBottomMarginPct: (value) => range(value, 2, 25, true),
  customSystemPrompt: (value) => (typeof value === "string" && value.length <= 65536 ? { ok: true, value } : { ok: false, reason: "过长（上限 65536 字符）" }),
});

const LABELS = Object.freeze({
  dshBaseUrl: "DSH 服务地址", dshApiKey: "API Key", workspaceId: "翻译工作区", activePresetId: "质量预设",
  displayMode: "显示模式", activeSessionId: "会话 ID", customSystemPrompt: "自定义提示词", enabled: "翻译开关",
  selfIterationEnabled: "自动反思自迭代", reflectIntervalDays: "反思间隔天数", reflectSessionId: "反思会话 ID",
  titleSessionId: "标题翻译会话 ID",
  hudVisible: "调试面板", maxLagSeconds: "最大延时", overloadSkipSeconds: "过载阈值", minHoldMs: "最短停留时间",
  maxHoldMs: "最长停留时间", msPerChar: "每字阅读时间", idleClearSeconds: "空窗保留秒数",
  strictMinHoldOnTime: "准时字幕完整停留", displayMergeEnabled: "显示层拼接短残句",
  displayMergeMaxChars: "拼接最大字数", displayMergeShortThreshold: "短残句阈值",
  channelLabelsEnabled: "首页前三排与直播频道卡片中文标签",
  subtitleLayoutMode: "字幕布局", subtitleRollupRows: "上滚行数",
  sentenceBoundaryEnabled: "等待英文整句收尾", sentenceHoldMs: "等待整句最长时间",
  subtitleSizeMode: "字号模式", subtitleFontScale: "字号倍率", subtitleFontSizePx: "字号",
  subtitleBackdropOpacity: "底色透明度", subtitleLineHeight: "行距", subtitleBottomMarginPct: "底部边距",
});

/** Check one ExtensionConfig field. Invalid input yields ok=false and the field's default as value. */
export function validateConfigField(name, value, base = DEFAULT_CONFIG) {
  const rule = CONFIG_RULES[name];
  if (!rule) return fail(name, "未知的设置项");
  const result = rule(value);
  if (result.ok) return { ok: true, value: result.value, messageZh: null };
  const messageZh = `${LABELS[name] || name}：${result.reason}`;
  return { ok: false, value: base[name], messageZh };
}

/**
 * Validate a (possibly partial) ExtensionConfig. Unknown fields are dropped, invalid fields fall
 * back to the defaults in `base` and are listed in `errors`, so the returned config is always usable.
 */
export function validateConfig(input = {}, base = DEFAULT_CONFIG) {
  const source = input && typeof input === "object" ? input : {};
  const config = {};
  const errors = [];
  for (const name of Object.keys(base)) {
    if (!(name in source)) {
      config[name] = base[name];
      continue;
    }
    const result = validateConfigField(name, source[name], base);
    if (!result.ok) errors.push({ field: name, messageZh: result.messageZh });
    config[name] = result.value;
  }
  const cross = [];
  if (config.overloadSkipSeconds < config.maxLagSeconds) {
    cross.push({ field: "overloadSkipSeconds", messageZh: "过载阈值：不能小于最大延时" });
    config.overloadSkipSeconds = Math.max(config.maxLagSeconds, base.overloadSkipSeconds);
  }
  if (config.maxHoldMs < config.minHoldMs) {
    cross.push({ field: "maxHoldMs", messageZh: "最长停留时间：不能小于最短停留时间" });
    config.maxHoldMs = Math.max(config.minHoldMs, base.maxHoldMs);
  }
  return { ok: errors.length === 0 && cross.length === 0, errors: [...errors, ...cross], config };
}

/** The viewer has entered everything a translation turn needs. */
export const isConfigured = (config) => Boolean(config.dshBaseUrl && /^dsk_/.test(config.dshApiKey) && config.workspaceId);

// ---------- portable configuration (data-model.md §6, FR-013) ----------

/**
 * Fields a settings file may carry between computers: behaviour and look, never credentials, the
 * workspace or the live session (those belong to this browser profile only).
 */
export const PORTABLE_CONFIG_KEYS = Object.freeze(Object.keys(DEFAULT_CONFIG).filter((name) =>
  !NON_PORTABLE_CONFIG_KEYS.includes(name) && name !== "enabled" && name !== "hudVisible"));

/** The portable subset of a config, ready to be written as JSON. */
export function pickPortableConfig(config = {}) {
  const picked = {};
  for (const name of PORTABLE_CONFIG_KEYS) {
    if (name === "customSystemPrompt") {
      const text = config[name];
      if (typeof text === "string" && text.trim()) picked[name] = text;
      continue;
    }
    if (config[name] !== undefined) picked[name] = config[name];
  }
  return picked;
}

/**
 * Validate a JSON file the viewer imported. Credentials, the workspace, the session id, the on/off
 * switch and the HUD preference are dropped (never imported), unknown keys are ignored, and every
 * portable field that is present must be valid. Returns { ok, errors, patch, dropped }.
 */
export function sanitizeImportedConfig(raw, base = DEFAULT_CONFIG) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, errors: [{ field: "", messageZh: "配置文件必须是一个 JSON 对象" }], patch: {}, dropped: [] };
  }
  const patch = {};
  const errors = [];
  const dropped = [];
  for (const [name, value] of Object.entries(raw)) {
    if (!PORTABLE_CONFIG_KEYS.includes(name)) {
      dropped.push(name);
      continue;
    }
    const result = validateConfigField(name, value, base);
    if (!result.ok) {
      errors.push({ field: name, messageZh: result.messageZh });
      continue;
    }
    patch[name] = result.value;
  }
  const merged = { ...base, ...patch };
  if (merged.overloadSkipSeconds < merged.maxLagSeconds) {
    errors.push({ field: "overloadSkipSeconds", messageZh: "过载阈值：不能小于最大延时" });
  }
  if (merged.maxHoldMs < merged.minHoldMs) {
    errors.push({ field: "maxHoldMs", messageZh: "最长停留时间：不能小于最短停留时间" });
  }
  return { ok: errors.length === 0, errors, patch, dropped };
}

// ---------- CaptionCue (data-model.md §1) ----------

const TEXT_LIMIT = 512;

/** Check one CaptionCue; returns the list of violated `field: reason` strings (empty when valid). */
export function validateCaptionCue(cue) {
  const errors = [];
  const need = (condition, field, reason) => {
    if (!condition) errors.push(`${field}: ${reason}`);
  };
  need(isInteger(cue?.cueId) && cue.cueId >= 1, "cueId", "must be an integer >= 1");
  need(typeof cue?.rawText === "string" && cue.rawText.length >= 1 && cue.rawText.length <= TEXT_LIMIT, "rawText", `must be ${1}..${TEXT_LIMIT} characters`);
  need(typeof cue?.normalizedText === "string" && /^[a-z0-9]+$/.test(cue.normalizedText), "normalizedText", "must be lower-case letters and digits only");
  need(isInteger(cue?.pts90k) && cue.pts90k >= 0 && Number.isSafeInteger(cue.pts90k), "pts90k", "must be a safe integer >= 0");
  need(isInteger(cue?.segmentSeq) && cue.segmentSeq >= 0, "segmentSeq", "must be an integer >= 0");
  need(isFiniteNumber(cue?.segmentDurationSec) && cue.segmentDurationSec > 0 && cue.segmentDurationSec <= 30, "segmentDurationSec", "must be > 0 and <= 30");
  need(isInteger(cue?.capturedAtMs) && cue.capturedAtMs > 0, "capturedAtMs", "must be an epoch in ms");
  return errors;
}

// ---------- QualityPreset (data-model.md §7) ----------

export function validatePreset(preset) {
  const errors = [];
  const need = (condition, reason) => {
    if (!condition) errors.push(reason);
  };
  need(typeof preset?.presetId === "string" && preset.presetId.length > 0, "presetId is required");
  need(typeof preset?.label === "string" && preset.label.length >= 2 && preset.label.length <= 40, "label must be 2..40 characters");
  need(preset?.model === MODEL_ID, `model must be ${MODEL_ID}`);
  need(REASONING_EFFORTS.includes(preset?.reasoningEffort), "reasoningEffort must be one of " + REASONING_EFFORTS.join(" / "));
  need(BIBLE_LOOKUP_MODES.includes(preset?.bibleLookupMode), "bibleLookupMode must be one of " + BIBLE_LOOKUP_MODES.join(" / "));
  need(isInteger(preset?.minBatchCues) && preset.minBatchCues >= 1 && preset.minBatchCues <= 10, "minBatchCues must be 1..10");
  need(isInteger(preset?.maxBatchCues) && preset.maxBatchCues >= (preset?.minBatchCues || 1) && preset.maxBatchCues <= 15, "maxBatchCues must be >= minBatchCues and <= 15");
  need(isInteger(preset?.coalesceWaitMs) && preset.coalesceWaitMs >= 1000 && preset.coalesceWaitMs <= 15000, "coalesceWaitMs must be 1000..15000");
  need(isInteger(preset?.stallTimeoutMs) && preset.stallTimeoutMs >= 10000 && preset.stallTimeoutMs <= 60000, "stallTimeoutMs must be 10000..60000");
  need(isInteger(preset?.hardTimeoutMs) && preset.hardTimeoutMs >= (preset?.stallTimeoutMs || 0) && preset.hardTimeoutMs <= 120000, "hardTimeoutMs must be >= stallTimeoutMs and <= 120000");
  need(typeof preset?.harnessPromptTemplate === "string" && preset.harnessPromptTemplate.length >= 100 && preset.harnessPromptTemplate.length <= 16000, "harnessPromptTemplate must be 100..16000 characters");
  return errors;
}

/** `[TBN-Sub] <channelSlug> <YYYY-MM-DD HH:mm>` — 11..120 characters, prefix included. */
export function makeSessionTitle(channelSlug, date = new Date()) {
  const pad = (number) => String(number).padStart(2, "0");
  const stamp = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
  const slug = String(channelSlug || "").slice(0, 80);
  return `${SESSION_TITLE_PREFIX}${slug} ${stamp}`;
}

/** True only for sessions this extension created (contract §2.2: never delete or alter others). */
export const isOwnedSessionTitle = (title) => typeof title === "string" && title.startsWith(SESSION_TITLE_PREFIX);

/** True only for the single persistent reflection session (contract §2.2b, never a [TBN-Sub] one). */
export const isReflectSessionTitle = (title) => typeof title === "string" && title.startsWith(REFLECT_SESSION_TITLE_PREFIX);

/** True only for the dedicated dynamic card-title session (never [TBN-Sub] or [TBN-Reflect]). */
export const isTitleSessionTitle = (title) => typeof title === "string" && title.startsWith(TITLE_SESSION_TITLE_PREFIX);
