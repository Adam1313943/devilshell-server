'use strict';

// 伺服器自己的偵測（不靠 AI 工具的 hooks）：
//   OutputScanner   從終端機輸出找「響鈴」與「通知訊號」（OSC 9／777／99）
//   ProcessWatcher  定期看每個終端機底下在跑什麼程式（AI 工具在不在、有沒有其他程式）
// 內容都只在這台主機處理。

const path = require('path');
const { execFile, spawn } = require('child_process');

// ---------- 終端機輸出 ----------

const MAX_OSC = 4096;
const clean = (s) => String(s || '').replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 200);

/// 逐字元的小型解析器：控制序列可能被切成好幾塊送來，所以要記住狀態。
/// OSC 的結尾也可能是 BEL，那不是響鈴，不能直接搜尋 \x07。
class OutputScanner {
  constructor(onSignal) {
    this.onSignal = onSignal; // ({ kind: 'bell' }) 或 ({ kind: 'message', title, body })
    this.state = 'text'; // text｜esc｜osc｜oscEsc｜str｜strEsc
    this.buf = '';
  }

  push(data) {
    // 絕大多數輸出沒有這些字元：快速略過
    if (this.state === 'text' && !/[\x07\x1b]/.test(data)) return;
    for (let i = 0; i < data.length; i++) {
      const c = data[i];
      switch (this.state) {
        case 'text':
          if (c === '\x1b') this.state = 'esc';
          else if (c === '\x07') this.onSignal({ kind: 'bell' });
          break;
        case 'esc':
          if (c === ']') { this.state = 'osc'; this.buf = ''; }
          else if (c === 'P' || c === 'X' || c === '^' || c === '_') this.state = 'str';
          else if (c !== '\x1b') this.state = 'text';
          break;
        case 'osc':
          if (c === '\x07') this.endOsc();
          else if (c === '\x1b') this.state = 'oscEsc';
          else if (c === '\x18' || c === '\x1a') this.state = 'text';
          else if (this.buf.length < MAX_OSC) this.buf += c;
          break;
        case 'oscEsc':
          if (c === '\\') this.endOsc();
          else { this.state = 'esc'; i--; } // 被新的控制序列打斷
          break;
        case 'str':
          if (c === '\x1b') this.state = 'strEsc';
          else if (c === '\x18' || c === '\x1a') this.state = 'text';
          break;
        case 'strEsc':
          this.state = c === '\\' ? 'text' : c === '\x1b' ? 'strEsc' : 'str';
          break;
      }
    }
  }

  endOsc() {
    this.state = 'text';
    const m = parseNotification(this.buf);
    this.buf = '';
    if (m) this.onSignal({ kind: 'message', ...m });
  }
}

/// OSC 內容 → { title, body }；不是通知就回 null
function parseNotification(osc) {
  if (osc.startsWith('9;')) {
    const text = osc.slice(2);
    // ConEmu 的 9;<數字>… 是進度條、工作目錄等，不是通知
    if (/^\d+(;|$)/.test(text)) return null;
    const body = clean(text);
    return body ? { title: '', body } : null;
  }
  if (osc.startsWith('777;notify;')) {
    const [title, ...rest] = osc.slice('777;notify;'.length).split(';');
    const t = clean(title);
    const b = clean(rest.join(';'));
    return t || b ? { title: t, body: b } : null;
  }
  if (osc.startsWith('99;')) {
    const rest = osc.slice(3);
    const at = rest.indexOf(';');
    if (at < 0) return null;
    const meta = Object.fromEntries(rest.slice(0, at).split(':').map((kv) => kv.split('=')));
    if (meta.p && meta.p !== 'title' && meta.p !== 'body') return null; // 查詢、關閉、圖示
    let text = rest.slice(at + 1);
    if (meta.e === '1') text = Buffer.from(text, 'base64').toString('utf8');
    const body = clean(text);
    return body ? { title: '', body } : null;
  }
  return null;
}

// ---------- 執行中的程式 ----------

