'use strict';

const http = require('http');
const tls = require('tls');
const path = require('path');
const util = require('util');
const crypto = require('crypto');
const os = require('os');
const fs = require('fs');

const express = require('express');
const { WebSocketServer } = require('ws');
const pty = require('node-pty');
const { createPush } = require('./push');
const transcript = require('./transcript');
const chat = require('./chat');
const screen = require('./screen');
const { createStore, conversationId, resumeArgs } = require('./restore');
const { M, text, langOf } = require('./i18n');
const { bindExposure, requestIsPublic } = require('./exposure');
const { OutputScanner, inspect, nestedAi, hasCodexDaemon, watchProcesses } = require('./detect');

// 專案目錄有 .env 就自動載入，不管是 npm start、pm2 或其他服務管理工具啟動都吃得到設定。
// 已存在的環境變數（含 --env-file 載入的）不會被覆蓋。需 Node 20.12+ / 21.7+。
// 改了 .env 不用重啟：存檔後自動重新讀取（見檔案後面的 reloadEnv）
const ENV_FILE = path.join(__dirname, '.env');
// 由 .env 提供的設定（啟動前就有的環境變數優先，不歸 .env 管，熱重載也不動它們）
const envOwned = new Set();
function readEnvFile() {
  try {
    const raw = fs.readFileSync(ENV_FILE, 'utf8');
    return typeof util.parseEnv === 'function' ? util.parseEnv(raw) : null;
  } catch {
    return null;
  }
}
{
  const parsed = readEnvFile();
  if (parsed) {
    for (const [k, v] of Object.entries(parsed)) {
      // 值跟 .env 一樣＝用 node --env-file=.env 載入的（pm2 的 ecosystem.config.js），也歸 .env 管
      if (k in process.env && process.env[k] !== v) continue;
      process.env[k] = v;
      envOwned.add(k);
    }
  } else if (fs.existsSync(ENV_FILE) && typeof process.loadEnvFile === 'function') {
    process.loadEnvFile(ENV_FILE); // 舊版 Node 沒有 util.parseEnv：照舊載入，但不能熱重載
  }
}

// ---------- 設定（可用環境變數覆蓋）----------
// 可用逗號列多個位址同時監聽，例：100.x.x.x,127.0.0.1（127.0.0.1 給 tailscale serve 的 https 轉發用）
const HOSTS = (process.env.DEVILSHELL_HOST || '127.0.0.1')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const HOST = HOSTS[0];
const PORT = parseInt(process.env.DEVILSHELL_PORT || '3000', 10);

// 平台判斷：Windows 走 ConPTY + PowerShell，其餘走 POSIX login shell
const IS_WIN = process.platform === 'win32';
// 預設啟動使用者的 login shell（像本機 Terminal 一樣，可自己 cd、再啟動 claude）
// Windows 沒有 zsh，預設用 PowerShell（不參考 $SHELL，避免從 Git Bash 啟動時誤用 bash）。
const SHELL = process.env.DEVILSHELL_SHELL || (IS_WIN ? 'powershell.exe' : process.env.SHELL || '/bin/zsh');
// 自動啟動時可選的 CLI 工具。每個工具的指令都可用環境變數覆蓋（可帶參數，例：DEVILSHELL_OPENCODE="opencode --standalone"）。
// newline＝在該工具輸入框「換行而不送出」要送的字元：
//   claude 認「行尾 \ ＋ Return」；codex／gemini／opencode 都把 Ctrl+J（\n）當換行，不需要終端機特殊協定。
// install：主機沒裝時，使用者在 App／網頁確認後執行的官方安裝指令（寫死在這裡，用戶端只能選「要不要裝」）。
//   沒有 install 的工具，沒裝就不列出。nodeMin＝用 npm 裝、需要的 Node.js 版本。
// Gemini CLI：個人帳號已改用 Antigravity CLI（2026-06-18），所以只在已安裝時列出。
const TOOLS = [
  { id: 'claude', label: 'Claude Code', env: 'DEVILSHELL_CLAUDE', def: 'claude', newline: '\\\r',
    install: { unix: 'curl -fsSL https://claude.ai/install.sh | bash', win: 'irm https://claude.ai/install.ps1 | iex' } },
  { id: 'codex', label: 'Codex', env: 'DEVILSHELL_CODEX', def: 'codex', newline: '\n',
    install: { unix: 'curl -fsSL https://chatgpt.com/codex/install.sh | sh', win: 'irm https://chatgpt.com/codex/install.ps1 | iex' },
    installEnv: { CODEX_NON_INTERACTIVE: '1' } },
  { id: 'agy', label: 'Antigravity CLI', env: 'DEVILSHELL_AGY', def: 'agy', newline: '\n',
    install: { unix: 'curl -fsSL https://antigravity.google/cli/install.sh | bash', win: 'irm https://antigravity.google/cli/install.ps1 | iex' } },
  // NO_BROWSER：Google 登入改成「開網址→貼回授權碼」。預設流程要瀏覽器連回伺服器的 localhost，
  // 從手機／其他電腦登入一定失敗（網址開在你的裝置上，localhost 指的卻是伺服器）
  { id: 'gemini', label: 'Gemini CLI', env: 'DEVILSHELL_GEMINI', def: 'gemini', newline: '\n',
    spawnEnv: { NO_BROWSER: 'true' } },
  { id: 'opencode', label: 'OpenCode', env: 'DEVILSHELL_OPENCODE', def: 'opencode', newline: '\n',
    install: { unix: 'curl -fsSL https://opencode.ai/v2/install | bash', win: 'npm install -g @opencode/cli' } },
  { id: 'qwen', label: 'Qwen Code', env: 'DEVILSHELL_QWEN', def: 'qwen', newline: '\n', nodeMin: 22,
    install: { unix: 'npm install -g @qwen-code/qwen-code@latest', win: 'npm install -g @qwen-code/qwen-code@latest' } },
].map((t) => ({ ...t, available: null }));
/// 依環境變數設定各工具的啟動指令（啟動時與 .env 重載時）
function applyToolCmds() {
  for (const t of TOOLS) {
    const custom = (process.env[t.env] || '').trim();
    t.cmd = custom || t.def;
    // 使用者自訂了啟動指令：不知道該怎麼裝
    t.installCmd = custom || !t.install ? null : IS_WIN ? t.install.win : t.install.unix;
  }
}
applyToolCmds();
const toolById = (id) => TOOLS.find((t) => t.id === id) || null;
// 進階：若設了 DEVILSHELL_CMD，就直接用它（忽略上面的 shell 邏輯）
const OVERRIDE_CMD = process.env.DEVILSHELL_CMD || '';
const OVERRIDE_ARGS = (process.env.DEVILSHELL_ARGS || '').trim()
  ? process.env.DEVILSHELL_ARGS.trim().split(/\s+/)
  : [];

// 偵測哪些工具有安裝（給前端只列出裝了的）。
// 用 login＋interactive shell 查，才吃得到 .zshrc 裡的 PATH（例如 nvm 裝的 codex、gemini）。
// 偵測失敗（逾時等）時 available 維持 null＝未知，前端照樣列出。
let toolsCheckedAt = 0;
function detectTools() {
  toolsCheckedAt = Date.now();
  const { execFile } = require('child_process');
  const names = [...new Set(TOOLS.map((t) => t.cmd.split(/\s+/)[0]))];
  const apply = (found) => {
    for (const t of TOOLS) t.available = found.has(t.cmd.split(/\s+/)[0]);
  };
  if (IS_WIN) {
    const found = new Set();
    let left = names.length;
    for (const n of names) {
      execFile('where.exe', [n], { timeout: 10000, windowsHide: true, env: childEnv }, (err) => {
        if (!err) found.add(n);
        if (--left === 0) apply(found);
      });
    }
    return;
  }
  const script = names
    .map((n) => `command -v '${n.replace(/'/g, `'\\''`)}' >/dev/null 2>&1 && echo "__found__ ${n}"`)
    .join('; ');
  execFile(SHELL, ['-l', '-i', '-c', `${ADD_PATH}; ${script}`], { timeout: 15000, env: childEnv }, (err, stdout) => {
    if (!stdout && err) return; // shell 本身失敗：維持未知
    const found = new Set(
      String(stdout)
        .split('\n')
        .filter((l) => l.startsWith('__found__ '))
        .map((l) => l.slice('__found__ '.length).trim())
    );
    apply(found);
  });
}

// 預設工作目錄
let DEFAULT_CWD = process.env.DEVILSHELL_CWD || os.homedir();

// 專案來源（三種可同時使用，會自動合併去重）：
//   DEVILSHELL_PROJECT_LIST：直接用環境變數列專案（最簡單）
//       格式：用逗號或分號分隔，每項可寫「名稱=路徑」或只寫「路徑」。支援 ~。
//       例：DEVILSHELL_PROJECT_LIST="官網=~/work/site, ~/work/api, 實驗=/tmp/lab"
//   DEVILSHELL_PROJECT_ROOT：自動把這個資料夾底下的子資料夾列為專案
//       可列多個（用分號或換行分隔），每個可用「路徑|層數」指定自己的掃描深度，
//       沒寫層數就用 DEVILSHELL_PROJECT_DEPTH（預設 1＝只掃第一層）。
//       例：DEVILSHELL_PROJECT_ROOT="/Volumes/Data/Work|2; ~"
//       多個時，專案名稱前面會加上母資料夾名稱（例：Work / Mac / App）以便區分
//   DEVILSHELL_PROJECTS：projects.json 路徑（手動列專案，格式見 projects.example.json）
let PROJECT_LIST, PROJECT_ROOT, PROJECT_DEPTH, PROJECT_SKIP, PROJECTS_FILE;
function applyProjectConfig() {
  PROJECT_LIST = process.env.DEVILSHELL_PROJECT_LIST || '';
  PROJECT_ROOT = process.env.DEVILSHELL_PROJECT_ROOT || '';
  // 掃描 PROJECT_ROOT 的最大深度（1＝只第一層；2＝含子資料夾…）。過深會讓清單過大、每次連線變慢。
  PROJECT_DEPTH = Math.max(1, parseInt(process.env.DEVILSHELL_PROJECT_DEPTH || '1', 10) || 1);
  // 掃描時略過的雜訊資料夾（不分大小寫）
  PROJECT_SKIP = new Set(
    ['node_modules', '.git', '$RECYCLE.BIN', 'System Volume Information', '.svn', '.hg', 'dist', 'build', '.cache']
      .map((s) => s.toLowerCase())
  );
  // 額外要略過的資料夾名稱（逗號/分號分隔，不分大小寫），例如掃 C:\ 時排除 Windows、Program Files
  for (const s of (process.env.DEVILSHELL_PROJECT_EXCLUDE || '').split(/[,;\n]/)) {
    if (s.trim()) PROJECT_SKIP.add(s.trim().toLowerCase());
  }
  PROJECTS_FILE = process.env.DEVILSHELL_PROJECTS || path.join(__dirname, 'projects.json');
}
applyProjectConfig();

// 存取權杖：未設定就隨機產生一組並印出來
let TOKEN = process.env.DEVILSHELL_TOKEN || crypto.randomBytes(16).toString('hex');

// 補強 PATH，確保能找到 ~/.local/bin 之類的 claude
const EXTRA_PATH = [
  path.join(os.homedir(), '.local', 'bin'),
  '/opt/homebrew/bin',
  '/usr/local/bin',
];
// 各工具官方安裝程式的安裝位置：剛裝好時還不在 PATH 裡（要重新登入才生效），所以補在最後面
const TOOL_PATH = IS_WIN
  ? [
      process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'agy', 'bin'),
      process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, 'Programs', 'OpenAI', 'Codex', 'bin'),
      process.env.APPDATA && path.join(process.env.APPDATA, 'npm'),
    ].filter(Boolean)
  : [path.join(os.homedir(), '.local', 'bin'), path.join(os.homedir(), '.opencode', 'bin')];
const shQuote = (x) => `'${x.replace(/'/g, `'\\''`)}'`;
const psQuote = (x) => `'${x.replace(/'/g, "''")}'`;
// login shell 的設定檔可能會重設 PATH，所以在裡面再補一次（bash／zsh／fish 都吃這個寫法）
const ADD_PATH = IS_WIN ? '' : `export PATH="$PATH":${shQuote(TOOL_PATH.join(':'))}`;
const childEnv = { ...process.env };
// Windows 的變數名稱通常是 Path；複製成一般物件後不再不分大小寫，
// 直接讀 childEnv.PATH 會是 undefined。先找出實際的 key 再統一成 PATH。
const pathKey = Object.keys(childEnv).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
const origPath = childEnv[pathKey] || '';
if (pathKey !== 'PATH') delete childEnv[pathKey];
// 用平台對應的分隔符（Windows 是 ';'，POSIX 是 ':'）串接 PATH
childEnv.PATH = [...EXTRA_PATH, origPath, ...TOOL_PATH].filter(Boolean).join(path.delimiter);
childEnv.TERM = 'xterm-256color';
// 服務如果是從 Claude Code 裡啟動或重啟的，會帶到它的內部變數。傳給終端機的話，
// 裡面的 claude 會以為自己是子程序而「不存對話紀錄」。只留使用者自己的設定
for (const k of Object.keys(childEnv)) {
  if (/^(CLAUDECODE$|CLAUDE_CODE_(CHILD|ENTRYPOINT|EXECPATH|MESSAGING|SESSION)|CLAUDE_PID$|CLAUDE_EFFORT$|AI_AGENT$)/.test(k)) delete childEnv[k];
}
detectTools();

