'use strict';

// 讀 AI 工具自己存的對話紀錄（JSONL），轉成 [{ role: 'user'|'assistant', text }]。
//
// 這些檔案的格式是各工具內部用的，隨時可能改：看不懂的行一律跳過，絕不丟例外；
// 整份都看不懂就回傳空的，前端會只顯示終端機畫面。

const fs = require('fs');
const path = require('path');
const readline = require('readline');

const MAX_READ = 64 * 1024 * 1024;      // 只讀檔案最後這麼多
const MAX_CHARS = 2 * 1024 * 1024;      // 回傳的文字總量，超過就丟掉最舊的

const isStr = (x) => typeof x === 'string';
const list = (x) => (Array.isArray(x) ? x : []);
const join = (content, types) => (isStr(content) ? content
  : list(content).filter((c) => c && types.includes(c.type) && isStr(c.text)).map((c) => c.text).join('\n\n'));

// 工具自己塞進「使用者訊息」的內容，不是使用者打的字
const NOISE = /^\s*<(task-notification|local-command-|command-message|bash-|system-reminder|environment_context|user_instructions|turn_aborted|subagent_notification|skill|note)/;
const cleanUser = (t) => {
  const cmd = /<command-name>([^<]*)<\/command-name>/.exec(t);
  if (cmd) return `${cmd[1]} ${(/<command-args>([^<]*)<\/command-args>/.exec(t) || ['', ''])[1]}`.trim();
  if (NOISE.test(t) || /^# AGENTS\.md instructions/.test(t)) return '';
  return t.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, '').trim();
};

const PARSERS = {
  claude() {
    const seen = new Set();
    const out = [];
    return {
      line(o) {
        if (o.isSidechain || o.isMeta || o.isCompactSummary) return;
        if (o.uuid) {
          if (seen.has(o.uuid)) return;
          seen.add(o.uuid);
        }
        if (o.type === 'user' && o.message) {
          const t = cleanUser(join(o.message.content, ['text']));
          if (t) out.push({ role: 'user', text: t });
        } else if (o.type === 'assistant' && o.message) {
          const t = join(o.message.content, ['text']).trim();
          if (t) out.push({ role: 'assistant', text: t });
        } else if (o.type === 'attachment' && o.attachment && o.attachment.type === 'queued_command'
          && o.attachment.commandMode === 'prompt') {
          // AI 還在忙的時候使用者插話
          const t = cleanUser(join(o.attachment.prompt, ['text']));
          if (t) out.push({ role: 'user', text: t });
        }
      },
      result: () => out,
    };
  },

  codex() {
    // 新舊版的寫法不同，同一句話也可能用兩種寫法各存一次：分開收集，用最完整的那一種
    const items = [];
    const events = [];
    const responses = [];
    const push = (to, role, t) => {
      const x = role === 'user' ? cleanUser(t) : t.trim();
      if (x) to.push({ role, text: x });
    };
    return {
      line(o) {
        const p = o.payload;
        if (!p) return;
        if (o.type === 'event_msg') {
          if (p.type === 'item_completed' && p.item) {
            const role = { UserMessage: 'user', AgentMessage: 'assistant' }[p.item.type];
            if (role) push(items, role, join(p.item.content, ['text', 'Text']));
          } else if (p.type === 'user_message' && isStr(p.message)) push(events, 'user', p.message);
          else if (p.type === 'agent_message' && isStr(p.message)) push(events, 'assistant', p.message);
        } else if (o.type === 'response_item' && p.type === 'message' && (p.role === 'user' || p.role === 'assistant')) {
          push(responses, p.role, join(p.content, ['input_text', 'output_text', 'text']));
        }
      },
      result: () => [items, events, responses].reduce((a, b) => (b.length > a.length ? b : a)),
    };
  },
};

const supports = (tool) => Object.prototype.hasOwnProperty.call(PARSERS, tool);

/// hook 給的路徑可不可以用
const validPath = (p) => isStr(p) && p.length < 4096 && path.isAbsolute(p) && p.endsWith('.jsonl') && !p.includes('\0');

/// Claude 從別的資料夾接回對話時，hook 給的是「之後會寫到」的位置，檔案可能還在原本的專案資料夾：
/// 用同樣的檔名（對話編號）到其他專案資料夾找；不只一個就不猜
async function locate(tool, file) {
  if (tool !== 'claude' || fs.existsSync(file)) return file;
  const root = path.dirname(path.dirname(file));
  const name = path.basename(file);
  if (path.basename(root) !== 'projects') return file;
  const found = (await fs.promises.readdir(root).catch(() => []))
    .map((d) => path.join(root, d, name)).filter((f) => fs.existsSync(f));
  return found.length === 1 ? found[0] : file;
}

/// 回傳 { messages, truncated }
async function read(tool, hinted) {
  const file = await locate(tool, hinted);
  const stat = await fs.promises.stat(file);
  if (!stat.isFile()) throw new Error('not a file');
  const start = Math.max(0, stat.size - MAX_READ);
  const parser = PARSERS[tool]();
  const input = fs.createReadStream(file, { start, encoding: 'utf8' });
  let skip = start > 0;                 // 從中間開始讀，第一行不完整
  try {
    for await (const line of readline.createInterface({ input, crlfDelay: Infinity })) {
      if (skip) { skip = false; continue; }
      try {
        const o = JSON.parse(line);
        if (o && typeof o === 'object') parser.line(o);
      } catch {}
    }
  } finally {
    input.destroy();
  }
  const all = parser.result();
  let chars = 0;
  let from = all.length;
  while (from > 0 && chars + all[from - 1].text.length <= MAX_CHARS) chars += all[--from].text.length;
  return { messages: all.slice(from), truncated: start > 0 || from > 0 };
}

module.exports = { read, supports, validPath, locate, cleanUser, join };