const AI_PATHS = [
  ['claude', /[\\/]claude[\\/]versions[\\/]|@anthropic-ai[\\/]claude-code/i],
  ['codex', /@openai[\\/]codex/i],
  ['gemini', /@google[\\/]gemini-cli/i],
  ['qwen', /@qwen-code[\\/]qwen-code/i],
  ['opencode', /@opencode[\\/]cli|[\\/]\.opencode[\\/]bin[\\/]/i],
];
const baseName = (p) => path.win32.basename(String(p || '')).replace(/\.(exe|cmd|bat|ps1|[cm]?js)$/i, '').toLowerCase();
/// 命令列拆成前幾個參數（認得雙引號）
const tokens = (s) => (String(s || '').match(/"[^"]*"|\S+/g) || []).slice(0, 4).map((t) => t.replace(/"/g, ''));

/// 這個程式是不是 AI 工具；回傳工具 id 或 null
function aiToolOf(proc, names) {
  const t = tokens(proc.args);
  const cands = [proc.name, t[0]];
  // node／bun 跑的工具：看它執行的是哪個檔案。其他程式的參數不看（例如 vim claude）
  if (/^(node|bun)$/.test(baseName(t[0])) || /^(node|bun)$/.test(baseName(proc.name))) {
    const script = t.slice(1).find((x) => !x.startsWith('-'));
    if (script) cands.push(script);
  }
  // 用 shell 腳本包裝的工具：bash /path/codex（帶選項的 shell，例如 zsh -c …，不看）
  if (/^-?(sh|bash|zsh|fish)$/.test(baseName(t[0])) && t[1] && !t[1].startsWith('-')) cands.push(t[1]);
  for (const c of cands) {
    if (!c) continue;
    const id = names[baseName(c)];
    if (id) return id;
    for (const [pid, re] of AI_PATHS) if (re.test(c)) return pid;
  }
  return null;
}

/// 從程式清單算出某個終端機（root pid）底下的狀況
function inspect(procs, root, names) {
  const kids = new Map();
  for (const p of procs) {
    if (!kids.has(p.ppid)) kids.set(p.ppid, []);
    kids.get(p.ppid).push(p);
  }
  let ai = null;
  let others = 0;
  let aiArgs = '';
  const seen = new Set([root]);
  const queue = [root];
  while (queue.length) {
    for (const p of kids.get(queue.shift()) || []) {
      if (seen.has(p.pid)) continue;
      seen.add(p.pid);
      if (baseName(p.name) === 'conhost') continue;
      const id = aiToolOf(p, names);
      if (id) {
        if (!ai) ai = id;
        if (id === ai) aiArgs += ` ${p.args}`;
      } else others += 1;
      queue.push(p.pid);
    }
  }
  return { ai, aiArgs, others, rootAlive: procs.some((p) => p.pid === root) };
}

/// 這台主機上有沒有 Codex 的共用背景程式（它執行的 hook 不知道自己屬於哪個終端機）
const hasCodexDaemon = (procs) => procs.some((p) => /codex/i.test(p.args) && /\bapp-server\b.*(\bdaemon\b|--managed-daemon)/.test(p.args)
  && !/^\S*(bash|zsh|sh)\s+-c\b/.test(p.args));

function listUnix(cb) {
  // comm 可能含空白，放最後；args 另外查一次，兩次用 pid 對起來
  const opt = { maxBuffer: 16 * 1024 * 1024, timeout: 8000 };
  execFile('ps', ['-axo', 'pid=,ppid=,args='], opt, (err, out) => {
    if (err) return cb(null);
    execFile('ps', ['-axo', 'pid=,comm='], opt, (err2, out2) => {
      const comm = new Map();
      if (!err2) for (const l of out2.split('\n')) {
        const m = l.match(/^\s*(\d+)\s+(.*)$/);
        if (m) comm.set(+m[1], m[2].trim());
      }
      const list = [];
      for (const l of out.split('\n')) {
        const m = l.match(/^\s*(\d+)\s+(\d+)\s+(.*)$/);
        if (m) list.push({ pid: +m[1], ppid: +m[2], name: comm.get(+m[1]) || '', args: m[3] });
      }
      cb(list);
    });
  });
}

