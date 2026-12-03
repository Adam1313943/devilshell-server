'use strict';

// 聊天畫面用：把 AI 工具的對話紀錄（JSONL）轉成事件，從上次讀到的位置接著讀。
//   { k:'user', id, text }            使用者說的話
//   { k:'ai', id, text }              AI 的回答（Markdown）
//   { k:'tool', id, act, name, text } AI 做的動作；act＝run/read/edit/search/web/agent/ask/plan/other
//   { k:'result', id, text, error }   動作的結果（id 對應上面的 tool）
//   { k:'busy', on }                  AI 開始／結束工作
//   { k:'compact' }                   之前的內容被壓縮成摘要
// 格式是各工具內部用的，隨時可能改：看不懂的一律跳過，不丟例外。

const fs = require('fs');
const crypto = require('crypto');
const { cleanUser, join, locate } = require('./transcript');

const FIRST_BYTES = 3 * 1024 * 1024;   // 第一次只讀檔案最後這麼多
const FIRST_EVENTS = 400;
const CHUNK = 4 * 1024 * 1024;
const MAX_LINE = 64 * 1024 * 1024;     // 一行（含圖片）最長
const CLIP = 4000;

const isStr = (x) => typeof x === 'string';
const clip = (s) => (s.length > CLIP ? `${s.slice(0, CLIP)}\n…` : s);
const list = (x) => (Array.isArray(x) ? x : []);

const CLAUDE_ACTS = {
  Bash: 'run', BashOutput: 'run', PowerShell: 'run', Read: 'read', NotebookRead: 'read', Edit: 'edit', MultiEdit: 'edit', Write: 'edit', NotebookEdit: 'edit',
  Grep: 'search', Glob: 'search', LS: 'search', ToolSearch: 'search', WebFetch: 'web', WebSearch: 'web',
  Task: 'agent', Agent: 'agent', AskUserQuestion: 'ask', ExitPlanMode: 'plan',
};

/// 動作的重點：指令、檔名、網址…
function claudeDetail(name, input) {
  if (!input || typeof input !== 'object') return '';
  if (name === 'ExitPlanMode' && isStr(input.plan)) return input.plan;
  if (name === 'AskUserQuestion') {
    return list(input.questions).map((q) => [q && q.question, ...list(q && q.options).map((o) => `- ${(o && o.label) || ''}`)].filter(Boolean).join('\n')).join('\n\n');
  }
  for (const key of ['command', 'file_path', 'notebook_path', 'url', 'query', 'pattern', 'description', 'path']) {
    if (isStr(input[key]) && input[key]) return input[key];
  }
  try { return JSON.stringify(input); } catch { return ''; }
}

function resultText(c) {
  if (isStr(c)) return c;
  return list(c).map((x) => (x && isStr(x.text) ? x.text : x && x.type === 'image' ? '[image]' : '')).filter(Boolean).join('\n');
}

