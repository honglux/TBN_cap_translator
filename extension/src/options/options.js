// Settings page: validates every field through the shared validators and saves to chrome.storage.local.
// "测试连接" asks the service worker, which talks to the host from its own context (no page CORS).
import { DISPLAY_MODE_LABELS, PRESET_LABELS, QUALITY_PRESETS, getPreset } from "../shared/constants.js";
import { configStore } from "../shared/storage.js";
import { pickPortableConfig, sanitizeImportedConfig } from "../shared/validators.js";

const FIELDS = [
  "dshBaseUrl", "dshApiKey", "workspaceId", "activePresetId", "displayMode",
  "subtitleLayoutMode", "subtitleRollupRows",
  "subtitleSizeMode", "subtitleFontScale", "subtitleFontSizePx",
  "subtitleBackdropOpacity", "subtitleLineHeight", "subtitleBottomMarginPct",
  "maxLagSeconds", "overloadSkipSeconds", "minHoldMs", "maxHoldMs", "msPerChar", "idleClearSeconds",
  "sentenceHoldMs", "displayMergeMaxChars", "displayMergeShortThreshold", "reflectIntervalDays",
  "customSystemPrompt",
];
const NUMBER_FIELDS = new Set(["subtitleRollupRows", "subtitleFontScale", "subtitleFontSizePx", "subtitleBackdropOpacity", "subtitleLineHeight",
  "subtitleBottomMarginPct", "maxLagSeconds", "overloadSkipSeconds", "minHoldMs", "maxHoldMs", "msPerChar",
  "idleClearSeconds", "sentenceHoldMs", "displayMergeMaxChars", "displayMergeShortThreshold", "reflectIntervalDays"]);
const BOOL_FIELDS = new Set(["enabled", "strictMinHoldOnTime", "displayMergeEnabled", "sentenceBoundaryEnabled", "channelLabelsEnabled", "selfIterationEnabled"]);

const $ = (id) => document.getElementById(id);

function showStatus(element, text, kind = "") {
  element.hidden = !text;
  element.textContent = text || "";
  element.className = "status" + (kind ? " " + kind : "");
}

function fillForm(config) {
  for (const name of FIELDS) {
    const element = $(name);
    if (!element) continue;
    element.value = config[name] === undefined ? "" : config[name];
  }
  for (const name of BOOL_FIELDS) {
    const element = $(name);
    if (element) element.checked = Boolean(config[name]);
  }
  updateMasterUi(Boolean(config.enabled));
  updateSizeModeHints();
  updateLayoutHints();
  const activeSession = $("activeSession");
  activeSession.textContent = config.activeSessionId ? `当前会话 ${config.activeSessionId}` : "还没有会话（开始播放后自动建立）";
}

function readForm() {
  const values = {};
  for (const name of FIELDS) {
    const element = $(name);
    if (!element) continue;
    values[name] = NUMBER_FIELDS.has(name) ? (element.value === "" ? NaN : Number(element.value)) : element.value;
  }
  for (const name of BOOL_FIELDS) {
    const element = $(name);
    if (element) values[name] = Boolean(element.checked);
  }
  return values;
}

/** Reflect the master service switch state immediately on the top card. */
function updateMasterUi(enabled) {
  const on = Boolean(enabled);
  const checkbox = $("enabled");
  if (checkbox) checkbox.checked = on;
  const section = $("masterSection");
  if (section) section.classList.toggle("off", !on);
  const badge = $("masterBadge");
  if (badge) {
    badge.textContent = on ? "已开启" : "已关闭";
    badge.classList.toggle("off", !on);
  }
}

/** Master toggle saves immediately without waiting for the bottom "保存设置" button. */
async function toggleMasterService() {
  const enabled = Boolean($("enabled").checked);
  updateMasterUi(enabled);
  try {
    const saved = await configStore.save({ enabled });
    updateMasterUi(saved.enabled);
    $("saveState").textContent = (saved.enabled ? "整体服务已开启 " : "整体服务已关闭 ") + new Date().toLocaleTimeString();
    setTimeout(() => {
      $("saveState").textContent = "";
    }, 4000);
  } catch (error) {
    const current = await configStore.load();
    updateMasterUi(current.enabled);
    const validation = $("validation");
    validation.hidden = false;
    validation.textContent = String(error && error.message ? error.message : error);
  }
}