// ---------- 專案白名單 ----------
function buildProjects(lang) {
  const out = [];
  const seen = new Set();
  const add = (name, p) => {
    try {
      const rp = fs.realpathSync(p.replace(/^~(?=$|[\\/])/, os.homedir()));
      if (seen.has(rp)) return;
      if (!fs.statSync(rp).isDirectory()) return;
      seen.add(rp);
      out.push({ name, path: rp });
    } catch {}
  };

  // 永遠提供家目錄
  add(text(M('home'), lang), os.homedir());

  // 新聊天的資料夾（有用過才列）：可以上傳、下載檔案
  add('DevilShell Chat', CHAT_DIR);

  // 來源一：環境變數 DEVILSHELL_PROJECT_LIST
  if (PROJECT_LIST) {
    for (const item of PROJECT_LIST.split(/[,;\n]/)) {
      const s = item.trim();
      if (!s) continue;
      const eq = s.indexOf('=');
      if (eq > 0) {
        add(s.slice(0, eq).trim(), s.slice(eq + 1).trim());
      } else {
        add(path.basename(s), s);
      }
    }
  }

  // 來源二：自動掃描母資料夾（每個遞迴到各自的層數，預設 PROJECT_DEPTH）
  if (PROJECT_ROOT) {
    // prefix 讓第 2 層以上顯示相對路徑（例如 "Work / Website"）較好辨識
    const scan = (dir, depth, prefix) => {
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch (e) {
        console.warn('[projects] 無法掃描', dir, '：', e.message);
        return;
      }
      for (const d of entries) {
        if (!d.isDirectory()) continue;
        if (d.name.startsWith('.') || d.name.startsWith('$')) continue;
        if (PROJECT_SKIP.has(d.name.toLowerCase())) continue;
        const full = path.join(dir, d.name);
        const label = prefix ? `${prefix} / ${d.name}` : d.name;
        add(label, full);
        if (depth > 1) scan(full, depth - 1, label);
      }
    };
    const roots = PROJECT_ROOT.split(/[;\n]/)
      .map((r) => r.trim())
      .filter(Boolean)
      .map((r) => {
        // 「路徑|層數」：層數只在 | 後面是數字時才算，否則整段當路徑
        const m = /^(.*)\|\s*(\d+)\s*$/.exec(r);
        const dir = (m ? m[1] : r).trim().replace(/^~(?=$|[\\/])/, os.homedir());
        return { dir, depth: m ? Math.max(1, parseInt(m[2], 10)) : PROJECT_DEPTH };
      });
    for (const r of roots) {
      // 多個母資料夾時加上它的名稱當前綴（兩邊都有 My Mac Project 之類的同名資料夾才分得出來）
      scan(r.dir, r.depth, roots.length > 1 ? path.basename(r.dir) || r.dir : '');
    }
  }

  // 來源三：projects.json
  try {
    if (fs.existsSync(PROJECTS_FILE)) {
      const arr = JSON.parse(fs.readFileSync(PROJECTS_FILE, 'utf8'));
      if (Array.isArray(arr)) {
        for (const it of arr) {
          if (it && it.path) add(it.name || path.basename(it.path), it.path);
        }
      }
    }
  } catch (e) {
    console.warn('[projects] 無法讀取 projects.json：', e.message);
  }

  return out;
}

// 「新聊天」專用的資料夾：不屬於任何專案的對話都在這裡
let CHAT_DIR = process.env.DEVILSHELL_CHAT_DIR || path.join(os.homedir(), 'DevilShell', 'Chat');
function chatDir() {
  try {
    fs.mkdirSync(CHAT_DIR, { recursive: true });
    return fs.realpathSync(CHAT_DIR);
  } catch (e) {
    console.log(`[chat] 無法建立 ${CHAT_DIR}：${e.message}`);
    return DEFAULT_CWD;
  }
}

// 驗證前端送來的專案路徑是否在白名單內，回傳可用的 cwd
// exact＝devilshell claude／codex 在電腦上執行時的資料夾，不受白名單限制
// （能連 /pty 的人本來就有完整的 shell，可以 cd 到任何地方）
function resolveCwd(requestedPath, exact) {
  if (exact) {
    try {
      const rp = fs.realpathSync(exact);
      if (fs.statSync(rp).isDirectory()) return rp;
    } catch {}
  }
  if (!requestedPath) return DEFAULT_CWD;
  let rp;
  try {
    rp = fs.realpathSync(requestedPath);
  } catch {
    return DEFAULT_CWD;
  }
  const allowed = new Set(buildProjects().map((p) => p.path));
  return allowed.has(rp) ? rp : DEFAULT_CWD;
}

