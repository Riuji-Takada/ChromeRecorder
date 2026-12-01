import { patchMp4Duration } from "./lib/mp4-duration.js";
import { QUALITY_PRESETS, getSaveDir } from "./lib/storage.js";

const DOWNLOAD_SUBDIR = "TabRecorder";
const TIMESLICE_MS = 5000;
// 長さを書き換えるために保持するファイル先頭（ftyp + moov）の大きさ
const HEADER_BYTES = 64 * 1024;
const AUDIO_BITS_PER_SECOND = 128_000;
const FORMATS = [
  { mimeType: "video/mp4;codecs=avc1.640028,mp4a.40.2", extension: "mp4" },
  { mimeType: "video/mp4;codecs=avc1,mp4a.40.2", extension: "mp4" },
  { mimeType: "video/mp4", extension: "mp4" },
  { mimeType: "video/webm;codecs=vp9,opus", extension: "webm" },
  { mimeType: "video/webm", extension: "webm" }
];

let session = null;

function notify(type, payload = {}) {
  return chrome.runtime.sendMessage({ target: "background", type, ...payload }).catch(() => undefined);
}

function errorMessage(error) {
  return String(error?.message || error);
}

// ---------- ファイル名 ----------

function pad(value, length = 2) {
  return String(value).padStart(length, "0");
}

function sanitizeTitle(title) {
  return String(title || "")
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 40)
    .replace(/[. ]+$/, "");
}