/** Only one of the two size inputs applies; the other is dimmed but keeps its value for later. */
function updateSizeModeHints() {
  const mode = $("subtitleSizeMode");
  if (!mode) return;
  const responsive = mode.value !== "fixed";
  const scale = $("subtitleFontScale");
  const px = $("subtitleFontSizePx");
  if (scale) {
    scale.disabled = !responsive;
    scale.classList.toggle("dim", !responsive);
  }
  if (px) {
    px.disabled = responsive;
    px.classList.toggle("dim", responsive);
  }
}

/** Row count only applies to the roll-up layout; the hold time only when the wait is on. */
function updateLayoutHints() {
  const layout = $("subtitleLayoutMode");
  const rows = $("subtitleRollupRows");
  if (layout && rows) {
    const rollup = layout.value !== "popon";
    rows.disabled = !rollup;
    rows.classList.toggle("dim", !rollup);
  }
  const boundary = $("sentenceBoundaryEnabled");
  const hold = $("sentenceHoldMs");
  if (boundary && hold) {
    const enabled = Boolean(boundary.checked);
    hold.disabled = !enabled;
    hold.classList.toggle("dim", !enabled);
  }
}

function fillPresets(selected) {
  const select = $("activePresetId");
  select.textContent = "";
  for (const preset of QUALITY_PRESETS) {
    const option = document.createElement("option");
    option.value = preset.presetId;
    option.textContent = `${PRESET_LABELS[preset.presetId] || preset.presetId}（思考 ${preset.reasoningEffort}，每批 ${preset.minBatchCues}–${preset.maxBatchCues} 条）`;
    select.appendChild(option);
  }
  select.value = getPreset(selected) ? selected : "balanced-hq";
}

function fillWorkspaces(workspaces, selected) {
  const select = $("workspaceId");
  select.textContent = "";
  if (!workspaces || !workspaces.length) {
    const option = document.createElement("option");
    option.value = "";
    option.textContent = "（工作区列表为空）";
    select.appendChild(option);
    return;
  }
  for (const workspace of workspaces) {
    const option = document.createElement("option");
    option.value = workspace.id;
    option.textContent = `${workspace.name || workspace.title || workspace.id} — ${workspace.path || ""}`;
    select.appendChild(option);
  }
  select.value = selected && workspaces.some((workspace) => workspace.id === selected) ? selected : workspaces[0].id;
  updateWorkspacePath(workspaces);
}

function updateWorkspacePath(workspaces) {
  const chosen = $("workspaceId").value;
  const hit = (workspaces || []).find((workspace) => workspace.id === chosen);
  $("workspacePath").textContent = hit ? hit.path : "";
}

let lastWorkspaces = [];

async function testConnection() {
  const status = $("connectionStatus");
  const values = readForm();
  showStatus(status, "正在连接…");
  const response = await chrome.runtime.sendMessage({
    type: "TEST_DSH_CONNECTION",
    payload: { dshBaseUrl: values.dshBaseUrl, dshApiKey: values.dshApiKey },
  });
  if (!response || !response.ok) {
    showStatus(status, "连接失败：" + ((response && response.errorZh) || "没有响应"), "bad");
    return null;
  }
  lastWorkspaces = response.workspaces || [];
  fillWorkspaces(lastWorkspaces, values.workspaceId);
  const models = (response.models || []).join(", ");
  showStatus(status, `已连接。模型：${models}\n工作区：${lastWorkspaces.length} 个`, "good");
  $("connectionState").textContent = "✔ 已连接";
  return response;
}

async function createWorkspace() {
  const path = $("newWorkspacePath").value.trim();
  if (!path) {
    showStatus($("connectionStatus"), "请填写本机目录", "bad");
    return;
  }
  const values = readForm();
  const response = await chrome.runtime.sendMessage({
    type: "CREATE_TRANSLATION_WORKSPACE",
    payload: { dshBaseUrl: values.dshBaseUrl, dshApiKey: values.dshApiKey, path, name: $("newWorkspaceName").value || "TBN-Translator" },
  });
  if (!response || !response.ok) {
    $("workspaceState").textContent = "注册失败：" + ((response && response.errorZh) || "");
    return;
  }
  $("workspaceState").textContent = "已注册，选择它并保存";
  await testConnection();
  $("workspaceId").value = response.workspaceId;
  updateWorkspacePath(lastWorkspaces);
}

