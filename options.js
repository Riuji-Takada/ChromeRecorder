import { QUALITY_PRESETS, clearSaveDir, getSaveDir, getSettings, saveSettings, setSaveDir } from "./lib/storage.js";

const $ = (id) => document.getElementById(id);

function showMessage(text) {
  $("message").textContent = text || "";
  $("message").hidden = !text;
}

function renderRadios(containerId, name, choices, current) {
  const container = $(containerId);
  container.replaceChildren();
  for (const [value, label] of Object.entries(choices)) {
    const input = document.createElement("input");
    input.type = "radio";
    input.name = name;
    input.value = value;
    input.checked = value === current;
    input.addEventListener("change", () => saveSettings({ [name]: value }));
    const wrapper = document.createElement("label");
    wrapper.append(input, label);
    container.append(wrapper);
  }
}

async function renderDir() {
  const dir = await getSaveDir().catch(() => null);
  const permission = dir ? await dir.queryPermission({ mode: "readwrite" }) : null;
  $("dir-name").textContent = dir ? dir.name : "未設定（ダウンロード/TabRecorder に保存）";
  $("dir-permission").textContent = !dir ? "" : permission === "granted" ? "書き込み可" : "要再許可";
  $("dir-permission").className = `badge ${permission === "granted" ? "ok" : "warn"}`;
  $("grant-dir").hidden = !dir || permission === "granted";
  $("clear-dir").hidden = !dir;
}

async function renderMic() {
  const status = await navigator.permissions.query({ name: "microphone" });
  const labels = { granted: "許可済み", denied: "ブロック中（アドレスバー左のアイコンから許可してください）", prompt: "未許可" };
  $("mic-state").textContent = labels[status.state] || status.state;
  $("grant-mic").hidden = status.state === "granted";
  status.onchange = renderMic;
}

$("choose-dir").addEventListener("click", async () => {
  showMessage("");
  try {
    const dir = await window.showDirectoryPicker({ id: "tab-recorder", mode: "readwrite", startIn: "videos" });
    await setSaveDir(dir);
  } catch (error) {
    if (error?.name !== "AbortError") showMessage(`フォルダを設定できませんでした: ${error?.message || error}`);
  }
  await renderDir();
});

$("grant-dir").addEventListener("click", async () => {
  const dir = await getSaveDir();
  await dir?.requestPermission({ mode: "readwrite" }).catch((error) => showMessage(String(error?.message || error)));
  await renderDir();
});

$("clear-dir").addEventListener("click", async () => {
  await clearSaveDir();
  await renderDir();
});

$("grant-mic").addEventListener("click", async () => {
  showMessage("");
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((track) => track.stop());
  } catch (error) {
    showMessage(`マイクを許可できませんでした: ${error?.message || error}`);
  }
  await renderMic();
});

const settings = await getSettings();
renderRadios("quality-options", "quality", Object.fromEntries(Object.entries(QUALITY_PRESETS).map(([key, preset]) => [key, preset.label])), settings.quality);
await renderDir();
await renderMic();