const PARSERS = {
  claude(o, out) {
    if (o.isSidechain) return;
    if (o.type === 'system' && o.subtype === 'compact_boundary') return void out.push({ k: 'compact' });
    if (o.isMeta || o.isCompactSummary) return;
    const id = isStr(o.uuid) ? o.uuid : '';
    if (o.type === 'user' && o.message) {
      const c = o.message.content;
      for (const p of list(c)) {
        if (p && p.type === 'tool_result' && isStr(p.tool_use_id)) {
          out.push({ k: 'result', id: p.tool_use_id, text: clip(resultText(p.content)), error: !!p.is_error });
        }
      }
      const raw = join(c, ['text']);
      if (/^\s*\[Request interrupted by user/.test(raw)) return void out.push({ k: 'busy', on: false });
      const text = cleanUser(raw);
      const images = list(c).filter((p) => p && p.type === 'image').length;
      if (text || images) {
        out.push({ k: 'user', id, text: [text, images && !/\[Image/.test(text) ? '[image]' : ''].filter(Boolean).join('\n') });
        // 斜線指令多半不會有回答，不算開始工作
        if (!/^\/\S+/.test(text)) out.push({ k: 'busy', on: true });
      }
    } else if (o.type === 'assistant' && o.message) {
      list(o.message.content).forEach((p, i) => {
        if (!p) return;
        if (p.type === 'text' && isStr(p.text) && p.text.trim()) out.push({ k: 'ai', id: `${id}:${i}`, text: p.text.trim() });
        else if (p.type === 'tool_use' && isStr(p.id)) {
          const name = isStr(p.name) ? p.name : '';
          out.push({ k: 'tool', id: p.id, act: CLAUDE_ACTS[name] || 'other', name, text: clip(claudeDetail(name, p.input)) });
        }
      });
      const stop = o.message.stop_reason;
      if (stop === 'end_turn' || stop === 'stop_sequence' || stop === 'refusal' || o.isApiErrorMessage) out.push({ k: 'busy', on: false });
      else if (stop === 'tool_use') out.push({ k: 'busy', on: true });
    } else if (o.type === 'attachment' && o.attachment && o.attachment.type === 'queued_command' && o.attachment.commandMode === 'prompt') {
      const text = cleanUser(join(o.attachment.prompt, ['text']));
      if (text) out.push({ k: 'user', id, text });
    }
  },

  codex(o, out) {
    const p = o.payload;
    if (!p) return;
    const stamp = isStr(o.timestamp) ? o.timestamp : '';
    if (o.type === 'event_msg') {
      if (p.type === 'task_started' || p.type === 'turn_started') out.push({ k: 'busy', on: true });
      else if (['task_complete', 'turn_complete', 'turn_aborted'].includes(p.type)) out.push({ k: 'busy', on: false });
      return;
    }
    if (o.type === 'compacted') return void out.push({ k: 'compact' });
    if (o.type !== 'response_item') return;
    if (p.type === 'message' && (p.role === 'user' || p.role === 'assistant')) {
      const raw = join(p.content, ['input_text', 'output_text', 'text']);
      const text = p.role === 'user' ? cleanUser(raw) : raw.trim();
      if (text) out.push({ k: p.role === 'user' ? 'user' : 'ai', id: isStr(p.id) ? p.id : `${stamp}:${text.length}`, text });
    } else if (['function_call', 'custom_tool_call', 'local_shell_call', 'web_search_call'].includes(p.type)) {
      const raw = isStr(p.input) ? p.input : isStr(p.arguments) ? p.arguments : JSON.stringify(p.action || {});
      const id = isStr(p.call_id) ? p.call_id : isStr(p.id) ? p.id : stamp;
      // 指令包在一段 JSON 或程式裡：抓出 cmd／command
      const m = /"?(?:cmd|command)"?\s*:\s*("(?:[^"\\]|\\.)*")/.exec(raw);
      let text = raw;
      let act = p.type === 'web_search_call' ? 'web' : 'other';
      const name = isStr(p.name) ? p.name : p.type;
      if (m) {
        act = 'run';
        try { text = JSON.parse(m[1]); } catch {}
      }
      if (/apply_patch/.test(name) || /\*\*\* Begin Patch/.test(raw)) {
        act = 'edit';
        text = [...raw.matchAll(/\*\*\* (?:Add|Update|Delete) File: ([^\n\\]+)/g)].map((x) => x[1].trim()).join('\n') || text;
      }
      out.push({ k: 'tool', id, act, name, text: clip(text) });
    } else if (['function_call_output', 'custom_tool_call_output', 'local_shell_call_output'].includes(p.type) && isStr(p.call_id)) {
      out.push({ k: 'result', id: p.call_id, text: clip(resultText(p.output)), error: false });
    }
  },
};

const supports = (tool) => Object.prototype.hasOwnProperty.call(PARSERS, tool);
const tagOf = (file) => crypto.createHash('sha1').update(file).digest('hex').slice(0, 10);

function parseLines(tool, buf) {
  const out = [];
  for (const line of buf.toString('utf8').split('\n')) {
    if (!line) continue;
    try {
      const o = JSON.parse(line);
      if (o && typeof o === 'object') PARSERS[tool](o, out);
    } catch {}
  }
  return out;
}

/// 從 from 讀到最後一個完整的行；回傳 { buf, end }
async function readComplete(fh, from, size) {
  const parts = [];
  let pos = from;
  while (pos < size && pos - from < MAX_LINE) {
    const want = Math.min(CHUNK, size - pos);
    const b = Buffer.alloc(want);
    const { bytesRead } = await fh.read(b, 0, want, pos);
    if (!bytesRead) break;
    parts.push(b.subarray(0, bytesRead));
    pos += bytesRead;
    const last = b.subarray(0, bytesRead).lastIndexOf(10);
    if (last >= 0) {
      const all = Buffer.concat(parts);
      const keep = all.length - (bytesRead - last - 1);
      return { buf: all.subarray(0, keep), end: from + keep };
    }
  }
  // 太長的一行：跳過，不要卡住
  return pos - from >= MAX_LINE ? { buf: Buffer.alloc(0), end: pos } : { buf: Buffer.alloc(0), end: from };
}

/// cursor 是上次回傳的；沒有、或換了一段對話：reset=true，從最近的內容開始
async function read(tool, hinted, cursor) {
  const file = await locate(tool, hinted);
  const tag = tagOf(file);
  let fh;
  try {
    fh = await fs.promises.open(file, 'r');
  } catch (e) {
    // 剛開的對話還沒有檔案
    if (e.code === 'ENOENT') return { events: [], cursor: `${tag}:0`, reset: !String(cursor || '').startsWith(`${tag}:`), truncated: false };
    throw e;
  }
  try {
    const { size } = await fh.stat();
    const m = /^([0-9a-f]+):(\d+)$/.exec(String(cursor || ''));
    const at = m && m[1] === tag && Number(m[2]) <= size ? Number(m[2]) : null;
    if (at !== null) {
      const { buf, end } = await readComplete(fh, at, size);
      return { events: parseLines(tool, buf), cursor: `${tag}:${end}`, reset: false, truncated: false };
    }
    const from = Math.max(0, size - FIRST_BYTES);
    let events = [];
    let end = from;
    for (;;) {
      const r = await readComplete(fh, end, size);
      if (r.end === end) break;
      // 從中間開始讀，第一行不完整：JSON 解不開會自己跳過
      events = events.concat(parseLines(tool, r.buf));
      end = r.end;
    }
    const cut = Math.max(0, events.length - FIRST_EVENTS);
    return { events: events.slice(cut), cursor: `${tag}:${end}`, reset: true, truncated: from > 0 || cut > 0 };
  } finally {
    await fh.close();
  }
}

module.exports = { read, supports };
