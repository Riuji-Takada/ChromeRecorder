// 設定（chrome.storage.local）と保存先フォルダのハンドル（IndexedDB）を扱う。
// オフスクリーンドキュメントでは chrome.storage が使えないため、IndexedDB 側の関数だけを使う。

export const QUALITY_PRESETS = {
  economy: {
    label: "省容量（720p / 10fps・約0.4GB/時）",
    maxWidth: 1280,
    maxHeight: 720,
    frameRate: 10,
    videoBitsPerSecond: 800_000
  },
  standard: {
    label: "標準（1080p / 15fps・約0.7GB/時）",
    maxWidth: 1920,
    maxHeight: 1080,
    frameRate: 15,
    videoBitsPerSecond: 1_500_000
  },
  high: {
    label: "高画質（1080p / 30fps・約1.4GB/時）",
    maxWidth: 1920,
    maxHeight: 1080,
    frameRate: 30,
    videoBitsPerSecond: 3_000_000
  }
};

export const DEFAULT_SETTINGS = {
  quality: "standard",
  useMic: false
};

export async function getSettings() {
  const { settings } = await chrome.storage.local.get("settings");
  return { ...DEFAULT_SETTINGS, ...settings };
}

export async function saveSettings(patch) {
  const next = { ...(await getSettings()), ...patch };
  await chrome.storage.local.set({ settings: next });
  return next;
}

const DB_NAME = "tab-recorder";
const STORE_NAME = "handles";
const SAVE_DIR_KEY = "saveDir";

function openDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE_NAME);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function withStore(mode, operation) {
  const db = await openDb();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction(STORE_NAME, mode);
      const request = operation(transaction.objectStore(STORE_NAME));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onerror = () => reject(transaction.error);
    });
  } finally {
    db.close();
  }
}

export async function getSaveDir() {
  return (await withStore("readonly", (store) => store.get(SAVE_DIR_KEY))) || null;
}

export function setSaveDir(handle) {
  return withStore("readwrite", (store) => store.put(handle, SAVE_DIR_KEY));
}

export function clearSaveDir() {
  return withStore("readwrite", (store) => store.delete(SAVE_DIR_KEY));
}