/// Windows：養一個 PowerShell，每送一行就回一份清單（每次重開 PowerShell 太慢）。
/// node 結束時 stdin 關閉，它也會跟著結束。
class WindowsLister {
  constructor() { this.child = null; this.waiting = null; this.out = ''; }

  list(cb) {
    if (this.waiting) return cb(null);
    if (!this.child) this.start();
    const done = (v) => {
      if (this.waiting !== done) return;
      this.waiting = null;
      clearTimeout(timer);
      cb(v);
    };
    this.waiting = done;
    const child = this.child;
    const timer = setTimeout(() => { try { child.kill(); } catch {} if (this.child === child) this.child = null; done(null); }, 15000);
    this.out = '';
    try { child.stdin.write('go\n'); } catch { done(null); }
  }

  start() {
    const script = [
      "$ProgressPreference='SilentlyContinue'",
      '[Console]::OutputEncoding=[Text.Encoding]::UTF8',
      'while($null -ne [Console]::In.ReadLine()){',
      ' Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CommandLine | ForEach-Object {',
      '  $c=[string]$_.CommandLine; if($c.Length -gt 600){$c=$c.Substring(0,600)}',
      "  [Console]::Out.WriteLine(\"$($_.ProcessId)`t$($_.ParentProcessId)`t$($_.Name)`t\" + ($c -replace '[\\r\\n\\t]',' '))",
      ' }',
      " [Console]::Out.WriteLine('--END--'); [Console]::Out.Flush()",
      '}',
    ].join('\n');
    const child = spawn('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
      { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    this.child = child;
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => {
      if (this.child !== child) return;
      this.out += d;
      const end = this.out.indexOf('--END--');
      if (end < 0) return;
      const list = [];
      for (const l of this.out.slice(0, end).split(/\r?\n/)) {
        const [pid, ppid, name, ...rest] = l.split('\t');
        if (/^\d+$/.test(pid)) list.push({ pid: +pid, ppid: +ppid, name, args: rest.join(' ') });
      }
      if (this.waiting) this.waiting(list);
    });
    const gone = () => { if (this.child === child) { this.child = null; if (this.waiting) this.waiting(null); } };
    child.on('error', gone);
    child.on('exit', gone);
    child.stdin.on('error', () => {});
    child.unref();
  }
}

/// 每隔一段時間呼叫 onScan(procs)；needed() 為 false（沒有終端機）時不掃
function watchProcesses(needed, onScan, intervalMs = 5000) {
  const win = process.platform === 'win32' ? new WindowsLister() : null;
  let busy = false;
  let last = [];
  setInterval(() => {
    if (busy || !needed()) return;
    busy = true;
    const cb = (list) => {
      busy = false;
      if (!list || !list.length) return;
      last = list;
      onScan(list);
    };
    if (win) win.list(cb); else listUnix(cb);
  }, intervalMs).unref();
  /// 立刻查一次；正在查就用上一次的結果
  return (cb) => {
    if (busy) return cb(last);
    const done = (list) => cb(list && list.length ? list : last);
    if (win) win.list(done); else listUnix(done);
  };
}

/// hook 是不是來自「AI 底下又開的 AI」（例如 claude 用 Bash 執行 claude -p）：
/// 從 hook 往上走到終端機，數有幾段 AI（直接相連的算同一段，例如 node codex.js → codex 執行檔）。
/// 一般事件由 AI 自己執行，超過一段就是巢狀；exit 在 AI 結束後才送，上面還有任何 AI 就是巢狀。
/// 走不到終端機（找不到程式、Codex 共用背景程式）就當成不是
function nestedAi(procs, pid, root, event, names) {
  const byPid = new Map(procs.map((p) => [p.pid, p]));
  let groups = 0;
  let prevAi = false;
  let p = byPid.get(pid);
  for (let guard = 0; p && guard < 64; guard += 1) {
    if (p.pid === root) return event === 'exit' ? groups >= 1 : groups >= 2;
    const ai = !!aiToolOf(p, names);
    if (ai && !prevAi) groups += 1;
    prevAi = ai;
    p = byPid.get(p.ppid);
  }
  return false;
}

module.exports = { OutputScanner, parseNotification, aiToolOf, inspect, nestedAi, hasCodexDaemon, watchProcesses };