// ---------- token 比對（時間安全）----------
function tokenOk(given) {
  if (typeof given !== 'string') return false;
  const a = Buffer.from(given);
  const b = Buffer.from(TOKEN);
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

// token 可放在 Authorization: Bearer <token>（App 用，不會出現在網址與 log），
// 或 query ?token=（網頁版用；瀏覽器的 WebSocket 不能自訂 header）
function bearerToken(header) {
  const m = /^Bearer\s+(.+)$/i.exec(String(header || ''));
  return m ? m[1].trim() : null;
}
function reqTokenOk(req) {
  return tokenOk(bearerToken(req.headers.authorization) ?? req.query.token);
}

// 協議版本：WebSocket / API 不相容變更時加 1。App 連線時帶 ?v=，比伺服器新就拒絕（close 4002）
const PROTOCOL_VERSION = 1;
const APP_VERSION = (() => {
  try {
    return require('./package.json').version;
  } catch {
    return '0.0.0';
  }
})();

// ---------- 推播通知（見 push.js）----------
const push = createPush((m) => console.log(`[${new Date().toISOString()}] ${m}`));
// claude 的 hooks（scripts/claude-hook.js）呼叫 /api/notify 用的密鑰：每次啟動隨機產生，
// 只透過 pty 的環境變數交給 session 裡的程式，外部（含經 tailscale serve 從 127.0.0.1 進來的請求）拿不到
const HOOK_SECRET = crypto.randomBytes(24).toString('hex');
const HOOK_SCRIPT = path.join(__dirname, 'scripts', 'claude-hook.js');
const NOTIFY_HOST = HOSTS.find((h) => h === '127.0.0.1' || h === 'localhost') ||
  (HOST === '0.0.0.0' || HOST === '::' ? '127.0.0.1' : HOST);
const NOTIFY_URL = `http://${NOTIFY_HOST}:${PORT}/api/notify`;

// ---------- HTTP / 靜態檔 / API ----------
const app = express();
app.disable('x-powered-by');

// ---------- 公開網路警告（見 exposure.js）----------
const exposure = bindExposure(HOSTS);
let publicSeen = false;                  // 這次啟動後，有沒有人從公開網路連進來
function warnPublic(lines) {
  const bar = '!'.repeat(60);
  console.warn(['', bar, ...lines.map((l) => `  ${l}`), bar, ''].join('\n'));
}
function notePublic(req) {
  if (publicSeen || !requestIsPublic(req)) return;
  publicSeen = true;
  warnPublic([
    '⚠️ 有人從公開的網際網路連到這台伺服器 / Someone reached this server from the public internet',
    '拿到 token 的人就能控制這台電腦。請關掉路由器轉送、Tunnel 或 Funnel，改用 Tailscale。',
    'Anyone with the token can control this computer. Turn off port forwarding, tunnels or Funnel, and use Tailscale.',
  ]);
}
function warnExposure() {
  if (exposure.level === 'public') {
    warnPublic([
      `⚠️ 這台伺服器開在公開的 IP 上 / This server listens on a public IP: ${exposure.addresses.join(', ')}`,
      '網際網路上的人可能連得到；拿到 token 的人就能控制這台電腦，連線也沒有加密。',
      'People on the internet may reach it. Anyone with the token can control this computer, and traffic is not encrypted.',
      '請改成只監聽 Tailscale 位址 / Listen on your Tailscale address only.',
    ]);
  } else if (exposure.level === 'lan') {
    console.warn('⚠️ 同一個網路的裝置都連得到，連線沒有加密 / Any device on this network can reach it, and traffic is not encrypted.');
  }
}
app.use((req, res, next) => { notePublic(req); next(); });

// 伺服器資訊（需 token）：App 用來測試連線與檢查相容性
app.get('/api/info', (req, res) => {
  if (!reqTokenOk(req)) return res.status(401).json({ error: 'unauthorized' });
  res.json({
    name: 'devilshell',
    version: APP_VERSION,
    protocol: PROTOCOL_VERSION,
    hostname: os.hostname(),
    platform: process.platform,
    sessionTtlMin: SESSION_TTL_MIN,
    sessionBufferChars: SESSION_BUFFER_CHARS,
    maxUploadBytes: MAX_UPLOAD,
    chat: true,
    publicAccess: exposure.level === 'public' || publicSeen,
    relay: relayAgent ? { state: relayAgent.status.state } : null,
    push: { configured: push.configured, error: push.configErrorText(langOf(req)), devices: push.deviceCount },
  });
});

// 推播：註冊裝置（需 token）。body JSON：
//   { deviceToken, environment: 'sandbox'|'production', clientServerId, name,
//     prefs: { stop, notification, ended, expiring, onlyWhenDetached } }
app.post('/api/devices', express.json({ limit: '16kb' }), (req, res) => {
  if (!reqTokenOk(req)) return res.status(401).json({ error: 'unauthorized' });
  try {
    const d = push.register(req.body || {});
    console.log(`[${new Date().toISOString()}] [push] 註冊裝置 ${d.name || d.deviceToken.slice(0, 8)}（${d.environment}）`);
    res.json({ ok: true, configured: push.configured, error: push.configErrorText(langOf(req)) });
  } catch (e) {
    res.status(400).json({ error: e.message });
  }
});

// 推播：取消註冊（需 token）?deviceToken=
app.delete('/api/devices', (req, res) => {
  if (!reqTokenOk(req)) return res.status(401).json({ error: 'unauthorized' });
  res.json({ ok: push.unregister(req.query.deviceToken) });
});

// 推播：送一則測試通知給這台裝置（需 token）?deviceToken=
app.post('/api/devices/test', async (req, res) => {
  if (!reqTokenOk(req)) return res.status(401).json({ error: 'unauthorized' });
  const r = await push.test(req.query.deviceToken);
  if (r.status === 200) return res.json({ ok: true });
  res.status(r.status === 404 ? 404 : 502).json({ error: r.reason || `APNs ${r.status}` });
});

// claude hooks 回報事件（只接受帶正確 X-DevilShell-Hook 密鑰的請求，見 scripts/claude-hook.js）。
// body JSON：{ sessionId, event: 'stop'|'notification', message }
app.post('/api/notify', express.json({ limit: '16kb' }), (req, res) => {
  const given = String(req.headers['x-devilshell-hook'] || '');
  const a = Buffer.from(given);
  const b = Buffer.from(HOOK_SECRET);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(401).json({ error: 'unauthorized' });
  const { sessionId, event, message, code, tool, wants, transcript: file, cwd, pid } = req.body || {};
  if (event !== 'stop' && event !== 'notification' && event !== 'start' && event !== 'exit' && event !== 'installed') return res.status(400).json({ error: 'unknown event' });
  const s = sessions.get(String(sessionId || ''));
  if (!s) return res.status(404).json({ error: 'session not found' });
  if (event === 'installed') {
    res.json({ ok: true });
    return detectTools();
  }
  // 舊版 hook 沒帶 pid：照舊處理
  if (!Number.isInteger(pid) || pid <= 0) {
    res.json({ ok: true });
    return hookEvent(s, req.body);
  }
  // 先查程式清單再回應：hook 還在等回應，它和上層的 AI 都還在清單裡
  listProcesses((procs) => {
    const nested = nestedAi(procs, pid, s.term.pid, event, AI_NAMES);
    res.json({ ok: true, ignored: nested || undefined });
    if (!nested && sessions.has(s.id)) hookEvent(s, req.body);
  });
});

function hookEvent(s, body) {
  const { event, message, code, tool, wants, transcript: file, cwd } = body || {};
  if (event === 'exit') return aiExited(s, s.tool, Number.isInteger(code) ? code : null);
  const msg = typeof message === 'string' ? message.slice(0, 200) : undefined;
  // 沒帶工具名稱＝claude
  const log = transcript.supports(tool || 'claude') && transcript.validPath(file) ? { tool: tool || 'claude', file, cwd } : null;
  // AI 剛打開、接回或 /clear：只記下紀錄檔在哪，不通知
  if (event === 'start') {
    setTranscript(s, log && { tool: log.tool, file: log.file }, log && log.cwd);
    return;
  }
  if (tool === 'codex') {
    const name = event === 'notification' && /^[\w.:-]{1,60}$/.test(String(wants || '')) ? String(wants) : null;
    return codexHook(s, event, name ? M('wantsTool', { name }) : msg, log);
  }
  acceptHook(s, event, msg, tool, log);
}

/// AI 已經不在了：前端回到終端機畫面
function endChat(s) {
  if (!s.chatLive) return;
  s.chatLive = false;
  saveSessions(REMOVE_DELAY);
  sendJson(s.ws, { t: 'chat', tool: null });
}

/// 聊天畫面送出的話：先確認 AI 真的還在跑，否則會變成在 shell 執行指令
function chatInput(s, data) {
  listProcesses((procs) => {
    if (!sessions.has(s.id)) return;
    if (!inspect(procs, s.term.pid, AI_NAMES).ai) {
      endChat(s);
      sendJson(s.ws, { t: 'chatRefused', text: data });
      return;
    }
    sendText(s, data);
  });
}

/// 送一則文字再按 Enter：文字與 Enter 分兩次送；多行用貼上標記包起來，AI 才會當成一則訊息
function sendText(s, data) {
  s.lastInput = Date.now();
  s.attention = false;
  s.term.write(data.includes('\n') ? `\x1b[200~${data}\x1b[201~` : data);
  setTimeout(() => { if (sessions.has(s.id)) s.term.write('\r'); }, 80);
}

/// 記下這個終端機的 AI 對話紀錄在哪，並告訴前端可以用聊天畫面
function setTranscript(s, log, cwd) {
  if (!log) return;
  const changed = !s.transcript || s.transcript.file !== log.file;
  // 對話是在哪個資料夾開始的（使用者可能先 cd 過）
  if (changed && typeof cwd === 'string' && path.isAbsolute(cwd)) s.aiCwd = cwd;
  s.transcript = log;
  const wasLive = s.chatLive;
  s.chatLive = true;
  s.chatGone = 0;
  s.resumeLog = null;
  if (changed || !wasLive) saveSessions();
  sendJson(s.ws, { t: 'chat', tool: log.tool });
}

function acceptHook(s, event, msg, tool, log) {
  if (!sessions.has(s.id)) return;
  setTranscript(s, log && { tool: log.tool, file: log.file }, log && log.cwd);
  s.hookAt = Date.now();
  clearTimeout(s.bellTimer);
  // 沒帶工具名稱＝claude（舊版 hook）
  const t = toolById(tool);
  sendPush(event, s, msg, t ? M(event === 'stop' ? 'done' : 'needsYou', { tool: t.label }) : undefined);
}

// Codex 的共用背景程式會沿用「第一個啟動它的終端機」的環境變數，別處的 Codex 完成時也會報成這個終端機。
// 所以先確認：這個終端機真的有 Codex 在跑，而且它沒有使用背景程式。
function codexHook(s, event, msg, log) {
  listProcesses((procs) => {
    const r = inspect(procs, s.term.pid, AI_NAMES);
    const own = r.ai === 'codex' && (/--no-daemon\b/.test(r.aiArgs) || !hasCodexDaemon(procs));
    if (own) return acceptHook(s, event, msg, 'codex', log);
    console.log(`[${new Date().toISOString()}] [push] 略過 Codex 背景程式的 ${event}（不確定是哪個終端機）`);
  });
}

// 專案清單 API（需 token）
app.get('/api/projects', (req, res) => {
  if (!reqTokenOk(req)) return res.status(401).json({ error: 'unauthorized' });
  // 預設不自動啟動 claude：一連上先停在 shell，像本機 Terminal 一樣自己 cd / 啟動
  // 工具清單順便更新安裝狀態（背景執行，這次回應用上次的結果）
  if (Date.now() - toolsCheckedAt > 60 * 1000) detectTools();
  res.json({
    projects: buildProjects(langOf(req)),
    autostartDefault: false,
    chat: true,
    // install＝沒裝時可以執行的安裝指令（顯示給使用者確認用）；沒有就是 null
    tools: TOOLS.map(({ id, label, available, installCmd }) => ({ id, label, available, install: installCmd })),
  });
});

// 上傳檔案到白名單專案目錄或其子資料夾（需 token）。請求 body 就是檔案原始位元組，
// 檔名與目的地用 query 帶（?token=&project=&dir=&name=），不引入 multipart 套件。
// dir 是相對於專案根目錄的子資料夾（可省略＝根目錄），解析後必須仍落在專案目錄內。
let MAX_UPLOAD = parseInt(process.env.DEVILSHELL_MAX_UPLOAD || String(200 * 1024 * 1024), 10);
app.post('/api/upload', (req, res) => {
  if (!reqTokenOk(req)) return res.status(401).json({ error: 'unauthorized' });

  // 目的地必須是白名單內的專案路徑（沿用 buildProjects 的白名單，防止寫到任意位置）
  const root = resolveAllowedDir(req.query.project);
  if (!root) return res.status(403).json({ error: 'project not allowed' });
  // 不存在或在專案外面都拒絕（不區分，避免探測專案外的路徑）
  const destDir = resolveInside(root, req.query.dir);
  if (!destDir) return res.status(403).json({ error: 'invalid dir (not found or outside project)' });
  try {
    if (!fs.statSync(destDir).isDirectory()) return res.status(400).json({ error: 'not a directory' });
  } catch {
    return res.status(404).json({ error: 'dir not found' });
  }

  // 檔名：只取 basename、過濾不安全字元，避免路徑穿越
  const raw = path.basename(String(req.query.name || ''));
  const name = raw.replace(/[\x00-\x1f<>:"/\\|?*]/g, '_').trim();
  if (!name || name === '.' || name === '..') return res.status(400).json({ error: 'invalid name' });

  // 同名自動加序號，不覆蓋既有檔
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);
  let target = path.join(destDir, name);
  for (let i = 1; fs.existsSync(target); i++) target = path.join(destDir, `${base} (${i})${ext}`);
  // 再次確認仍落在 destDir 底下
  if (path.dirname(target) !== destDir) return res.status(400).json({ error: 'bad path' });

  let size = 0;
  let aborted = false;
  const out = fs.createWriteStream(target);
  const cleanup = () => { try { fs.unlinkSync(target); } catch {} };
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size > MAX_UPLOAD && !aborted) {
      aborted = true;
      out.destroy();
      cleanup();
      req.destroy();
      if (!res.headersSent) res.status(413).json({ error: 'file too large' });
    }
  });
  out.on('error', () => {
    if (aborted) return;
    cleanup();
    if (!res.headersSent) res.status(500).json({ error: 'write failed' });
  });
  out.on('finish', () => {
    if (aborted) return;
    console.log(`[${new Date().toISOString()}] 上傳 from ${req.socket.remoteAddress} -> ${target}（${size} bytes）`);
    res.json({ ok: true, path: target, name: path.basename(target), size });
  });
  req.pipe(out);
});

