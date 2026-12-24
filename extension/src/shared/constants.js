// Defaults, shortcuts and the built-in quality presets of the TBN+ live subtitle translator.
// Nothing here is user-specific: no credentials, no local paths (those live in chrome.storage.local
// and in the DSH host). The Head Prompt templates come verbatim from harness_prompts.js.
import { buildPresetTemplate } from "./harness_render.js";

/** Only this model is used in v1. */
export const MODEL_ID = "deepseek-flash";

/** Reasoning efforts the host offers for it (verified against GET /models, Probe P5). */
export const REASONING_EFFORTS = Object.freeze(["off", "low", "high", "max"]);

export const BIBLE_LOOKUP_MODES = Object.freeze(["agent-only", "hybrid", "none"]);

export const DEFAULT_DSH_BASE_URL = "http://127.0.0.1:31800/api/v1";
export const DEFAULT_WORKSPACE_TITLE = "TBN-Translator";

/** Every session the extension owns carries this title prefix (contract §2.2). */
export const SESSION_TITLE_PREFIX = "[TBN-Sub] ";

/** The single persistent reflection session has its own prefix (contract §2.2b). */
export const REFLECT_SESSION_TITLE_PREFIX = "[TBN-Reflect] ";
export const REFLECT_DEFAULT_TITLE = "[TBN-Reflect] TBN-Translator";

/** Dedicated dynamic card-title translation session (contract title-translation.md §1). */
export const TITLE_SESSION_TITLE_PREFIX = "[TBN-Title] ";
export const TITLE_DEFAULT_TITLE = "[TBN-Title] TBN-Translator";

export const DISPLAY_MODES = Object.freeze(["zh-only", "bilingual", "en-only"]);
export const DISPLAY_MODE_LABELS = Object.freeze({
  "zh-only": "纯中文",
  bilingual: "中英双语",
  "en-only": "原英文",
});

/** How the subtitle size is chosen: by player height (responsive) or a fixed pixel size. */
export const SUBTITLE_SIZE_MODES = Object.freeze(["responsive", "fixed"]);

/** How subtitles are laid out: a bottom-anchored scrolling stack, or one block replaced at a time. */
export const SUBTITLE_LAYOUT_MODES = Object.freeze(["rollup", "popon"]);

/** Settings that only ever live in this browser profile: never exported, imported or shared. */
export const NON_PORTABLE_CONFIG_KEYS = Object.freeze(["dshApiKey", "activeSessionId", "workspaceId", "reflectSessionId", "titleSessionId"]);

/** ExtensionConfig defaults (data-model.md §6). */
export const DEFAULT_CONFIG = Object.freeze({
  enabled: true,
  dshBaseUrl: DEFAULT_DSH_BASE_URL,
  dshApiKey: "",
  workspaceId: "",
  activePresetId: "balanced-hq",
  displayMode: "zh-only",
  hudVisible: false,
  activeSessionId: "",
  selfIterationEnabled: true,
  reflectIntervalDays: 7,
  reflectSessionId: "",
  titleSessionId: "",
  maxLagSeconds: 45,
  overloadSkipSeconds: 60,
  minHoldMs: 2000,
  maxHoldMs: 5500,
  msPerChar: 150,
  idleClearSeconds: 7,
  strictMinHoldOnTime: true,
  displayMergeEnabled: true,
  displayMergeMaxChars: 38,
  displayMergeShortThreshold: 10,
  subtitleLayoutMode: "rollup",
  subtitleRollupRows: 2,
  sentenceBoundaryEnabled: true,
  sentenceHoldMs: 2500,
  channelLabelsEnabled: true,
  subtitleSizeMode: "responsive",
  subtitleFontScale: 1.0,
  subtitleFontSizePx: 26,
  subtitleBackdropOpacity: 0.68,
  subtitleLineHeight: 1.4,
  subtitleBottomMarginPct: 8,
  customSystemPrompt: "",
});

/**
 * Built-in presets. The numbers are the v1 starting values; they are re-locked from the E0–E4
 * benchmark (docs/experiments/benchmark-summary.md) without changing the shape.
 * Verified reasoning efforts are off / low / high / max — "medium" does not exist on this host.
 */
