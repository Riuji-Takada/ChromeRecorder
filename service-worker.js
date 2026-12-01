import { getSettings } from "./lib/storage.js";

const OFFSCREEN_URL = "offscreen.html";
const OFFSCREEN_READY_TIMEOUT_MS = 10_000;

// phase: idle | starting | recording | finalizing
let stateCache = null;
const offscreenReadyResolvers = [];
const activeDownloads = new Set();

async function loadState() {
  if (!stateCache) {
    const { state } = await chrome.storage.session.get("state");
    stateCache = state || { phase: "idle" };
  }
  return stateCache;
}

async function updateState(patch) {
  await loadState();
  stateCache = { ...stateCache, ...patch };
  await chrome.storage.session.set({ state: stateCache });
  updateBadge(stateCache);
  return stateCache;
}

async function resetState(extra = {}) {
  const { lastResult } = await loadState();
  stateCache = { phase: "idle", lastResult, ...extra };
  await chrome.storage.session.set({ state: stateCache });
  updateBadge(stateCache);
}

function formatBadgeTime(elapsedSec) {
  const minutes = Math.floor((elapsedSec || 0) / 60);
  if (minutes < 1) return "REC";
  if (minutes < 60) return `${minutes}m`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}`;
}

function updateBadge(state) {
  const badges = {
    starting: { text: "…", color: "#5f6368" },
    recording: { text: formatBadgeTime(state.elapsedSec), color: "#d93025" },
    finalizing: { text: "保存", color: "#e37400" }
  };
  const badge = badges[state.phase] || { text: "", color: "#5f6368" };
  chrome.action.setBadgeText({ text: badge.text });
  chrome.action.setBadgeBackgroundColor({ color: badge.color });
}

async function hasOffscreen() {
  const contexts = await chrome.runtime.getContexts({ contextTypes: ["OFFSCREEN_DOCUMENT"] });
  return contexts.length > 0;
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  const ready = new Promise((resolve, reject) => {
    offscreenReadyResolvers.push(resolve);
    setTimeout(() => reject(new Error("録画用ドキュメントの起動がタイムアウトしました")), OFFSCREEN_READY_TIMEOUT_MS);
  });
  await chrome.offscreen.createDocument({
    url: OFFSCREEN_URL,
    // AUDIO_PLAYBACKは無音が30秒続くと閉じられるため含めない（USER_MEDIAだけで再出力できる）
    reasons: ["USER_MEDIA"],
    justification: "タブの録画のため"
  });
  await ready;
}

async function closeOffscreen() {
  if (await hasOffscreen()) await chrome.offscreen.closeDocument().catch(() => undefined);
}

async function closeOffscreenIfDone() {
  const state = await loadState();
  if (state.phase === "idle" && activeDownloads.size === 0) await closeOffscreen();
}

function sendToOffscreen(type, payload = {}) {
  return chrome.runtime.sendMessage({ target: "offscreen", type, ...payload });
}

async function startRecording({ tabId, tabTitle, useMic }) {
  const state = await loadState();
  if (state.phase !== "idle") throw new Error("録画中または保存中です");

  const settings = await getSettings();
  await updateState({ phase: "starting", error: null });
  try {
    const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
    await ensureOffscreen();
    const response = await sendToOffscreen("start", {
      streamId,
      useMic,
      quality: settings.quality,
      tabTitle
    });
    if (!response?.ok) throw new Error(response?.error || "録画を開始できませんでした");
    await updateState({
      phase: "recording",
      tabId,
      tabTitle,
      useMic,
      quality: settings.quality,
      startedAt: Date.now(),
      elapsedSec: 0,
      fileName: response.fileName,
      savedTo: response.savedTo
    });
    return {};
  } catch (error) {
    await resetState();
    await closeOffscreen();
    throw error;
  }
}

async function requestStop(reason) {
  const state = await loadState();
  if (state.phase !== "recording") return {};
  await updateState({ phase: "finalizing" });
  await sendToOffscreen("stop", { reason });
  return {};
}

async function startDownload({ url, filename }) {
  const downloadId = await chrome.downloads.download({ url, filename, conflictAction: "uniquify", saveAs: false });
  activeDownloads.add(downloadId);
  return { downloadId };
}

async function onFinished(result) {
  await resetState({ lastResult: result });
  await closeOffscreenIfDone();
  return {};
}

const HANDLERS = {
  "offscreen-ready": () => {
    offscreenReadyResolvers.splice(0).forEach((resolve) => resolve());
    return {};
  },
  "get-state": async () => ({ state: await loadState() }),
  start: (message) => startRecording(message),
  stop: () => requestStop("user"),
  // タブ側でキャプチャが終了した場合など、録画用ドキュメントが自分で停止を始めたときの通知
  stopping: async () => {
    const state = await loadState();
    if (state.phase === "recording") await updateState({ phase: "finalizing" });
    return {};
  },
  tick: async (message) => {
    const state = await loadState();
    if (state.phase === "recording" || state.phase === "finalizing") {
      await updateState({ elapsedSec: message.elapsedSec });
    }
    return {};
  },
  download: (message) => startDownload(message),
  finished: (message) => onFinished(message.result)
};

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.target !== "background") return undefined;
  const handler = HANDLERS[message.type];
  if (!handler) return undefined;
  Promise.resolve()
    .then(() => handler(message))
    .then(
      (result) => sendResponse({ ok: true, ...result }),
      (error) => sendResponse({ ok: false, error: String(error?.message || error) })
    );
  return true;
});

chrome.tabs.onRemoved.addListener(async (tabId) => {
  const state = await loadState();
  if (state.phase === "recording" && state.tabId === tabId) await requestStop("tab-closed");
});

chrome.downloads.onChanged.addListener((delta) => {
  if (!activeDownloads.has(delta.id) || !delta.state || delta.state.current === "in_progress") return;
  activeDownloads.delete(delta.id);
  closeOffscreenIfDone();
});

// ブラウザ再起動などで録画用ドキュメントが失われていたら、状態を初期化する。
(async () => {
  const state = await loadState();
  if (state.phase !== "idle" && !(await hasOffscreen())) await resetState();
  else updateBadge(state);
})();