// ---- 貼上圖片 ----
// claude 的 Ctrl+V 貼圖讀的是「伺服器這台」的剪貼簿，遠端用戶端的圖片過不來。
// 所以網頁版／App 貼上圖片時先上傳到這裡，再把回傳的路徑貼進 claude（claude 看到圖片路徑會讀取該圖）。
// 存在系統暫存資料夾，不放進專案；超過 PASTE_KEEP_MS 的舊檔定期清掉。
const PASTE_DIR = path.join(os.tmpdir(), 'devilshell-paste');
const PASTE_KEEP_MS = 7 * 24 * 60 * 60 * 1000;
const PASTE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp']);

function cleanupPasteDir() {
  let names;
  try {
    names = fs.readdirSync(PASTE_DIR);
  } catch {
    return; // 還沒建立
  }
  const cutoff = Date.now() - PASTE_KEEP_MS;
  for (const n of names) {
    const f = path.join(PASTE_DIR, n);
    try {
      if (fs.statSync(f).mtimeMs < cutoff) fs.unlinkSync(f);
    } catch {}
  }
}
cleanupPasteDir();
setInterval(cleanupPasteDir, 6 * 60 * 60 * 1000).unref();

app.post('/api/paste-image', (req, res) => {
  if (!reqTokenOk(req)) return res.status(401).json({ error: 'unauthorized' });

  // 副檔名：依 ?name= 的副檔名，否則依 Content-Type；只收圖片
  const fromName = path.extname(String(req.query.name || '')).toLowerCase();
  const fromType = { 'image/png': '.png', 'image/jpeg': '.jpg', 'image/gif': '.gif', 'image/webp': '.webp' }[
    String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase()
  ];
  const ext = PASTE_EXTS.has(fromName) ? fromName : fromType;
  if (!ext) return res.status(415).json({ error: 'only png / jpg / gif / webp images' });

  try {
    fs.mkdirSync(PASTE_DIR, { recursive: true });
  } catch {
    return res.status(500).json({ error: 'cannot create paste dir' });
  }
  // 檔名不含空白（路徑貼進 claude 比較單純）：paste-20261201-153012-a1b2c3.png
  const stamp = new Date().toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 15);
  const target = path.join(PASTE_DIR, `paste-${stamp}-${crypto.randomBytes(3).toString('hex')}${ext}`);

  let size = 0;
  let aborted = false;
  const out = fs.createWriteStream(target, { flags: 'wx' });
  const cleanup = () => { try { fs.unlinkSync(target); } catch {} };
  req.on('data', (chunk) => {
    size += chunk.length;
    if (size > MAX_UPLOAD && !aborted) {
      aborted = true;
      out.destroy();
      cleanup();
      req.destroy();
      if (!res.headersSent) res.status(413).json({ error: 'file too large' });
    }
  });
  out.on('error', () => {
    if (aborted) return;
    cleanup();
    if (!res.headersSent) res.status(500).json({ error: 'write failed' });
  });
  out.on('finish', () => {
    if (aborted) return;
    if (size === 0) {
      cleanup();
      return res.status(400).json({ error: 'empty image' });
    }
    console.log(`[${new Date().toISOString()}] 貼上圖片 from ${req.socket.remoteAddress} -> ${target}（${size} bytes）`);
    res.json({ ok: true, path: target, name: path.basename(target), size });
  });
  req.pipe(out);
});

// 共用：把 query.project 解析成白名單內的專案目錄，否則回傳 null
function resolveAllowedDir(project) {
  let dir;
  try {
    dir = fs.realpathSync(String(project || ''));
  } catch {
    return null;
  }
  return new Set(buildProjects().map((p) => p.path)).has(dir) ? dir : null;
}

// 共用：把相對子路徑 rel 解析成 root 底下的實際路徑（跟隨連結後）；
// 不存在或跑到 root 外面（路徑穿越 / 連結指到外面）就回傳 null
function resolveInside(root, rel) {
  let full;
  try {
    full = fs.realpathSync(path.resolve(root, String(rel || '')));
  } catch {
    return null;
  }
  const base = root.endsWith(path.sep) ? root : root + path.sep;
  return full === root || full.startsWith(base) ? full : null;
}

// 列出專案目錄（或其子資料夾 ?dir=相對路徑）的資料夾與檔案（需 token），供「下載」視窗瀏覽。
// 子路徑解析後必須仍落在白名單專案目錄內，防止路徑穿越。
app.get('/api/files', (req, res) => {
  if (!reqTokenOk(req)) return res.status(401).json({ error: 'unauthorized' });
  const root = resolveAllowedDir(req.query.project);
  if (!root) return res.status(403).json({ error: 'project not allowed' });
  let dir;
  try {
    dir = fs.realpathSync(path.resolve(root, String(req.query.dir || '')));
  } catch {
    return res.status(404).json({ error: 'not found' });
  }
  if (dir !== root && !dir.startsWith(root + path.sep)) {
    return res.status(403).json({ error: 'outside project' });
  }
  const dirs = [];
  const files = [];
  try {
    for (const d of fs.readdirSync(dir, { withFileTypes: true })) {
      try {
        // 用 stat（會跟隨連結）判斷類型，junction / symlink 指向的資料夾也算資料夾
        const st = fs.statSync(path.join(dir, d.name));
        if (st.isDirectory()) dirs.push({ name: d.name, mtime: st.mtimeMs });
        else if (st.isFile()) files.push({ name: d.name, size: st.size, mtime: st.mtimeMs });
      } catch {}
    }
  } catch {
    return res.status(500).json({ error: 'cannot read dir' });
  }
  dirs.sort((a, b) => a.name.localeCompare(b.name)); // 資料夾依名稱
  files.sort((a, b) => b.mtime - a.mtime); // 檔案最新的在前
  // rel：相對於專案根目錄、用 / 分隔，前端用來組下一層路徑與麵包屑
  const rel = path.relative(root, dir).split(path.sep).join('/');
  res.json({ dir: rel, dirs, files });
});

// 下載專案目錄底下的檔案（需 token）。name 可含相對子路徑（例：dist/app.zip），
// 但解析後必須仍落在白名單專案目錄內，防止路徑穿越。
app.get('/api/download', (req, res) => {
  if (!reqTokenOk(req)) return res.status(401).json({ error: 'unauthorized' });
  const dir = resolveAllowedDir(req.query.project);
  if (!dir) return res.status(403).json({ error: 'project not allowed' });
  const rel = String(req.query.name || '');
  if (!rel) return res.status(400).json({ error: 'missing name' });
  let full;
  try {
    full = fs.realpathSync(path.resolve(dir, rel));
  } catch {
    return res.status(404).json({ error: 'not found' });
  }
  if (full !== dir && !full.startsWith(dir + path.sep)) {
    return res.status(403).json({ error: 'outside project' });
  }
  let st;
  try {
    st = fs.statSync(full);
  } catch {
    return res.status(404).json({ error: 'not found' });
  }
  if (!st.isFile()) return res.status(400).json({ error: 'not a file' });
  console.log(`[${new Date().toISOString()}] 下載 from ${req.socket.remoteAddress} -> ${full}（${st.size} bytes）`);
  res.download(full, path.basename(full));
});

app.use(express.static(path.join(__dirname, 'public')));
// 終端機元件由自己提供，不從外部網站載入
for (const [url, file] of [
  ['/vendor/xterm.css', '@xterm/xterm/css/xterm.css'],
  ['/vendor/xterm.js', '@xterm/xterm/lib/xterm.js'],
  ['/vendor/addon-fit.js', '@xterm/addon-fit/lib/addon-fit.js'],
  ['/vendor/addon-web-links.js', '@xterm/addon-web-links/lib/addon-web-links.js'],
]) app.get(url, (req, res) => res.sendFile(require.resolve(file)));

const server = http.createServer(app);

// ---------- WebSocket（PTY 橋接）----------
const wss = new WebSocketServer({ noServer: true });

server.on('upgrade', (req, socket, head) => {
  notePublic(req);
  let url;
  try {
    url = new URL(req.url, `http://${req.headers.host}`);
  } catch {
    socket.destroy();
    return;
  }
  if (url.pathname !== '/pty') {
    socket.destroy();
    return;
  }
  if (!tokenOk(bearerToken(req.headers.authorization) ?? url.searchParams.get('token'))) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) =>
    wss.emit('connection', ws, req, url.searchParams)
  );
});

// ---------- Session 保留（斷線不關 pty，重連可接回）----------
// WebSocket 斷線時 pty（PowerShell / claude）繼續跑，輸出先存在記憶體；
// 同一個 session id 重連就接回去並補送斷線期間的輸出。
// 斷線超過 SESSION_TTL_MIN 分鐘沒人接回才真的關掉（0＝斷線立刻關，舊行為）。
// 注意：session 存在 node 記憶體裡，服務重啟後全部消失。
let SESSION_TTL_MIN = Math.max(0, parseFloat(process.env.DEVILSHELL_SESSION_TTL_MIN || '180') || 0);
// 每個 session 保留最近多少字元的輸出（重新整理網頁時用來重建畫面）
const SESSION_BUFFER_CHARS = Math.max(
  64 * 1024,
  parseInt(process.env.DEVILSHELL_SESSION_BUFFER || String(2 * 1024 * 1024), 10) || 0
);
const sessions = new Map(); // id -> session

// ---------- 服務重啟後自動接回（見 restore.js）----------
const store = createStore(process.env.DEVILSHELL_SESSIONS_FILE || path.join(__dirname, 'sessions.json'));
const restorable = new Map(); // id -> 上次服務留下、還沒接回的終端機
const ADD_DELAY = 500;
const REMOVE_DELAY = 8000;

function savedEntry(s) {
  // AI 還在跑才接回對話；已經離開的只重開終端機
  const log = s.transcript && (s.chatLive || (s.ai && s.ai === s.transcript.tool)) ? s.transcript : null;
  return {
    id: s.id, project: s.project, cwd: (log && s.aiCwd) || s.cwd, title: s.title || null,
    created: s.created, detachedAt: s.detachedAt || Date.now(), tool: s.tool, notifyOnce: s.notifyOnce, log,
  };
}
const snapshot = () => [...restorable.values(), ...[...sessions.values()].map(savedEntry)];
const saveSessions = (delay = ADD_DELAY) => store.schedule(snapshot, delay);
// 離線時間最久的那些可能已經超過保留時間
const stillKept = (e) => SESSION_TTL_MIN > 0 && Date.now() - (e.detachedAt || 0) < SESSION_TTL_MIN * 60 * 1000;
for (const e of store.load()) if (stillKept(e)) restorable.set(e.id, e);
setInterval(() => {
  for (const e of restorable.values()) if (!stillKept(e)) restorable.delete(e.id);
  saveSessions();
}, 60 * 1000).unref();
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(sig, () => {
    store.close();
    process.exit(0);
  });
}