export const QUALITY_PRESETS = Object.freeze([
  Object.freeze({
    presetId: "balanced-hq",
    label: "均衡高质量（默认）",
    model: MODEL_ID,
    reasoningEffort: "low", // thinking on, held on a short leash by the two-track Head Prompt
    bibleLookupMode: "agent-only",
    minBatchCues: 3,
    maxBatchCues: 15,
    coalesceWaitMs: 6400, // two 3.2 s broadcast segments
    stallTimeoutMs: 25000,
    hardTimeoutMs: 60000,
    harnessPromptTemplate: buildPresetTemplate("balanced"),
  }),
  Object.freeze({
    presetId: "max-quality-test",
    label: "极致质量（测试）",
    model: MODEL_ID,
    reasoningEffort: "max",
    bibleLookupMode: "agent-only",
    minBatchCues: 3,
    maxBatchCues: 15,
    coalesceWaitMs: 6400,
    stallTimeoutMs: 30000,
    hardTimeoutMs: 90000,
    harnessPromptTemplate: buildPresetTemplate("max-quality"),
  }),
  Object.freeze({
    presetId: "low-latency",
    label: "低延迟流畅",
    model: MODEL_ID,
    reasoningEffort: "off",
    bibleLookupMode: "hybrid", // explicit citations are resolved before the turn; no tool calls
    minBatchCues: 2,
    maxBatchCues: 12,
    coalesceWaitMs: 3200, // one broadcast segment
    stallTimeoutMs: 15000,
    hardTimeoutMs: 30000,
    harnessPromptTemplate: buildPresetTemplate("low-latency"),
  }),
]);

export const getPreset = (presetId) => QUALITY_PRESETS.find((preset) => preset.presetId === presetId) || null;

/** Short names for the settings page and the HUD. */
export const PRESET_LABELS = Object.freeze({
  "balanced-hq": "均衡高质量",
  "max-quality-test": "极致质量（测试）",
  "low-latency": "低延迟流畅",
});

/**
 * In-player shortcuts. Native player keys (Space, F, M, C, arrows) stay untouched: every shortcut
 * here needs Alt+Shift. They are handled by the content script itself, because the browser only
 * lets an extension register four suggested keys through its commands API.
 */
export const SHORTCUTS = Object.freeze([
  Object.freeze({ action: "toggle-translation", code: "KeyT", keys: "Alt+Shift+T", label: "开关翻译" }),
  Object.freeze({ action: "cycle-display-mode", code: "KeyM", keys: "Alt+Shift+M", label: "切换显示模式" }),
  Object.freeze({ action: "toggle-hud", code: "KeyH", keys: "Alt+Shift+H", label: "调试面板" }),
  Object.freeze({ action: "compact-context", code: "KeyC", keys: "Alt+Shift+C", label: "压缩上下文" }),
]);

/** True for the Alt+Shift+<letter> keystroke of a shortcut. */
export function shortcutAction(event) {
  if (!event.altKey || !event.shiftKey || event.ctrlKey || event.metaKey || event.repeat || event.isComposing) return null;
  const hit = SHORTCUTS.find((shortcut) => shortcut.code === event.code);
  return hit ? hit.action : null;
}

// ---- Timing that is not a user setting ----

/** How often the lowest rendition's playlist is polled. */
export const PLAYLIST_POLL_MS = 500;
/** Recent stream cues kept for matching on-screen captions after seeks and jumps. */
export const RECENT_CUE_CACHE = 240;
/** On-screen caption matching window (as in tools/lead_probe.py). */
export const ANCHOR_REACH = 8;
/** How many earlier cues a replayed on-screen caption may match after a jump back. */
export const ANCHOR_LOOK_BACK = 60;
/** Behind the picture by more than this, cues drain at the floor hold until the queue has caught up. */
export const CATCH_UP_START_MS = 6000;
/** How long a cue whose English caption never matched waits before it is shown anyway. */
export const ANCHOR_WAIT_MS = 8000;
/** A cue that replaces another one sooner than this would flash: keep the floor. */
export const MIN_FLASH_MS = 400;
/** A cue shown within this margin of its on-screen caption counts as on time. */
export const ON_TIME_WINDOW_MS = 2500;
/** Delayed cues behind this many waiting cues are shown at the floor hold time. */
export const CATCH_UP_DEPTH = 4;
/** Telemetry records kept in memory for the HUD export. */
export const TELEMETRY_RING_SIZE = 3000;
/** Interval of the DSH health check while a channel is attached. */
export const HEALTH_CHECK_MS = 25000;

