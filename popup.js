import { QUALITY_PRESETS, getSaveDir, getSettings, saveSettings } from "./lib/storage.js";

const POLL_INTERVAL_MS = 1000;
const STOP_REASONS = {
  user: "停止ボタン",
  "tab-closed": "タブを閉じたため自動停止",
  "capture-ended": "キャプチャが終了したため自動停止"
};

const $ = (id) => document.getElementById(id);
let activeTab = null;

function sendToBackground(type, payload = {}) {
  return chrome.runtime.sendMessage({ target: "background", type, ...payload });
}

function showMessage(text) {
  $("message").textContent = text || "";
  $("message").hidden = !text;
}

function formatElapsed(seconds) {
  const pad = (value) => String(value).padStart(2, "0");
  return `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}`;
}

function canCapture(tab) {
  return Boolean(tab?.url) && /^(https?|file):/.test(tab.url);
}

async function renderIdle() {
  const settings = await getSettings();
  const dir = await getSaveDir().catch(() => null);
  $("target-title").textContent = activeTab?.title || "(タブを取得できません)";
  $("use-mic").checked = settings.useMic;
  $("summary-dir").textContent = dir ? dir.name : "ダウンロード/TabRecorder（未設定）";
  $("summary-quality").textContent = QUALITY_PRESETS[settings.quality]?.label || settings.quality;
  $("start").disabled = !canCapture(activeTab);
  if (activeTab && !canCapture(activeTab)) showMessage("このページは録画できません（Chromeの内部ページなど）。");
}

function renderLastResult(result) {
  const container = $("last-result");
  container.replaceChildren();
  container.hidden = !result;
  if (!result) return;

  const heading = document.createElement("p");
  heading.textContent = `前回の録画（${formatElapsed(result.durationSec || 0)}・${STOP_REASONS[result.reason] || result.reason}）`;
  const location = document.createElement("p");
  location.className = "muted";
  location.textContent = `保存先: ${result.savedTo}`;
  const list = document.createElement("ul");
  for (const file of result.files || []) {
    const item = document.createElement("li");
    item.textContent = file;
    list.append(item);
  }
  container.append(heading, location, list);

  for (const warning of [result.error, ...(result.warnings || [])].filter(Boolean)) {
    const line = document.createElement("p");
    line.className = "warn";
    line.textContent = warning;
    container.append(line);
  }
}

let renderedPhase = null;

async function render() {
  const response = await sendToBackground("get-state").catch(() => null);
  const state = response?.state || { phase: "idle" };
  for (const phase of ["idle", "starting", "recording", "finalizing"]) $(`view-${phase}`).hidden = state.phase !== phase;

  if (state.phase === "idle" && renderedPhase !== "idle") await renderIdle();
  if (state.phase === "recording") {
    $("elapsed").textContent = formatElapsed(state.elapsedSec || 0);
    $("recording-title").textContent = state.tabTitle || "";
    $("recording-file").textContent = `${state.savedTo} / ${state.fileName}`;
  }
  renderLastResult(state.phase === "idle" ? state.lastResult : null);
  renderedPhase = state.phase;
}

// 保存先フォルダの書き込み権限が切れていれば、ここ（ユーザー操作の直後）で再許可を求める。
async function ensureDirPermission() {
  const dir = await getSaveDir().catch(() => null);
  if (!dir) return;
  if ((await dir.queryPermission({ mode: "readwrite" })) === "granted") return;
  try {
    if ((await dir.requestPermission({ mode: "readwrite" })) === "granted") return;
  } catch {
    // ポップアップから許可を求められない場合は、下のメッセージで設定画面へ案内する
  }
  throw new Error(`保存先「${dir.name}」への書き込みが許可されていません。設定画面で再許可するか、このまま開始するとダウンロードフォルダに保存します。`);
}

async function ensureMicPermission() {
  const status = await navigator.permissions.query({ name: "microphone" });
  if (status.state === "granted") return;
  chrome.runtime.openOptionsPage();
  throw new Error("マイクの使用許可が必要です。開いた設定画面で「マイクを許可」を押してから、もう一度開始してください。");
}

let dirWarningShown = false;

async function start() {
  showMessage("");
  $("start").disabled = true;
  try {
    const useMic = $("use-mic").checked;
    await saveSettings({ useMic });
    if (useMic) await ensureMicPermission();
    try {
      await ensureDirPermission();
    } catch (error) {
      // 1回目は警告を出して止め、2回目の押下ではダウンロードフォルダへの保存で開始する
      if (!dirWarningShown) {
        dirWarningShown = true;
        throw error;
      }
    }
    const response = await sendToBackground("start", { tabId: activeTab.id, tabTitle: activeTab.title, useMic });
    if (!response?.ok) throw new Error(response?.error || "録画を開始できませんでした");
    renderedPhase = null;
    await render();
  } catch (error) {
    showMessage(String(error?.message || error));
  } finally {
    $("start").disabled = !canCapture(activeTab);
  }
}

$("start").addEventListener("click", start);
$("stop").addEventListener("click", async () => {
  $("stop").disabled = true;
  await sendToBackground("stop");
  $("stop").disabled = false;
  await render();
});
$("open-options").addEventListener("click", () => chrome.runtime.openOptionsPage());

[activeTab] = await chrome.tabs.query({ active: true, currentWindow: true });
await render();
setInterval(render, POLL_INTERVAL_MS);