// 伺服器 → 瀏覽器的訊息一律是 JSON：
//   {t:'o', d}                         終端機輸出
//   {t:'session', id, resumed, project, title, pos} 連上哪個 session（resumed＝接回既有的；title＝自訂名稱；
//                                      pos＝接著送來的輸出從第幾個字元開始，見 attach）
//   {t:'exit', code}                   pty 結束，session 已刪除
function sendJson(ws, obj) {
  if (ws && ws.readyState === ws.OPEN) ws.send(JSON.stringify(obj));
}

function appendOutput(s, data) {
  s.chunks.push(data);
  s.bufLen += data.length;
  // 超過上限就從最舊的整塊丟掉（bufStart 記錄目前保留的第一個字元在整段輸出中的位置）
  while (s.bufLen > SESSION_BUFFER_CHARS && s.chunks.length > 1) {
    const old = s.chunks.shift();
    s.bufLen -= old.length;
    s.bufStart += old.length;
  }
}

function destroySession(s, reason) {
  if (!sessions.has(s.id)) return;
  sessions.delete(s.id);
  saveSessions(REMOVE_DELAY);
  clearTimeout(s.expireTimer);
  clearTimeout(s.warnTimer);
  clearTimeout(s.bellTimer);
  screen.dispose(s);
  console.log(`[${new Date().toISOString()}] 關閉 session ${s.id.slice(0, 8)}（${reason}），剩 ${sessions.size} 個`);
  killProcessTree(s.term.pid);
  try {
    s.term.kill();
  } catch {}
}

// Windows：node-pty 的 kill 要靠子程序 AttachConsole 查出 shell 底下的程式再逐一關掉，
// 但在 Windows 服務（session 0）裡 AttachConsole 會失敗，結果只關掉 shell，claude.exe 等子程式變成孤兒。
// 所以先用 taskkill /T 依父子關係把整棵程式樹關掉，再交給 node-pty 收尾（釋放 ConPTY handle）。
function killProcessTree(pid) {
  if (!IS_WIN || !pid) return;
  try {
    require('child_process').execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
      timeout: 10000,
    });
  } catch {
    // 程式已經結束（taskkill 回傳非 0）就忽略
  }
}

// 把 ws 接到 session 上。since＝瀏覽器已經收到的輸出字元數（同一頁重連時用），
// 沒帶或補不齊就清畫面重播保留的全部輸出。
function attach(s, ws, since, resumed) {
  clearTimeout(s.expireTimer);
  clearTimeout(s.warnTimer);
  s.expireTimer = null;
  s.warnTimer = null;
  s.detachedAt = null;
  if (s.ws && s.ws !== ws) {
    // 別的視窗/舊連線正接著：踢掉它（4001＝被接手，瀏覽器不要自動重連搶回去）
    const old = s.ws;
    s.ws = null;
    try {
      old.close(4001, 'taken over');
    } catch {}
  }
  s.ws = ws;
  ws.view = null;

  // pos＝接下來送出的輸出在整段輸出中的起點。瀏覽器若 pos 跟自己已收到的數量不同，就先清畫面再重播
  const total = s.bufStart + s.bufLen;
  const all = s.chunks.join('');
  const canContinue = Number.isFinite(since) && since >= s.bufStart && since <= total;
  const pos = canContinue ? since : s.bufStart;
  // tool／newline：前端據此決定「換行」鍵送什麼（只開 shell 時 tool 為 null，前端用 claude 的寫法）
  const tool = toolById(s.tool);
  sendJson(ws, {
    t: 'session', id: s.id, resumed, project: s.project, title: s.title || null, pos,
    tool: s.tool, newline: tool ? tool.newline : null,
    notifyOnce: s.notifyOnce, attention: s.attention,
    chat: s.transcript && s.chatLive ? s.transcript.tool : null,
  });
  const replay = all.slice(pos - s.bufStart);
  if (replay) sendJson(ws, { t: 'o', d: replay });

  ws.on('message', (raw) => {
    if (s.ws !== ws) return;
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      s.term.write(raw.toString());
      return;
    }
    if (msg.type === 'input') {
      s.lastInput = Date.now();
      s.attention = false;
      if (ws.view) ws.view.at = Date.now();
      s.term.write(msg.data);
    } else if (msg.type === 'chat') {
      const data = typeof msg.data === 'string' ? msg.data.replace(/\x1b/g, '') : '';
      if (data.trim() && data.length < 1024 * 1024) chatInput(s, data);
    } else if (msg.type === 'view') {
      // 前端回報：這個終端機是否正顯示在畫面上。idleSec＝多久沒操作就當成人不在（電腦用；手機會自動鎖定，不帶）
      const idle = Number(msg.idleSec);
      ws.view = { visible: !!msg.visible, at: Date.now(), idleMs: idle > 0 ? idle * 1000 : 0 };
      if (ws.view.visible) s.attention = false;
    } else if (msg.type === 'notifyOnce') {
      setNotifyOnce(s, !!msg.on);
    } else if (msg.type === 'resize' && msg.cols && msg.rows) {
      try {
        s.term.resize(msg.cols, msg.rows);
        s.cols = msg.cols;
        s.rows = msg.rows;
      } catch {}
    } else if (msg.type === 'end') {
      // 使用者主動結束（例如「套用並連線」換專案）：不保留，直接關
      destroySession(s, '使用者結束');
    }
  });

  ws.on('close', () => {
    if (s.ws !== ws) return; // 已被別的連線接手，不影響 session
    s.ws = null;
    if (!sessions.has(s.id)) return;
    if (SESSION_TTL_MIN <= 0) {
      destroySession(s, '斷線');
      return;
    }
    console.log(
      `[${new Date().toISOString()}] 斷線 from ${s.peer}，session ${s.id.slice(0, 8)} 保留 ${SESSION_TTL_MIN} 分鐘`
    );
    keepDetached(s);
  });
}

/// 沒有人連著：開始計時，逾時就關掉
function keepDetached(s) {
  s.detachedAt = Date.now();
  saveSessions();
  if (SESSION_TTL_MIN <= 0) return;
  s.expireTimer = setTimeout(() => destroySession(s, '斷線逾時'), SESSION_TTL_MIN * 60 * 1000);
  // 關閉前 10 分鐘提醒（保留時間夠長時才提醒）
  if (SESSION_TTL_MIN >= 20) {
    s.warnTimer = setTimeout(() => {
      sendPush('expiring', s, M('expiringSoon'));
    }, (SESSION_TTL_MIN - 10) * 60 * 1000);
  }
}

/// 推播用的 session 摘要
function pushInfo(s) {
  return {
    id: s.id,
    title: s.title || path.basename(String(s.cwd || '')) || null,
    // 有人正在看：App 設定「正在看的終端機不通知」時就不推播
    watched: isWatched(s),
    force: s.notifyOnce,
  };
}

/// 是否有人正在看這個終端機。舊版 App／網頁不會回報 view：照舊以「有連著」判斷
function isWatched(s) {
  if (!s.ws) return false;
  const v = s.ws.view;
  if (!v) return true;
  return v.visible && (!v.idleMs || Date.now() - v.at < v.idleMs);
}

function sendPush(event, s, message, title) {
  const info = pushInfo(s);
  push.notify(event, info, message, title).catch(() => {});
  // 沒有人正在看：記下來，分頁的燈號閃爍到使用者切過去為止（不管有沒有開推播）
  if (!info.watched && event !== 'expiring') {
    s.attention = true;
    sendJson(s.ws, { t: 'attention' });
  }
  // 「這次跑完通知我」：通知過一次就關掉（正在看時沒有通知，留著）
  if (s.notifyOnce && !info.watched && event !== 'expiring') setNotifyOnce(s, false);
}

// ---------- 伺服器自己的偵測（見 detect.js）----------
const AI_NAMES = {};
for (const t of TOOLS) {
  AI_NAMES[t.id] = t.id;
  // 自訂的啟動指令（例 DEVILSHELL_CLAUDE=/opt/bin/my-claude --flag）
  const b = path.win32.basename(t.cmd.split(/\s+/)[0]).replace(/\.(exe|cmd|bat|ps1)$/i, '').toLowerCase();
  if (b && !/^(node|bun|npx|env|sh|bash|zsh|cmd|powershell|pwsh|wsl)$/.test(b)) AI_NAMES[b] = t.id;
}
const BELL_WAIT_MS = 1500;        // 等一下看 hook 有沒有送同一件事
const BELL_INPUT_MS = 2000;       // 剛打字後的響鈴（例如 Tab 補完失敗）不算
const BELL_GAP_MS = 30 * 1000;    // 同一個終端機的響鈴最多多久通知一次
const EXIT_INPUT_MS = 20 * 1000;  // 剛操作過就離開＝使用者自己關的，不通知
const QUIET_AI_MS = 20 * 1000;    // AI 停止輸出多久算完成
const QUIET_MAX_MS = 3 * 60 * 1000; // 有程式在跑但一直沒輸出：等更久

/// 終端機響鈴／通知訊號
function onSignal(s, sig) {
  const now = Date.now();
  if (s.hookAt) return; // 這個終端機的 AI 有裝 hook，以 hook 為準
  if (sig.kind === 'bell' && now - s.lastInput < BELL_INPUT_MS) return;
  if (sig.kind === 'bell' && now - s.lastBell < BELL_GAP_MS) return;
  s.lastBell = now;
  clearTimeout(s.bellTimer);
  s.bellTimer = setTimeout(() => {
    if (!sessions.has(s.id) || s.hookAt) return;
    const tool = toolById(s.ai);
    if (sig.kind === 'bell') sendPush('bell', s, undefined, tool ? M('alerts', { tool: tool.label }) : undefined);
    else sendPush('bell', s, sig.body || undefined, sig.title || (tool ? tool.label : undefined));
  }, BELL_WAIT_MS);
}

/// AI 工具結束，回到 shell。code＝結束代碼（自動啟動的才知道，否則 null）
function aiExited(s, toolId, code) {
  if (!sessions.has(s.id)) return;
  const wasRunning = s.ai;
  s.ai = null;
  endChat(s);
  s.aiSeen = 0;
  s.hookAt = 0;
  // 自動啟動的會由 shell 回報一次、掃描程式又發現一次：只通知一次
  if (Date.now() - s.aiExitAt < 15000) return;
  s.aiExitAt = Date.now();
  const tool = toolById(toolId || wasRunning);
  const failed = code !== null && code !== 0 && code !== 130;
  if (!failed && Date.now() - s.lastInput < EXIT_INPUT_MS) return;
  const label = tool ? tool.label : 'AI';
  sendPush('aiExit', s, failed ? M('crashedBody', { code }) : M('exitBody'),
    M(failed ? 'crashed' : 'exited', { tool: label }));
}

function setNotifyOnce(s, on) {
  s.notifyOnce = on;
  resetQuiet(s);
  sendJson(s.ws, { t: 'notifyOnce', on });
}