/**
 * The 66 Bible books: USFM-style code, English and Chinese names, chapter count, and the spoken
 * forms an explicit citation may use ("Romans 8:28", "Rom 8", "First Corinthians 13:4").
 * Order and numbering are those of the per-book files in workspace/bible/cnvs_en/.
 */
export const BIBLE_BOOKS = Object.freeze([
  ["Gen", "Genesis", "创世记", 50, ["Genesis", "Gen", "Ge"]],
  ["Exo", "Exodus", "出埃及记", 40, ["Exodus", "Exo", "Ex"]],
  ["Lev", "Leviticus", "利未记", 27, ["Leviticus", "Lev", "Le"]],
  ["Num", "Numbers", "民数记", 36, ["Numbers", "Num", "Nu"]],
  ["Deu", "Deuteronomy", "申命记", 34, ["Deuteronomy", "Deut", "Deu", "Dt"]],
  ["Jos", "Joshua", "约书亚记", 24, ["Joshua", "Josh", "Jos"]],
  ["Jdg", "Judges", "士师记", 21, ["Judges", "Judg", "Jdg"]],
  ["Rut", "Ruth", "路得记", 4, ["Ruth", "Rut", "Ru"]],
  ["1Sa", "1 Samuel", "撒母耳记上", 31, ["Samuel", "Sam", "Sa"]],
  ["2Sa", "2 Samuel", "撒母耳记下", 24, ["Samuel", "Sam", "Sa"]],
  ["1Ki", "1 Kings", "列王纪上", 22, ["Kings", "Kgs", "Ki"]],
  ["2Ki", "2 Kings", "列王纪下", 25, ["Kings", "Kgs", "Ki"]],
  ["1Ch", "1 Chronicles", "历代志上", 29, ["Chronicles", "Chron", "Chr"]],
  ["2Ch", "2 Chronicles", "历代志下", 36, ["Chronicles", "Chron", "Chr"]],
  ["Ezr", "Ezra", "以斯拉记", 10, ["Ezra", "Ezr"]],
  ["Neh", "Nehemiah", "尼希米记", 13, ["Nehemiah", "Neh", "Ne"]],
  ["Est", "Esther", "以斯帖记", 10, ["Esther", "Est", "Es"]],
  ["Job", "Job", "约伯记", 42, ["Job", "Jb"]],
  ["Psa", "Psalms", "诗篇", 150, ["Psalms", "Psalm", "Psm", "Ps", "Psa"]],
  ["Pro", "Proverbs", "箴言", 31, ["Proverbs", "Prov", "Pr", "Pro"]],
  ["Ecc", "Ecclesiastes", "传道书", 12, ["Ecclesiastes", "Eccl", "Ecc", "Ec"]],
  ["Sng", "Song of Solomon", "雅歌", 8, ["Song of Solomon", "Song of Songs", "Song", "SOS", "Sng"]],
  ["Isa", "Isaiah", "以赛亚书", 66, ["Isaiah", "Isa", "Is"]],
  ["Jer", "Jeremiah", "耶利米书", 52, ["Jeremiah", "Jer", "Je"]],
  ["Lam", "Lamentations", "耶利米哀歌", 5, ["Lamentations", "Lam", "La"]],
  ["Ezk", "Ezekiel", "以西结书", 48, ["Ezekiel", "Ezek", "Ezk"]],
  ["Dan", "Daniel", "但以理书", 12, ["Daniel", "Dan", "Da"]],
  ["Hos", "Hosea", "何西阿书", 14, ["Hosea", "Hos", "Ho"]],
  ["Jol", "Joel", "约珥书", 3, ["Joel", "Joe", "Jl"]],
  ["Amo", "Amos", "阿摩司书", 9, ["Amos", "Am"]],
  ["Oba", "Obadiah", "俄巴底亚书", 1, ["Obadiah", "Obad", "Ob"]],
  ["Jnh", "Jonah", "约拿书", 4, ["Jonah", "Jnh", "Jon"]],
  ["Mic", "Micah", "弥迦书", 7, ["Micah", "Mic"]],
  ["Nam", "Nahum", "那鸿书", 3, ["Nahum", "Nam", "Na"]],
  ["Hab", "Habakkuk", "哈巴谷书", 3, ["Habakkuk", "Hab"]],
  ["Zep", "Zephaniah", "西番雅书", 3, ["Zephaniah", "Zeph", "Zep"]],
  ["Hag", "Haggai", "哈该书", 2, ["Haggai", "Hag"]],
  ["Zec", "Zechariah", "撒迦利亚书", 14, ["Zechariah", "Zech", "Zec"]],
  ["Mal", "Malachi", "玛拉基书", 4, ["Malachi", "Mal"]],
  ["Mat", "Matthew", "马太福音", 28, ["Matthew", "Matt", "Mat", "Mt"]],
  ["Mrk", "Mark", "马可福音", 16, ["Mark", "Mrk", "Mk"]],
  ["Luk", "Luke", "路加福音", 24, ["Luke", "Luk", "Lk"]],
  ["Jhn", "John", "约翰福音", 21, ["John", "Jhn", "Jn"]],
  ["Act", "Acts", "使徒行传", 28, ["Acts", "Act"]],
  ["Rom", "Romans", "罗马书", 16, ["Romans", "Rom", "Ro"]],
  ["1Co", "1 Corinthians", "哥林多前书", 16, ["Corinthians", "Cor", "Co"]],
  ["2Co", "2 Corinthians", "哥林多后书", 13, ["Corinthians", "Cor", "Co"]],
  ["Gal", "Galatians", "加拉太书", 6, ["Galatians", "Gal"]],
  ["Eph", "Ephesians", "以弗所书", 6, ["Ephesians", "Eph"]],
  ["Php", "Philippians", "腓立比书", 4, ["Philippians", "Phil", "Php"]],
  ["Col", "Colossians", "歌罗西书", 4, ["Colossians", "Col"]],
  ["1Th", "1 Thessalonians", "帖撒罗尼迦前书", 5, ["Thessalonians", "Thess", "Th"]],
  ["2Th", "2 Thessalonians", "帖撒罗尼迦后书", 3, ["Thessalonians", "Thess", "Th"]],
  ["1Ti", "1 Timothy", "提摩太前书", 6, ["Timothy", "Tim", "Ti"]],
  ["2Ti", "2 Timothy", "提摩太后书", 4, ["Timothy", "Tim", "Ti"]],
  ["Tit", "Titus", "提多书", 3, ["Titus", "Tit"]],
  ["Phm", "Philemon", "腓利门书", 1, ["Philemon", "Philem", "Phm"]],
  ["Heb", "Hebrews", "希伯来书", 13, ["Hebrews", "Heb"]],
  ["Jas", "James", "雅各书", 5, ["James", "Jas", "Jam"]],
  ["1Pe", "1 Peter", "彼得前书", 5, ["Peter", "Pet", "Pe"]],
  ["2Pe", "2 Peter", "彼得后书", 3, ["Peter", "Pet", "Pe"]],
  ["1Jn", "1 John", "约翰一书", 5, ["John", "Jn"]],
  ["2Jn", "2 John", "约翰二书", 1, ["John", "Jn"]],
  ["3Jn", "3 John", "约翰三书", 1, ["John", "Jn"]],
  ["Jud", "Jude", "犹大书", 1, ["Jude", "Jud"]],
  ["Rev", "Revelation", "启示录", 22, ["Revelation", "Revelations", "Rev"]],
].map(([code, en, zh, chapters, aliases], index) => Object.freeze({
  code, en, zh, chapters, aliases,
  number: index + 1,
  numbered: /^[123]/.test(code) ? Number(code[0]) : 0,
  file: String(index + 1).padStart(2, "0") + "_" + code.toUpperCase() + "_" + en.replace(/\s+/g, "") + "_" + zh + ".txt",
})));
