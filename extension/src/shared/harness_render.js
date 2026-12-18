// Turns the verbatim Head Prompt templates (harness_prompts.js) into what a session receives.
// tools/bench/harness_prompts.py mirrors every function here for the offline benchmark runner;
// tools/bench/run_probes.py checks that both produce byte-identical text.
import {
  BIBLE_FRAGMENT,
  E1C_MEMORY_BULLET,
  FAST_DIRECT_SECTION,
  HEAD_PROMPT_V1,
  NO_BIBLE_WORKSPACE_SECTION,
  QUALITY_FIRST_THINKING_SECTION,
} from "./harness_prompts.js";

/** Prompt variants of contracts/ndjson-translation-protocol.md §2–§3. */
export const PROMPT_VARIANTS = Object.freeze({
  "balanced-hq": "balanced", // §2, two-track thinking
  "max-quality-test": "max-quality", // §3.1
  "low-latency": "low-latency", // §3.3
  "e1-c": "e1c", // §3.2, benchmark only
});

const HEADING = Object.freeze({
  thinking: "# 双轨思考约束（严格控时）",
  qualityThinking: "# 质量优先思考规范",
  fastThinking: "# 极速直译约束",
  workspace: "# 本地工作区与工具使用纪律（只读、零废步）",
  workspaceNoBible: "# 本地工作区与工具使用纪律（只读、当前无本地圣经库模式）",
  rules: "# 翻译与一致性规范",
});

const TAIL_RULE = Object.freeze({
  "balanced-hq": "快轨≤15字思考",
  "max-quality-test": "质量优先核查",
  "low-latency": "极速直译免工具",
});

/** Split a Head Prompt into its `# ` sections (heading line + body lines), blank separators dropped. */
export function splitSections(text) {
  const sections = [];
  for (const line of text.replace(/\r\n/g, "\n").split("\n")) {
    if (line.startsWith("# ") || sections.length === 0) {
      sections.push([]);
    }
    if (line.trim() === "") continue;
    sections[sections.length - 1].push(line);
  }
  return sections;
}

const joinSections = (sections) => sections.map((lines) => lines.join("\n")).join("\n\n");

const hasSection = (text, heading) => splitSections(text).some((lines) => lines[0] === heading);

/** Replace the whole section whose first line is `heading` by `replacement` (heading included). */
export function replaceSection(text, heading, replacement) {
  const sections = splitSections(text);
  const hit = sections.findIndex((lines) => lines[0] === heading);
  if (hit < 0) throw new Error("section not found: " + heading);
  if (replacement === null) sections.splice(hit, 1);
  else sections[hit] = replacement.replace(/\r\n/g, "\n").split("\n");
  return joinSections(sections);
}

/** Append `bullet` as the last line of the section that starts with `heading`. */
function appendToSection(text, heading, bullet) {
  const sections = splitSections(text);
  const hit = sections.findIndex((lines) => lines[0] === heading);
  if (hit < 0) throw new Error("section not found: " + heading);
  sections[hit].push(bullet);
  return joinSections(sections);
}

/** The Head Prompt template of one preset, still carrying the `{{WORKSPACE_PATH}}` placeholders. */
export function buildPresetTemplate(variant) {
  switch (variant) {
    case "balanced":
      return HEAD_PROMPT_V1;
    case "max-quality": // §3.1: the two-track section gives way to quality-first thinking
      return replaceSection(HEAD_PROMPT_V1, HEADING.thinking, QUALITY_FIRST_THINKING_SECTION);
    case "e1c": // §3.2: §2 plus one memory bullet
      return appendToSection(HEAD_PROMPT_V1, HEADING.rules, E1C_MEMORY_BULLET.replace(/\n+$/, ""));
    case "low-latency": // §3.3: one section stands in for both thinking and workspace discipline
      return replaceSection(replaceSection(HEAD_PROMPT_V1, HEADING.workspace, null), HEADING.thinking, FAST_DIRECT_SECTION);
    default:
      throw new Error("unknown prompt variant: " + variant);
  }
}

const stripTrailingSeparator = (path) => path.replace(/[\\/]+$/, "");

/**
 * The final system prompt of a session.
 * `workspacePath` is the absolute local path of the DSH translation workspace as the host reports it;
 * `bibleAvailable` says whether `<workspace>/bible/cnvs_en/` holds the CNVS files (§2.1 otherwise).
 */
export function renderHarnessPrompt(template, { workspacePath, bibleAvailable }) {
  let text = template.replace(/\r\n/g, "\n");
  if (!bibleAvailable && hasSection(text, HEADING.workspace)) { // low-latency names no file at all
    text = replaceSection(text, HEADING.workspace, NO_BIBLE_WORKSPACE_SECTION);
    text = text.split(BIBLE_FRAGMENT).join(""); // §3.1 names the Bible directory "if it exists": it does not
  }
  if (!text.includes("{{WORKSPACE_PATH}}")) return text; // low-latency names no file
  if (!workspacePath || !stripTrailingSeparator(workspacePath)) throw new Error("WORKSPACE_PATH_UNRESOLVED");
  return text.split("{{WORKSPACE_PATH}}").join(stripTrailingSeparator(workspacePath));
}

/** The 1-line reminder that opens every batch prompt (contract §4). */
export function tailReminder(presetId, batchId) {
  return `[BATCH ${batchId} | ${TAIL_RULE[presetId] || "仅按会话规则翻译"} | 仅输出NDJSON]`;
}

/** One caption as the model reads it: rows of a two-line caption are joined with one space. */
export function formatCueLine(cue) {
  const text = cue.rawText.split(/\r?\n/).map((row) => row.trim()).filter(Boolean).join(" ");
  return `${cue.cueId} | ${text}`;
}

/** `Rom 4:19 | <English> | <CNVS>` — one line per pre-matched explicit citation. */
export function formatScriptureHint(hint) {
  return `${hint.reference} | ${hint.english} | ${hint.cnvs}`;
}

/** The complete user prompt of one translation batch (contract §4). */
export function buildBatchPrompt({ presetId, batchId, cues, scriptureHints = [] }) {
  const lines = [tailReminder(presetId, batchId)];
  if (scriptureHints.length) {
    lines.push("[SCRIPTURE_HINTS]", ...scriptureHints.map(formatScriptureHint), "[/SCRIPTURE_HINTS]");
  }
  lines.push("[CUES]", ...cues.map(formatCueLine), "[/CUES]");
  return lines.join("\n");
}