function resetQuiet(s) {
  s.quietFrom = Date.now();
  s.busySeconds = new Set();
  s.sawChild = false;
}

/// 「這次跑完通知我」：開著的時候每次掃描檢查一次
function checkQuiet(s) {
  if (!s.notifyOnce && !s.autoQuiet) return;
  // 正在看：不通知，等離開後才開始算
  if (isWatched(s)) return resetQuiet(s);
  const now = Date.now();
  const quiet = now - Math.max(s.lastActive, s.quietFrom);
  if (s.ai) {
    if (s.hookAt) return; // 由 hook 通知
    if (s.busySeconds.size < 2 || quiet < QUIET_AI_MS) return;
    if (s.notifyOnce) sendPush('idle', s, M('aiQuiet'), M('idleTitle'));
    else {
      sendPush('stop', s, M('maybeDoneBody'), M('maybeDone', { tool: 'Codex' }));
      resetQuiet(s); // 有新的動靜才會再通知
    }
    return;
  }
  if (!s.notifyOnce) return;
  if (s.others > 0) {
    s.sawChild = true;
    if (s.busySeconds.size >= 2 && quiet >= QUIET_MAX_MS) sendPush('idle', s, M('quiet3min'), M('maybeFinished'));
    return;
  }
  // shell 底下的程式都結束了
  if (s.sawChild) sendPush('idle', s, M('endedBody'), M('idleTitle'));
}

const listProcesses = watchProcesses(() => sessions.size > 0, (procs) => {
  const codexDaemon = hasCodexDaemon(procs);
  for (const s of sessions.values()) {
    const r = inspect(procs, s.term.pid, AI_NAMES);
    if (!r.rootAlive) continue;
    s.others = r.others;
    // Codex 用了共用背景程式：hook 送不到這個終端機，改用「安靜下來」判斷
    const auto = r.ai === 'codex' && codexDaemon && !/--no-daemon\b/.test(r.aiArgs);
    if (auto !== s.autoQuiet) {
      s.autoQuiet = auto;
      if (auto) s.hookAt = 0;
      resetQuiet(s);
    }
    if (r.ai) {
      s.aiSeen += 1;
      s.aiGone = 0;
      // 連續兩次看到才算在跑（略過 claude --version 這類一下就結束的）
      if (s.aiSeen >= 2) s.ai = r.ai;
      // 重啟後接回的：AI 真的跑起來了，聊天畫面就能用
      if (s.resumeLog && r.ai === s.resumeLog.tool) setTranscript(s, s.resumeLog);
      s.chatGone = 0;
    } else if (s.ai) {
      // 連續兩次不見才算結束（更新後會自己重開）
      s.aiGone += 1;
      if (s.aiGone >= 2) aiExited(s, s.ai, null);
    } else {
      s.aiSeen = 0;
    }
    // 很快就結束的 AI（還沒算「在跑」）也要把聊天畫面收起來
    if (!r.ai && s.chatLive) {
      s.chatGone = (s.chatGone || 0) + 1;
      if (s.chatGone >= 2) endChat(s);
    }
    checkQuiet(s);
  }
});

// session 清單（需 token）：給前端「Session」視窗用，可從任何裝置接回別處開的 session
app.get('/api/sessions', (req, res) => {
  if (!reqTokenOk(req)) return res.status(401).json({ error: 'unauthorized' });
  const list = [...sessions.values()].map((s) => ({
    id: s.id,
    // 使用者自訂名稱（沒改過為 null，前端顯示資料夾名稱）
    title: s.title || null,
    project: s.project,
    cwd: s.cwd,
    autostart: s.autostart,
    tool: s.tool,
    created: s.created,
    lastActive: s.lastActive,
    attached: !!s.ws,
    notifyOnce: s.notifyOnce,
    // AI 在等使用者回應（權限確認、提問）；有人看過或輸入後清除
    attention: !!s.attention,
    // false＝正在跑；true＝服務重啟前的，還沒接回（要有人用 WebSocket 打開才會重開）
    restorable: false,
    peer: s.ws ? s.peer : null,
    // 斷線中的 session 何時會被關掉
    expiresAt: s.detachedAt && SESSION_TTL_MIN > 0 ? s.detachedAt + SESSION_TTL_MIN * 60 * 1000 : null,
  }));
  // 服務重啟前的：還沒接回，點了才重開
  for (const e of restorable.values()) {
    list.push({
      id: e.id, title: e.title, project: e.project || '', cwd: e.cwd, autostart: !!e.log, tool: e.tool || null,
      created: e.created || 0, lastActive: e.detachedAt || 0, attached: false, notifyOnce: !!e.notifyOnce, peer: null, restorable: true,
      expiresAt: SESSION_TTL_MIN > 0 ? e.detachedAt + SESSION_TTL_MIN * 60 * 1000 : null,
    });
  }
  list.sort((a, b) => b.lastActive - a.lastActive);
  res.json({ sessions: list, ttlMin: SESSION_TTL_MIN });
});

// 這個終端機裡 AI 的完整對話（需 token）?id= → { tool, messages: [{ role, text }], truncated }
// 還不知道紀錄檔在哪（AI 還沒完成過一輪）、工具不支援、檔案已經不在：404
app.get('/api/transcript', async (req, res) => {
  if (!reqTokenOk(req)) return res.status(401).json({ error: 'unauthorized' });
  const s = sessions.get(String(req.query.id || ''));
  if (!s || !s.transcript) return res.status(404).json({ error: 'not found' });
  const { tool, file } = s.transcript;
  try {
    const r = await transcript.read(tool, file);
    res.set('Cache-Control', 'no-store').json({ tool, ...r });
  } catch (e) {
    console.log(`[${new Date().toISOString()}] [transcript] 讀取失敗：${e.code || e.message}`);
    res.status(404).json({ error: 'not found' });
  }
});

// 聊天畫面（需 token）?id=&cursor=&wait=1 → { tool, events, cursor, reset, truncated }（見 chat.js）
// wait=1：沒有新內容就等，最多 20 秒
app.get('/api/chat', async (req, res) => {
  if (!reqTokenOk(req)) return res.status(401).json({ error: 'unauthorized' });
  const s = sessions.get(String(req.query.id || ''));
  if (!s || !s.transcript || !chat.supports(s.transcript.tool)) return res.status(404).json({ error: 'not found' });
  const cursor = String(req.query.cursor || '');
  const until = Date.now() + (req.query.wait === '1' ? 20000 : 0);
  let gone = false;
  res.on('close', () => { gone = true; });
  try {
    for (;;) {
      const { tool, file } = s.transcript;
      const r = await chat.read(tool, file, cursor);
      if (r.events.length || r.reset || r.cursor !== cursor || Date.now() >= until || !sessions.has(s.id)) {
        return res.set('Cache-Control', 'no-store').json({ tool, ...r });
      }
      await new Promise((ok) => setTimeout(ok, 400));
      if (gone) return;
    }
  } catch (e) {
    console.log(`[${new Date().toISOString()}] [chat] 讀取失敗：${e.code || e.message}`);
    if (!res.headersSent) res.status(404).json({ error: 'not found' });
  }
});

// 關閉指定 session（需 token）
// 目前畫面（需 token）?id= → { cols, rows, cursor, lines, dim }（見 screen.js）。不用接上 WebSocket，不會搶走別人正在看的 session
app.get('/api/screen', async (req, res) => {
  if (!reqTokenOk(req)) return res.status(401).json({ error: 'unauthorized' });
  const s = sessions.get(String(req.query.id || ''));
  if (!s) return res.status(404).json({ error: 'not found' });
  try {
    res.set('Cache-Control', 'no-store').json(await screen.read(s));
  } catch (e) {
    console.log(`[${new Date().toISOString()}] [screen] 失敗：${e.message}`);
    res.status(500).json({ error: 'failed' });
  }
});

// 送輸入（需 token）?id=，JSON body：{ text } 送一則訊息並按 Enter；{ keys } 原樣送出按鍵（選單用的數字、方向鍵、Enter、Esc）
app.post('/api/input', express.json({ limit: '1mb' }), (req, res) => {
  if (!reqTokenOk(req)) return res.status(401).json({ error: 'unauthorized' });
  const s = sessions.get(String(req.query.id || ''));
  if (!s) return res.status(404).json({ error: 'not found' });
  const { text, keys } = req.body || {};
  if (typeof text === 'string' && text.trim()) {
    sendText(s, text.replace(/\x1b/g, ''));
  } else if (typeof keys === 'string' && keys && keys.length <= 64) {
    s.lastInput = Date.now();
    s.attention = false;
    s.term.write(keys);
  } else {
    return res.status(400).json({ error: 'bad request' });
  }
  res.json({ ok: true });
});

// 接回服務重啟前的終端機（需 token）?id=：不用接上 WebSocket（手錶經 iPhone 用）。已經在跑的直接回 ok
app.post('/api/sessions/restore', (req, res) => {
  if (!reqTokenOk(req)) return res.status(401).json({ error: 'unauthorized' });
  const id = String(req.query.id || '');
  if (sessions.has(id)) return res.json({ ok: true });
  const saved = restorable.get(id);
  if (!saved) return res.status(404).json({ error: 'not found' });
  restorable.delete(id);
  try {
    spawnSession(new URLSearchParams(), saved, req.socket.remoteAddress, langOf(req), null);
  } catch (e) {
    console.log(`[${new Date().toISOString()}] [restore] 失敗：${e.message}`);
    return res.status(500).json({ error: 'failed' });
  }
  res.json({ ok: true });
});

app.post('/api/sessions/kill', (req, res) => {
  if (!reqTokenOk(req)) return res.status(401).json({ error: 'unauthorized' });
  const s = sessions.get(String(req.query.id || ''));
  if (!s && restorable.delete(String(req.query.id || ''))) {
    saveSessions();
    return res.json({ ok: true });
  }
  if (!s) return res.status(404).json({ error: 'not found' });
  destroySession(s, '從清單關閉');
  saveSessions();
  res.json({ ok: true });
});

// 幫 session 取名（需 token）：?id=&title=，title 空白＝清除自訂名稱。最多 80 字
app.post('/api/sessions/rename', (req, res) => {
  if (!reqTokenOk(req)) return res.status(401).json({ error: 'unauthorized' });
  const s = sessions.get(String(req.query.id || '')) || restorable.get(String(req.query.id || ''));
  if (!s) return res.status(404).json({ error: 'not found' });
  const title = String(req.query.title || '')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .trim()
    .slice(0, 80);
  s.title = title || null;
  saveSessions();
  res.json({ ok: true, title: s.title });
});

// 偵測半開的連線（手機休眠、網路切換時 TCP 不一定會正常關閉），讓 session 及時進入「保留」狀態
const PING_MS = 30 * 1000;
setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    try {
      ws.ping();
    } catch {}
  }
}, PING_MS).unref();