async function save() {
  const values = readForm();
  const validation = $("validation");
  // The form only carries the fields it shows. Save merges them over the stored config, so
  // activeSessionId, enabled and hudVisible (set from the player, not here) survive a save.
  let saved;
  try {
    saved = await configStore.save(values);
  } catch (error) {
    validation.hidden = false;
    validation.textContent = error && error.errors
      ? error.errors.map((item) => item.messageZh).join("；")
      : String(error && error.message ? error.message : error);
    return;
  }
  validation.hidden = true;
  fillForm(saved);
  $("saveState").textContent = "已保存 " + new Date().toLocaleTimeString();
  setTimeout(() => {
    $("saveState").textContent = "";
  }, 4000);
}


// ---------- portable configuration (never the key, the workspace or the session id) ----------

function download(name, text) {
  const blob = new Blob([text], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.style.display = "none";
  document.documentElement.appendChild(link);
  link.click();
  setTimeout(() => {
    link.remove();
    URL.revokeObjectURL(url);
  }, 1000);
}

function setFileState(text, bad = false) {
  const state = $("configFileState");
  if (!state) return;
  state.textContent = text || "";
  state.className = bad ? "status bad" : "saved";
}

async function exportConfig() {
  const config = await configStore.load();
  download("tbn-sub-config.json", JSON.stringify(pickPortableConfig(config), null, 1));
  setFileState("已导出（不含 API Key / 工作区 / 会话 ID）");
  setTimeout(() => setFileState(""), 5000);
}

async function importConfig(file) {
  if (!file) return;
  let raw;
  try {
    raw = JSON.parse(await file.text());
  } catch (error) {
    setFileState("不是有效的 JSON：" + String(error && error.message ? error.message : error), true);
    return;
  }
  const result = sanitizeImportedConfig(raw);
  if (!result.ok) {
    setFileState("导入失败：" + result.errors.map((item) => item.messageZh).join("；"), true);
    return;
  }
  // Merge over the stored config: this profile's key, workspace and session id stay as they are.
  const saved = await configStore.save(result.patch);
  fillPresets(saved.activePresetId);
  fillForm(saved);
  setFileState("已导入 " + Object.keys(result.patch).length + " 项"
    + (result.dropped.length ? "（已忽略 " + result.dropped.length + " 个不可迁移字段）" : ""));
  setTimeout(() => setFileState(""), 6000);
}

// ---------- periodic reflection status & manual trigger ----------

const REFLECT_OUTCOME_LABELS = Object.freeze({
  idle: "未运行",
  running: "运行中",
  updated: "已更新规则",
  "no-change": "无需改动",
  "skipped-empty": "跳过（新记录不足）",
  error: "失败",
});

function formatReflectTime(ms) {
  if (!ms) return "尚未记录";
  try {
    return new Date(ms).toLocaleString();
  } catch {
    return String(ms);
  }
}

function renderReflectStatus(response) {
  const element = $("reflectStatus");
  if (!element) return;
  if (!response || !response.ok) {
    element.textContent = "状态读取失败：" + ((response && response.errorZh) || "无响应");
    return;
  }
  const state = response.state || {};
  const parts = [];
  if (response.running) {
    parts.push("状态：正在后台反思中…");
  } else if (state.lastOutcome === "idle") {
    parts.push("上次反思：尚未执行");
    if (response.nextDueAtMs) parts.push("计划首次反思：" + formatReflectTime(response.nextDueAtMs));
  } else {
    parts.push("上次反思：" + formatReflectTime(state.lastReflectAtMs));
    parts.push("结果：" + (REFLECT_OUTCOME_LABELS[state.lastOutcome] || state.lastOutcome || "—"));
    if (response.nextDueAtMs) parts.push("下次到期：" + formatReflectTime(response.nextDueAtMs));
  }
  parts.push("审阅至 seq " + (state.lastReflectedSeq || 0));
  parts.push("prompt_rules.md " + (state.promptRulesLength || 0) + " 字");
  // The Agent's diagnostic report of the last reflection (workspace-relative), when there is one.
  const reportPath = typeof state.lastReportPath === "string" ? state.lastReportPath.trim() : "";
  if (reportPath) parts.push("诊断报告：" + reportPath);
  let text = parts.join(" ｜ ");
  if (state.lastSummaryZh) text += " ｜ " + state.lastSummaryZh;
  if (Array.isArray(state.lastUpdatedFiles) && state.lastUpdatedFiles.length) {
    text += " ｜ 更新文件：" + state.lastUpdatedFiles.join("、");
  }
  element.textContent = text;
}

async function refreshReflectionStatus() {
  try {
    const response = await chrome.runtime.sendMessage({ type: "GET_REFLECTION_STATUS", payload: {} });
    renderReflectStatus(response);
  } catch (error) {
    renderReflectStatus({ ok: false, errorZh: String(error && error.message ? error.message : error) });
  }
}

async function runReflectionNow() {
  const element = $("reflectStatus");
  const button = $("runReflectionNow");
  if (button) button.disabled = true;
  if (element) element.textContent = "正在反思（可能需要几分钟）…";
  try {
    const response = await chrome.runtime.sendMessage({ type: "RUN_REFLECTION_NOW", payload: { force: true } });
    await refreshReflectionStatus();
    if (response && response.running && element) {
      element.textContent = "后台正在反思中，请稍候…";
    } else if (response && !response.ok && response.errorZh && element) {
      element.textContent = "反思未完成：" + response.errorZh;
    }
  } catch (error) {
    if (element) element.textContent = "反思请求失败：" + String(error && error.message ? error.message : error);
  } finally {
    if (button) button.disabled = false;
  }
}

async function main() {
  const config = await configStore.load();
  fillPresets(config.activePresetId);
  fillForm(config);

  $("testConnection").addEventListener("click", () => testConnection());
  $("createWorkspace").addEventListener("click", () => createWorkspace());
  $("save").addEventListener("click", () => save());
  $("revealKey").addEventListener("click", () => {
    const key = $("dshApiKey");
    key.type = key.type === "password" ? "text" : "password";
    $("revealKey").textContent = key.type === "password" ? "显示" : "隐藏";
  });
  $("resetPrompt").addEventListener("click", () => {
    $("customSystemPrompt").value = "";
    $("promptState").textContent = "已恢复（保存后生效）";
  });
  $("loadDefaultPrompt").addEventListener("click", () => {
    const preset = getPreset($("activePresetId").value);
    if (!preset) return;
    $("customSystemPrompt").value = preset.harnessPromptTemplate;
    $("promptState").textContent = "已载入「" + (PRESET_LABELS[preset.presetId] || preset.presetId) + "」内置提示词（保存后生效）";
  });
  $("runReflectionNow").addEventListener("click", () => runReflectionNow());
  $("workspaceId").addEventListener("change", () => updateWorkspacePath(lastWorkspaces));
  $("enabled").addEventListener("change", () => toggleMasterService());
  $("subtitleSizeMode").addEventListener("change", () => updateSizeModeHints());
  $("subtitleLayoutMode").addEventListener("change", () => updateLayoutHints());
  $("sentenceBoundaryEnabled").addEventListener("change", () => updateLayoutHints());
  configStore.onChanged((updated) => {
    // Keep the master switch and session label in sync if toggled from a player tab (Alt+Shift+T).
    updateMasterUi(updated.enabled);
    const activeSession = $("activeSession");
    if (activeSession) {
      activeSession.textContent = updated.activeSessionId
        ? `当前会话 ${updated.activeSessionId}`
        : "还没有会话（开始播放后自动建立）";
    }
  });
  $("exportConfig").addEventListener("click", () => exportConfig().catch((error) => {
    setFileState("导出失败：" + String(error && error.message ? error.message : error), true);
  }));
  $("importConfig").addEventListener("click", () => $("importConfigFile").click());
  $("importConfigFile").addEventListener("change", (event) => {
    const file = event.target.files && event.target.files[0];
    importConfig(file)
      .catch((error) => {
        setFileState("导入失败：" + String(error && error.message ? error.message : error), true);
      })
      .finally(() => {
        event.target.value = ""; // the same file can be picked again
      });
  });
  $("activePresetId").addEventListener("change", () => {
    const preset = getPreset($("activePresetId").value);
    if (preset) $("promptState").textContent = `内置提示词：${PRESET_LABELS[preset.presetId] || preset.presetId}`;
  });

  // A saved API key is enough to list workspaces without pressing "测试连接" again.
  if (config.dshApiKey) testConnection().catch(() => {});
  refreshReflectionStatus().catch(() => {});
}

main().catch((error) => console.error("[TBN-Sub] 设置页出错", error));
