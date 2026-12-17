'use strict';
// 用 HTTP 讀終端機「目前的畫面」（給 Apple Watch 經 iPhone 轉傳用；不用接上 WebSocket，不會搶走別人正在看的 session）。
// 第一次讀時用 session 保留的輸出重建一個看不見的終端機，之後只把新的輸出餵進去；一段時間沒人讀就丟掉。
const { Terminal } = require('@xterm/headless');

const IDLE_MS = 5 * 60 * 1000;

/// session 保留的輸出中，從 pos 之後的部分（只拼需要的那幾塊）
function outputSince(s, pos) {
  const parts = [];
  let end = s.bufStart + s.bufLen;
  for (let i = s.chunks.length - 1; i >= 0 && end > pos; i--) {
    const c = s.chunks[i];
    const start = end - c.length;
    parts.push(start >= pos ? c : c.slice(pos - start));
    end = start;
  }
  return parts.reverse().join('');
}

function dispose(s) {
  if (!s.screen) return;
  clearTimeout(s.screen.timer);
  try {
    s.screen.term.dispose();
  } catch {}
  s.screen = null;
}

/// 目前畫面：{ cols, rows, cursor: {x, y}, lines: [文字], dim: ['0'/'1' 對應每個字] }
/// 行尾空白去掉。dim 每個字元對應一格（全形字占兩格但只算一格）；一格可能是多個 code point（emoji、組合字）
async function read(s) {
  const total = s.bufStart + s.bufLen;
  let v = s.screen;
  // 沒建過、或保留的輸出已經被丟到比上次讀的位置還後面（接不起來）：重建
  if (!v || v.pos < s.bufStart || v.pos > total) {
    dispose(s);
    v = s.screen = {
      term: new Terminal({ cols: s.cols, rows: s.rows, scrollback: 0, allowProposedApi: true }),
      pos: s.bufStart,
      timer: null,
    };
  }
  if (v.term.cols !== s.cols || v.term.rows !== s.rows) v.term.resize(s.cols, s.rows);
  const add = outputSince(s, v.pos);
  v.pos = total;
  if (add) await new Promise((ok) => v.term.write(add, ok));
  clearTimeout(v.timer);
  v.timer = setTimeout(() => dispose(s), IDLE_MS);
  v.timer.unref?.();

  const buf = v.term.buffer.active;
  const cell = buf.getNullCell();
  const lines = [];
  const dim = [];
  for (let y = 0; y < v.term.rows; y++) {
    const line = buf.getLine(buf.viewportY + y);
    const chars = [];
    const mask = [];
    if (line) {
      for (let x = 0; x < v.term.cols; x++) {
        line.getCell(x, cell);
        if (cell.getWidth() === 0) continue; // 全形字的後半格
        chars.push(cell.getChars() || ' ');
        mask.push(cell.isDim() ? '1' : '0');
      }
    }
    let n = chars.length;
    while (n > 0 && chars[n - 1] === ' ') n--;
    lines.push(chars.slice(0, n).join(''));
    dim.push(mask.slice(0, n).join(''));
  }
  return { cols: v.term.cols, rows: v.term.rows, cursor: { x: buf.cursorX, y: buf.cursorY }, lines, dim };
}

module.exports = { read, dispose };