// ---------- 安裝工具（使用者確認後，在終端機裡執行官方安裝指令，裝好接著啟動）----------
// 成功與否看「裝完找不找得到指令」：curl … | bash 下載失敗時結束代碼仍可能是 0
const INSTALL_FAILED = (t, lang) => text(M('installFailed', { tool: t.label }), lang);
const NODE_TOO_OLD = (t, lang) => text(M('nodeTooOld', { tool: t.label, min: t.nodeMin }), lang);

function unixInstall(tool, run, hook, lang) {
  const bin = tool.cmd.split(/\s+/)[0];
  const lines = [`printf '\\033[36m%s\\033[0m\\n$ %s\\n\\n' ${shQuote(text(M('installing', { tool: tool.label }), lang))} ${shQuote(tool.installCmd)}`];
  if (tool.nodeMin) {
    lines.push(`v=$(node -v 2>/dev/null | sed 's/^v//; s/[.].*//')`);
    lines.push(`if [ "\${v:-0}" -lt ${tool.nodeMin} ]; then printf '\\033[31m%s\\033[0m\\n' ${shQuote(NODE_TOO_OLD(tool, lang))}; exit 1; fi`);
  }
  lines.push(tool.installCmd);
  lines.push(ADD_PATH);
  lines.push('hash -r');
  lines.push(`if command -v ${shQuote(bin)} >/dev/null 2>&1; then ${hook} installed; exit 0; fi`);
  lines.push(`printf '\\n\\033[31m%s\\033[0m\\n' ${shQuote(INSTALL_FAILED(tool, lang))}; exit 1`);
  // 外層是使用者的 login shell（npm 可能是 nvm 裝的，要靠它的 PATH）；安裝本身用 sh 跑，裝完重開 shell 吃新設定
  return `sh -c ${shQuote(lines.join('\n'))} && exec ${SHELL} -l -i -c ${shQuote(run)}; exec ${SHELL} -l`;
}

function windowsInstall(tool, run, hook, lang) {
  const bin = tool.cmd.split(/\s+/)[0];
  const steps = [`Write-Host ${psQuote(text(M('installing', { tool: tool.label }), lang))} -ForegroundColor Cyan`, `Write-Host ${psQuote(`> ${tool.installCmd}`)}`];
  // 在另一個 PowerShell 裡裝：安裝程式會改 $ErrorActionPreference，也可能 exit
  const doInstall = `& powershell.exe -NoProfile -ExecutionPolicy Bypass -Command ${psQuote(tool.installCmd)}`;
  // 重新讀登錄檔的 PATH，並保留原本的
  const refresh = `$env:Path = $env:Path + ';' + [Environment]::GetEnvironmentVariable('Path','User') + ';' + [Environment]::GetEnvironmentVariable('Path','Machine')`;
  const after = `${refresh}; if (Get-Command ${psQuote(bin)} -ErrorAction SilentlyContinue) { ${hook} installed; ${run} } `
    + `else { Write-Host ${psQuote(INSTALL_FAILED(tool, lang))} -ForegroundColor Red }`;
  if (tool.nodeMin) {
    steps.push('$v = 0; try { $v = [int]((node -v) -replace \'^v(\\d+).*\', \'$1\') } catch {}');
    steps.push(`if ($v -lt ${tool.nodeMin}) { Write-Host ${psQuote(NODE_TOO_OLD(tool, lang))} -ForegroundColor Red } else { ${doInstall}; ${after} }`);
  } else {
    steps.push(doInstall, after);
  }
  return steps.join('; ');
}

// ---------- DevilShell 終端機裡的 codex：自動加 --no-daemon（見 shims/codex）----------
const SHIMS = path.join(__dirname, 'shims');
const SHELL_NAME = path.basename(SHELL);
/// 讓使用者自己打 codex 時也會用到 shim 的環境變數
function shimEnv() {
  if (IS_WIN) return {};
  const env = { DEVILSHELL_SHIMS: SHIMS };
  // bash：匯出的函式（macOS 內建的 bash 3.2 不吃這個格式，會忽略）
  if (SHELL_NAME === 'bash') env['BASH_FUNC_codex%%'] = '() { "$DEVILSHELL_SHIMS/codex" "$@"; }';
  return env;
}
/// zsh 要在啟動時把 ZDOTDIR 指到 shims/zsh，它會立刻還原（見 shims/zsh/.zshenv）
function zshEnv() {
  if (SHELL_NAME !== 'zsh') return {};
  return { ZDOTDIR: path.join(SHIMS, 'zsh'), ...(process.env.ZDOTDIR ? { DEVILSHELL_ZDOTDIR: process.env.ZDOTDIR } : {}) };
}
/// AI 結束後留下來的 shell
function loginShell() {
  const env = Object.entries(zshEnv()).map(([k, v]) => `${k}=${shQuote(v)}`);
  return env.length ? `env ${env.join(' ')} ${SHELL} -l` : `${SHELL} -l`;
}
/// 自動啟動用的指令：codex 改走 shim
function launchCmd(tool) {
  if (tool.id !== 'codex') return tool.cmd;
  const m = tool.cmd.match(/^codex(\s.*)?$/);
  if (!m) return tool.cmd; // 使用者指定了別的路徑
  return IS_WIN ? `. ${psQuote(path.join(SHIMS, 'profile.ps1'))}; codex${m[1] || ''}` : `${shQuote(path.join(SHIMS, 'codex'))}${m[1] || ''}`;
}

wss.on('connection', (ws, req, params) => {
  const peer = req.socket.remoteAddress;
  // 用戶端要求的協議版本比伺服器新：拒絕，讓 App 提示更新伺服器
  const wantVersion = parseInt(params.get('v') || '1', 10) || 1;
  if (wantVersion > PROTOCOL_VERSION) {
    ws.close(4002, `unsupported protocol ${wantVersion} (server ${PROTOCOL_VERSION})`);
    return;
  }
  const lang = langOf(req);
  ws.lang = lang;
  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });

  // 「套用並連線」換專案時，前端會把舊 session id 帶在 end 參數，請伺服器關掉（舊連線可能早已斷線）
  const endSid = params.get('end') || '';
  if (endSid) restorable.delete(endSid);
  if (endSid && sessions.has(endSid)) destroySession(sessions.get(endSid), '使用者結束');

  // 接回既有 session：sid 要存在；takeover=0 時只接「目前沒人連著」的（避免新分頁搶走別的分頁）
  const sid = params.get('sid') || '';
  const takeover = params.get('takeover') !== '0';
  const sinceRaw = params.get('since');
  const since = sinceRaw === null || sinceRaw === '' ? NaN : Number(sinceRaw);
  const existing = sid && sessions.get(sid);
  // busy=reject：takeover=0 且對方正連著時，不要開新 session，而是以 4003 拒絕
  //（App 回前景時用：讓使用者決定要不要接回，而不是默默開新的或搶走）
  if (existing && !takeover && existing.ws && params.get('busy') === 'reject') {
    ws.close(4003, 'session busy');
    return;
  }
  if (existing && (takeover || !existing.ws)) {
    existing.peer = peer;
    console.log(`[${new Date().toISOString()}] 接回 session ${sid.slice(0, 8)} from ${peer}`);
    attach(existing, ws, since, true);
    return;
  }

  // 服務重啟前的終端機：用同一個 id 重開，並接回對話
  const saved = (sid && !existing && restorable.get(sid)) || null;
  if (saved) restorable.delete(sid);
  spawnSession(params, saved, peer, lang, ws);
});

