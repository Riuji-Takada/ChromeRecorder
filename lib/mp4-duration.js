// ChromeのMediaRecorderが出力するMP4（フラグメント形式）は、moov/mvhd の duration が 0 のままになる。
// Windowsのメディア プレーヤーはこの値で動画の長さを表示するため、録画停止時に実際の長さで書き換える。
// 書き換えはボックスのサイズを変えない上書きのみで、ファイル先頭（ftyp + moov）だけを対象にする。

const CONTAINERS = new Set(["moov", "trak", "mdia"]);

function readType(bytes, offset) {
  return String.fromCharCode(bytes[offset + 4], bytes[offset + 5], bytes[offset + 6], bytes[offset + 7]);
}

function* boxes(view, bytes, start, end) {
  for (let offset = start; offset + 8 <= end; ) {
    const size = view.getUint32(offset);
    if (size < 8 || offset + size > end) return;
    yield { offset, size, type: readType(bytes, offset) };
    offset += size;
  }
}

// mvhd / mdhd: version 0 は 32bit、version 1 は 64bit で timescale・duration を持つ
function writeHeaderDuration(view, offset, durationSec) {
  const v1 = view.getUint8(offset + 8) === 1;
  const timescale = view.getUint32(offset + (v1 ? 28 : 20));
  writeDuration(view, offset + (v1 ? 32 : 24), v1, durationSec * timescale);
  return timescale;
}

function writeDuration(view, offset, v1, value) {
  const rounded = Math.round(value);
  if (v1) view.setBigUint64(offset, BigInt(rounded));
  else view.setUint32(offset, Math.min(rounded, 0xffffffff));
}

/**
 * MP4の先頭部分（ftyp + moov を含むバイト列）の長さ情報を書き換える。
 * @param {Uint8Array} bytes 書き換え対象（その場で変更する）
 * @param {number} durationSec 実際の録画時間（秒）
 * @returns {number} 書き換えたバイト数（moovの末尾位置）。moovが見つからなければ0
 */
export function patchMp4Duration(bytes, durationSec) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const moov = [...boxes(view, bytes, 0, bytes.length)].find((box) => box.type === "moov");
  if (!moov) return 0;

  let movieTimescale = 0;
  const visit = (start, end) => {
    for (const box of boxes(view, bytes, start, end)) {
      if (box.type === "mvhd") movieTimescale = writeHeaderDuration(view, box.offset, durationSec);
      if (box.type === "mdhd") writeHeaderDuration(view, box.offset, durationSec);
      // tkhd の duration は movie の timescale 単位（mvhd は trak より前にある）
      if (box.type === "tkhd" && movieTimescale) {
        const v1 = view.getUint8(box.offset + 8) === 1;
        writeDuration(view, box.offset + (v1 ? 36 : 28), v1, durationSec * movieTimescale);
      }
      if (CONTAINERS.has(box.type)) visit(box.offset + 8, box.offset + box.size);
    }
  };
  visit(moov.offset + 8, moov.offset + moov.size);
  return movieTimescale ? moov.offset + moov.size : 0;
}