function buildBaseName(date, tabTitle) {
  const stamp = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_${pad(date.getHours())}${pad(date.getMinutes())}`;
  const title = sanitizeTitle(tabTitle);
  return title ? `録画_${stamp}_${title}` : `録画_${stamp}`;
}

function splitExtension(fileName) {
  const index = fileName.lastIndexOf(".");
  return index > 0 ? [fileName.slice(0, index), fileName.slice(index)] : [fileName, ""];
}

// ---------- 保存先 ----------

async function getWritableDir() {
  const handle = await getSaveDir().catch(() => null);
  if (!handle) return null;
  const permission = await handle.queryPermission({ mode: "readwrite" }).catch(() => "denied");
  return permission === "granted" ? handle : null;
}

async function uniqueName(dir, fileName) {
  const [base, extension] = splitExtension(fileName);
  for (let index = 1; ; index++) {
    const candidate = index === 1 ? fileName : `${base} (${index})${extension}`;
    try {
      await dir.getFileHandle(candidate);
    } catch (error) {
      if (error?.name === "NotFoundError") return candidate;
      throw error;
    }
  }
}

async function downloadBlob(blob, fileName) {
  const url = URL.createObjectURL(blob);
  const response = await notify("download", { url, filename: `${DOWNLOAD_SUBDIR}/${fileName}` });
  if (!response?.ok) throw new Error(response?.error || "ダウンロードに失敗しました");
  return fileName;
}

// MP4なら、先頭のチャンクから長さ欄を書き換えたバイト列を作る。書き換えられなければnull。
function createHeaderPatcher(mimeType) {
  const headChunks = [];
  let headSize = 0;
  return {
    collect(blob) {
      if (headSize >= HEADER_BYTES) return;
      headChunks.push(blob);
      headSize += blob.size;
    },
    async build(durationSec) {
      if (!mimeType.startsWith("video/mp4") || !headChunks.length) return null;
      const head = new Uint8Array(await new Blob(headChunks).slice(0, HEADER_BYTES).arrayBuffer());
      const end = patchMp4Duration(head, durationSec);
      return end ? head.subarray(0, end) : null;
    }
  };
}

// 保存先フォルダがあれば録画しながら直接書き込み、なければメモリに貯めて停止時にダウンロードする。
async function createSink(fileName, mimeType) {
  const header = createHeaderPatcher(mimeType);
  const dir = await getWritableDir();
  if (dir) {
    const name = await uniqueName(dir, fileName);
    const writable = await (await dir.getFileHandle(name, { create: true })).createWritable();
    let chain = Promise.resolve();
    let writeError = null;
    return {
      fileName: name,
      label: dir.name,
      write(blob) {
        header.collect(blob);
        chain = chain.then(() => writable.write(blob)).catch((error) => {
          writeError ??= error;
        });
      },
      async close(durationSec) {
        await chain;
        if (writeError) {
          await writable.close();
          throw writeError;
        }
        const patchedHead = await header.build(durationSec);
        if (patchedHead) await writable.write({ type: "write", position: 0, data: patchedHead });
        await writable.close();
        return name;
      }
    };
  }

  const chunks = [];
  return {
    fileName,
    label: `ダウンロード/${DOWNLOAD_SUBDIR}`,
    write(blob) {
      header.collect(blob);
      chunks.push(blob);
    },
    async close(durationSec) {
      const blob = new Blob(chunks, { type: mimeType });
      const patchedHead = await header.build(durationSec);
      const output = patchedHead ? new Blob([patchedHead, blob.slice(patchedHead.length)], { type: mimeType }) : blob;
      return downloadBlob(output, fileName);
    }
  };
}

// ---------- 録画 ----------

function pickFormat() {
  return FORMATS.find((format) => MediaRecorder.isTypeSupported(format.mimeType)) || FORMATS.at(-1);
}

async function startRecording(message) {
  if (session) throw new Error("既に録画中です");
  const preset = QUALITY_PRESETS[message.quality] || QUALITY_PRESETS.standard;

  const tabStream = await navigator.mediaDevices.getUserMedia({
    audio: { mandatory: { chromeMediaSource: "tab", chromeMediaSourceId: message.streamId } },
    video: {
      mandatory: {
        chromeMediaSource: "tab",
        chromeMediaSourceId: message.streamId,
        maxWidth: preset.maxWidth,
        maxHeight: preset.maxHeight,
        maxFrameRate: preset.frameRate
      }
    }
  });

  let micStream = null;
  if (message.useMic) {
    try {
      micStream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true }
      });
    } catch (error) {
      tabStream.getTracks().forEach((track) => track.stop());
      throw new Error(`マイクを取得できません。設定画面でマイクを許可してください（${errorMessage(error)}）`);
    }
  }

  // タブキャプチャ中はタブがミュートされるため、スピーカーへ再出力する。
  const audioContext = new AudioContext();
  await audioContext.resume();
  const tabSource = audioContext.createMediaStreamSource(tabStream);
  tabSource.connect(audioContext.destination);
  const mix = audioContext.createMediaStreamDestination();
  tabSource.connect(mix);
  if (micStream) audioContext.createMediaStreamSource(micStream).connect(mix);

  const format = pickFormat();
  const startedAt = new Date();
  const sink = await createSink(`${buildBaseName(startedAt, message.tabTitle)}.${format.extension}`, format.mimeType);
  const recordStream = new MediaStream([...tabStream.getVideoTracks(), ...mix.stream.getAudioTracks()]);
  const recorder = new MediaRecorder(recordStream, {
    mimeType: format.mimeType,
    videoBitsPerSecond: preset.videoBitsPerSecond,
    audioBitsPerSecond: AUDIO_BITS_PER_SECOND
  });
  recorder.addEventListener("dataavailable", (event) => {
    if (event.data.size) sink.write(event.data);
  });
  // 動画の長さは、MediaRecorderのstartからstopまでの実時間とする
  let recordStartedAt = null;
  recorder.addEventListener("start", () => {
    recordStartedAt = performance.now();
  }, { once: true });
  const stopped = new Promise((resolve) => {
    recorder.addEventListener("stop", () => resolve((performance.now() - (recordStartedAt ?? performance.now())) / 1000), { once: true });
  });

  session = { tabStream, micStream, audioContext, recorder, stopped, sink, startedAt, finalizing: null };
  session.tickTimer = setInterval(sendTick, 1000);
  tabStream.getVideoTracks()[0]?.addEventListener("ended", () => requestStop("capture-ended"));
  recorder.addEventListener("error", (event) => requestStop(`recorder-error: ${errorMessage(event.error)}`));
  recorder.start(TIMESLICE_MS);

  return { fileName: sink.fileName, savedTo: sink.label, mimeType: format.mimeType };
}

function sendTick() {
  if (!session) return;
  notify("tick", { elapsedSec: Math.floor((Date.now() - session.startedAt.getTime()) / 1000) });
}

function requestStop(reason) {
  if (!session || session.finalizing) return;
  if (reason !== "user") notify("stopping", { reason });
  session.finalizing = finalize(session, reason);
}

async function finalize(current, reason) {
  const result = {
    reason,
    startedAt: current.startedAt.toISOString(),
    durationSec: Math.round((Date.now() - current.startedAt.getTime()) / 1000),
    savedTo: current.sink.label,
    files: [],
    warnings: []
  };

  try {
    if (current.recorder.state !== "inactive") current.recorder.stop();
    const durationSec = await current.stopped;
    current.tabStream.getTracks().forEach((track) => track.stop());
    current.micStream?.getTracks().forEach((track) => track.stop());
    result.files.push(await current.sink.close(durationSec));
  } catch (error) {
    result.error = `動画の保存に失敗しました: ${errorMessage(error)}`;
  }

  clearInterval(current.tickTimer);
  await current.audioContext.close().catch(() => undefined);
  session = null;
  await notify("finished", { result });
}

const HANDLERS = {
  start: (message) => startRecording(message),
  stop: (message) => {
    requestStop(message.reason || "user");
    return {};
  }
};

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.target !== "offscreen") return undefined;
  const handler = HANDLERS[message.type];
  if (!handler) return undefined;
  Promise.resolve()
    .then(() => handler(message))
    .then(
      (result) => sendResponse({ ok: true, ...result }),
      (error) => sendResponse({ ok: false, error: errorMessage(error) })
    );
  return true;
});

notify("offscreen-ready");