/// 開一個新的終端機。saved＝服務重啟前留下的（用同一個 id 重開並接回對話）；
/// ws＝要接上的連線，null＝不接（手錶經 HTTP 要求接回時），直接進入「斷線保留」狀態
function spawnSession(params, saved, peer, lang, ws) {
  const cwd = saved ? resolveCwd('', saved.cwd) : params.get('chat') === '1' ? chatDir() : resolveCwd(params.get('project'), params.get('cwd'));
  // tool＝要自動啟動的工具（claude／codex／gemini／opencode；shell 或不認得＝只開 shell）。
  // 舊版前端只帶 autostart=1，視為 claude。
  const toolParam = params.get('tool');
  const resume = saved && saved.log ? resumeArgs(saved.log.tool, conversationId(saved.log)) : '';
  const tool = saved ? (resume ? toolById(saved.log.tool) : null)
    : toolParam ? toolById(toolParam) : params.get('autostart') === '1' ? toolById('claude') : null;
  const autostart = !!tool;
  const TOOL_CMD = tool ? tool.cmd : '';
  // install=1：使用者確認要安裝。只在真的沒裝、而且有安裝指令時才裝
  const install = tool && params.get('install') === '1' && tool.available === false ? tool.installCmd : null;

  // 決定要 spawn 的指令
  let cmd, args;
  if (OVERRIDE_CMD) {
    cmd = OVERRIDE_CMD;
    args = OVERRIDE_ARGS;
  } else if (IS_WIN) {
    // Windows：用 PowerShell。-NoProfile 避免使用者 profile 改動工作目錄；允許腳本執行。
    cmd = SHELL;
    if (/(^|[\\/])cmd(\.exe)?$/i.test(SHELL)) {
      // 若 DEVILSHELL_SHELL 指定 cmd.exe：/k 跑完 claude 後留在 cmd
      args = autostart ? ['/k', TOOL_CMD + resume] : [];
    } else {
      const psBase = ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass'];
      // 自動啟動時先跑 claude，結束後用 -NoExit 留在 PowerShell，不會直接斷線
      // 並回報結束代碼（claude-hook.js exit），讓 AI 異常結束時能通知
      const hook = `& ${psQuote(process.execPath)} ${psQuote(HOOK_SCRIPT)}`;
      if (autostart) {
        const run = `${launchCmd(tool)}${resume}; ${hook} exit $LASTEXITCODE`;
        args = [...psBase, '-NoExit', '-Command', install ? windowsInstall(tool, run, hook, lang) : run];
      } else {
        args = [...psBase, '-NoExit', '-Command', `. ${psQuote(path.join(SHIMS, 'profile.ps1'))}`];
      }
    }
  } else if (autostart) {
    // 在該目錄啟動 claude；claude 結束後掉回一個 login shell，不會直接斷線
    cmd = SHELL;
    // 並回報結束代碼（claude-hook.js exit），讓 AI 異常結束時能通知
    const hook = `${shQuote(process.execPath)} ${shQuote(HOOK_SCRIPT)}`;
    const status = /(^|\/)fish$/.test(SHELL) ? '$status' : '$?';
    const run = `${ADD_PATH}; ${launchCmd(tool)}${resume}; ${hook} exit ${status}; exec ${loginShell()}`;
    args = ['-l', '-i', '-c', install ? unixInstall(tool, run, hook, lang) : run];
  } else {
    // 純 login shell：自己 cd、自己打 claude
    cmd = SHELL;
    args = ['-l'];
  }

  console.log(
    `[${new Date().toISOString()}] 連線 from ${peer}｜cwd=${cwd}｜autostart=${autostart}｜${cmd} ${args.join(' ')}`
  );

  // session id 先產生：要放進 pty 的環境變數，讓 claude 的 hooks（scripts/claude-hook.js）知道是哪個 session
  const sessionId = saved ? saved.id : crypto.randomUUID();
  const term = pty.spawn(cmd, args, {
    name: 'xterm-256color',
    cols: 80,
    rows: 30,
    cwd,
    env: {
      ...(tool && tool.spawnEnv),
      ...(install && tool.installEnv),
      ...childEnv,
      ...shimEnv(),
      ...(autostart ? {} : zshEnv()),
      DEVILSHELL_SESSION_ID: sessionId,
      DEVILSHELL_NOTIFY_URL: NOTIFY_URL,
      DEVILSHELL_HOOK_SECRET: HOOK_SECRET,
      DEVILSHELL_HOOK_ID: HOOK_SECRET, // 同上；名稱不含 SECRET，避免被工具過濾掉
    },
  });

  const s = {
    id: sessionId,
    term,
    peer,
    project: saved ? saved.project || '' : params.get('chat') === '1' ? cwd : params.get('project') || '',
    title: saved ? saved.title : null,
    cwd,
    autostart,
    tool: saved ? saved.tool : tool ? tool.id : null,
    created: (saved && saved.created) || Date.now(),
    lastActive: Date.now(),
    detachedAt: null,
    ws: null,
    cols: 80,
    rows: 30,
    screen: null,
    chunks: [],
    // 重啟後接回的：位置從一個比以前都大的數字開始。否則別的裝置帶著重啟前的位置回來，
    // 會被當成「已經有前面的內容」而漏掉一段
    bufStart: saved ? Date.now() * 1000 : 0,
    bufLen: 0,
    expireTimer: null,
    warnTimer: null,
    // 偵測與通知用（見 onSignal、aiExited、checkQuiet）
    ai: null, aiSeen: 0, aiGone: 0, aiExitAt: 0, others: 0,
    hookAt: 0, lastInput: 0, lastBell: 0, bellTimer: null,
    transcript: null, chatLive: false, aiCwd: resume ? cwd : null, resumeLog: resume ? saved.log : null,
    attention: false, notifyOnce: !!(saved && saved.notifyOnce), autoQuiet: false, quietFrom: Date.now(), busySeconds: new Set(), sawChild: false,
  };
  const scanner = new OutputScanner((sig) => onSignal(s, sig));
  sessions.set(s.id, s);
  saveSessions();
  if (saved) console.log(`[${new Date().toISOString()}] 接回重啟前的 session ${s.id.slice(0, 8)}${resume ? `（${saved.log.tool} 對話）` : ''}`);
  console.log(`[${new Date().toISOString()}] 新 session ${s.id.slice(0, 8)}，共 ${sessions.size} 個`);

  term.onData((data) => {
    s.lastActive = Date.now();
    if ((s.notifyOnce || s.autoQuiet) && s.busySeconds.size < 2) s.busySeconds.add(Math.floor(s.lastActive / 1000));
    scanner.push(data);
    appendOutput(s, data);
    sendJson(s.ws, { t: 'o', d: data });
  });

  term.onExit(({ exitCode }) => {
    const w = s.ws;
    // 自己結束的（不是使用者關閉／逾時）才推播
    const natural = sessions.has(s.id);
    const info = pushInfo(s);
    destroySession(s, `pty 結束 exit ${exitCode}`);
    if (natural) push.notify('ended', info, M('exitCode', { code: exitCode })).catch(() => {});
    if (w && w.readyState === w.OPEN) {
      sendJson(w, { t: 'o', d: `\r\n\x1b[33m[${text(M('sessionEnded', { code: exitCode }), w.lang)}]\x1b[0m\r\n` });
      sendJson(w, { t: 'exit', code: exitCode });
      w.close();
    }
  });

  if (ws) attach(s, ws, NaN, false);
  else keepDetached(s);
  return s;
}

// ---------- 中繼（見 tunnel/、docs/relay-design.md）----------
// 設了 DEVILSHELL_RELAY（例 wss://relay.momosoft.one）就主動連到中繼，讓沒有 Tailscale、
// 只能走 proxy 的環境（例如 ChatGPT dots 的 VM）也能被 App 連到。
// 經中繼來的連線先用這台 Server 自己的憑證解開內層 TLS，再交給原本的 HTTP／WebSocket 處理。
const RELAY_FILE = process.env.DEVILSHELL_RELAY_FILE ||
  path.join(process.env.DEVILSHELL_HOME || __dirname, 'relay.json');
let relayAgent = null;
let relayIdentity = null;
function startRelay() {
  const url = (process.env.DEVILSHELL_RELAY || '').trim();
  if (relayAgent && relayAgent.url === url.replace(/\/+$/, '')) return;
  stopRelay();
  if (!url) return;
  if (!/^wss?:\/\//.test(url)) {
    console.log(`[中繼] DEVILSHELL_RELAY 要是 wss:// 開頭的網址：${url}`);
    return;
  }
  const { RelayAgent } = require('./tunnel/agent');
  const identity = require('./tunnel/identity');
  try {
    relayIdentity = identity.loadOrCreate(RELAY_FILE);
  } catch (e) {
    console.log(`[中繼] ${e.message}`);
    return;
  }
  const secureContext = tls.createSecureContext({ key: relayIdentity.key, cert: relayIdentity.cert, minVersion: 'TLSv1.2' });
  relayAgent = new RelayAgent({
    url,
    id: relayIdentity.id,
    secret: relayIdentity.secret,
    log: (m) => console.log(`[${new Date().toISOString()}] ${m}`),
    onStream: (stream, meta) => {
      const sock = new tls.TLSSocket(stream, { isServer: true, secureContext, ALPNProtocols: ['http/1.1'] });
      // 日誌與 session 的「從哪裡連進來」顯示經中繼與 App 的來源 IP
      Object.defineProperty(sock, 'remoteAddress', { value: `relay:${(meta && meta.ip) || '?'}`, configurable: true });
      sock.on('error', () => sock.destroy()); // 握手失敗（App 指紋不符、掃描）不用吵
      server.emit('connection', sock);
    },
  });
  relayAgent.start();
  console.log(`[中繼] 啟用：${url}（ID ${relayIdentity.id.slice(0, 6)}…，用 devilshell pair 顯示配對碼）`);
}
function stopRelay() {
  if (!relayAgent) return;
  relayAgent.stop();
  relayAgent = null;
  console.log('[中繼] 已停用');
}

// ---------- 啟動 ----------
// 額外的監聽位址：共用同一個 express app 與 WebSocket 處理
for (const h of HOSTS.slice(1)) {
  const extra = http.createServer(app);
  extra.on('upgrade', (req, socket, head) => server.emit('upgrade', req, socket, head));
  extra.listen(PORT, h, () => console.log(`  另外監聽：http://${h}:${PORT}`));
}

// ---------- .env 熱重載 ----------
// 存檔後自動套用；開著的終端機不受影響。有些設定牽涉網路埠或已經在跑的終端機，仍要重啟才生效。
const RESTART_KEYS = new Set([
  'DEVILSHELL_HOST', 'DEVILSHELL_PORT', 'DEVILSHELL_SHELL', 'DEVILSHELL_CMD', 'DEVILSHELL_ARGS',
  'DEVILSHELL_SESSIONS_FILE', 'DEVILSHELL_DEVICES_FILE', 'DEVILSHELL_SESSION_BUFFER',
  'DEVILSHELL_APNS_KEY_FILE', 'DEVILSHELL_APNS_KEY_ID', 'DEVILSHELL_APNS_TEAM_ID', 'DEVILSHELL_APNS_TOPIC',
  'DEVILSHELL_APNS_HOST', 'DEVILSHELL_PUSH_RELAY',
]);
function reloadEnv() {
  const parsed = readEnvFile();
  if (!parsed) return; // 檔案不見或讀不到（編輯器存檔中）：維持現狀
  const changed = [];
  for (const [k, v] of Object.entries(parsed)) {
    if (k in process.env && !envOwned.has(k)) continue; // 外部帶進來的變數優先
    if (process.env[k] !== v) changed.push(k);
    process.env[k] = v;
    envOwned.add(k);
  }
  for (const k of [...envOwned]) {
    if (k in parsed) continue;
    delete process.env[k];
    envOwned.delete(k);
    changed.push(k);
  }
  if (!changed.length) return;

  DEFAULT_CWD = process.env.DEVILSHELL_CWD || os.homedir();
  applyProjectConfig();
  applyToolCmds();
  detectTools();
  CHAT_DIR = process.env.DEVILSHELL_CHAT_DIR || path.join(os.homedir(), 'DevilShell', 'Chat');
  MAX_UPLOAD = parseInt(process.env.DEVILSHELL_MAX_UPLOAD || String(200 * 1024 * 1024), 10);
  SESSION_TTL_MIN = Math.max(0, parseFloat(process.env.DEVILSHELL_SESSION_TTL_MIN || '180') || 0);
  // 拿掉 token 時沿用目前的，不要換成隨機的（App 會全部連不上）
  if (process.env.DEVILSHELL_TOKEN) TOKEN = process.env.DEVILSHELL_TOKEN;
  if (changed.includes('DEVILSHELL_RELAY')) startRelay();

  const now = new Date().toISOString();
  const later = changed.filter((k) => RESTART_KEYS.has(k));
  const applied = changed.filter((k) => !RESTART_KEYS.has(k));
  if (applied.length) console.log(`[${now}] [.env] 已套用：${applied.join(', ')}`);
  if (later.length) console.log(`[${now}] [.env] 要重啟服務才會生效：${later.join(', ')}`);
}
// 用輪詢：編輯器常用「寫新檔再改名」的方式存檔，fs.watch 會跟丟；各平台行為也一致
fs.watchFile(ENV_FILE, { interval: 2000 }, (cur, prev) => {
  if (cur.mtimeMs !== prev.mtimeMs || cur.size !== prev.size) reloadEnv();
});

server.listen(PORT, HOST, () => {
  const tsHint = HOST === '0.0.0.0' ? '（可用你的 Tailscale IP / MagicDNS 名稱存取）' : '';
  const projects = buildProjects();
  console.log('==================================================');
  console.log(' DevilShell 已啟動');
  console.log(`  監聽：http://${HOST}:${PORT} ${tsHint}`);
  console.log(`  啟動指令：${OVERRIDE_CMD || SHELL}（預設 login shell，可自己 cd 再啟動 claude）`);
  console.log(`  預設工作目錄：${DEFAULT_CWD}`);
  console.log(`  專案清單（${projects.length}）：`);
  for (const p of projects) console.log(`    - ${p.name}  →  ${p.path}`);
  console.log('');
  console.log('  開啟網址（把 token 帶上）：');
  // devilshell run 的輸出會寫進紀錄檔，不印 token（用 devilshell pair 看）
  console.log(`    http://<你的-tailscale-ip>:${PORT}/?token=${process.env.DEVILSHELL_HIDE_TOKEN ? '***' : TOKEN}`);
  console.log('==================================================');
  warnExposure();
  startRelay();
});
