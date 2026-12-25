#!/usr/bin/env node
'use strict';

// devilshell：安裝後的管理指令。設定與資料都放在 ~/.devilshell（更新套件不會動到）。
// 會關掉終端機的動作（stop／restart／update／uninstall）一律先確認；--yes 略過確認。

const fs = require('fs');
const os = require('os');
const path = require('path');
const net = require('net');
const crypto = require('crypto');
const readline = require('readline');
const { spawn, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
const PKG = require('../package.json');
const { bindExposure } = require('../exposure');
const HOME = process.env.DEVILSHELL_HOME || path.join(os.homedir(), '.devilshell');
const ENV_FILE = path.join(HOME, '.env');
const LOG_FILE = path.join(HOME, 'server.log');
const LABEL = process.env.DEVILSHELL_LABEL || 'com.momosoft.devilshell-server';   // 測試時可換名稱
const MAC = process.platform === 'darwin';
const LINUX = process.platform === 'linux';
const WIN = process.platform === 'win32';
const PLIST = path.join(os.homedir(), 'Library', 'LaunchAgents', `${LABEL}.plist`);
const UNIT = `${LABEL.split('.').pop()}.service`;
const UNIT_FILE = path.join(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'systemd', 'user', UNIT);

// ---------- 文字 ----------
// Windows 通常沒有 LANG，改看系統語言
const LOCALE = process.env.LC_ALL || process.env.LC_MESSAGES || process.env.LANG
  || (process.platform === 'win32' ? Intl.DateTimeFormat().resolvedOptions().locale : '');
const ZH = /^zh/i.test(LOCALE);
// 提示裡的指令要能照著輸入：npm 安裝的是 devilshell，下載原始碼的是 node bin/devilshell.js
const TYPED = ROOT.split(path.sep).includes('node_modules') ? 'devilshell'
  : path.relative(process.cwd(), ROOT) === '' ? 'node bin/devilshell.js'
    : `node "${path.join(ROOT, 'bin', 'devilshell.js')}"`;
const t = (zh, en) => (ZH ? zh : en).replace(/\bdevilshell (?=[a-z])/g, () => `${TYPED} `);
const say = (...a) => console.log(...a);
function fail(msg) {
  console.error(msg);
  process.exit(1);
}

const argv = process.argv.slice(2);
const command = argv[0] && !argv[0].startsWith('-') ? argv.shift() : null;
const flag = (f) => argv.includes(f);
const option = (f) => {
  const i = argv.indexOf(f);
  return i >= 0 ? argv[i + 1] : undefined;
};

function help() {
  say(t(`DevilShell ${PKG.version}

  devilshell setup            第一次設定（--lan＝同一個區域網路都能連、--port 埠號）
  devilshell start            在背景執行，登入後自動啟動
  devilshell pair [--relay]   顯示手機配對用的 QR code（--relay：經中繼）
  devilshell status           看目前狀態
  devilshell stop | restart   停止、重新啟動
  devilshell logs             看最近的紀錄
  devilshell hooks            讓 AI 完成或需要你時發通知（會改 AI 工具的設定，先備份）
  devilshell claude | codex   在目前資料夾開 AI，手機可以接著用（按 Ctrl+] 離開，AI 繼續跑）
  devilshell update           更新到最新版
  devilshell uninstall        移除背景服務與 hook（--purge 連設定一起刪除）
  devilshell run              在前景執行`,
  `DevilShell ${PKG.version}

  devilshell setup            First-time setup (--lan: allow your local network, --port N)
  devilshell start            Run in the background and start at login
  devilshell pair [--relay]   Show the QR code for pairing your phone (--relay: through the relay)
  devilshell status           Show the current status
  devilshell stop | restart   Stop or restart
  devilshell logs             Show recent log lines
  devilshell hooks            Get notified when an AI is done or needs you (edits AI tool settings, with a backup)
  devilshell claude | codex   Open an AI in this folder and pick it up on your phone (Ctrl+] leaves it running)
  devilshell update           Update to the latest version
  devilshell uninstall        Remove the background service and hooks (--purge also deletes settings)
  devilshell run              Run in the foreground`));
}

// ---------- 設定 ----------
function readEnv(file = ENV_FILE) {
  const env = {};
  let raw;
  try { raw = fs.readFileSync(file, 'utf8'); } catch { return null; }
  for (const line of raw.split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*?)\s*$/);
    if (m) env[m[1]] = m[2].replace(/^(['"])(.*)\1$/, '$2');
  }
  return env;
}

// local：沒有 ~/.devilshell/.env 時，改看程式資料夾的 .env（直接執行 server.js 的安裝方式）。
// 只給不會改動服務的指令用（pair、claude、codex），start／stop 這些不看。
function config({ local = false } = {}) {
  const own = readEnv();
  const env = own || (local && !process.env.DEVILSHELL_HOME ? readEnv(path.join(ROOT, '.env')) : null);
  if (!env || !env.DEVILSHELL_TOKEN) fail(t('還沒設定。請先執行：devilshell setup', 'Not set up yet. Run: devilshell setup'));
  const hosts = (env.DEVILSHELL_HOST || '127.0.0.1').split(',').map((x) => x.trim()).filter(Boolean);
  const any = hosts.includes('0.0.0.0');
  return {
    env, hosts, any,
    port: parseInt(env.DEVILSHELL_PORT || '3000', 10),
    token: env.DEVILSHELL_TOKEN,
    local: any || hosts.includes('127.0.0.1') ? '127.0.0.1' : hosts[0],
    dir: own ? HOME : ROOT,   // 伺服器放 relay.json 等資料的地方（跟 server.js 的判斷一致）
  };
}

function tailscaleIp() {
  for (const bin of ['tailscale', '/Applications/Tailscale.app/Contents/MacOS/Tailscale']) {
    const r = spawnSync(bin, ['ip', '-4'], { encoding: 'utf8', timeout: 5000 });
    const ip = r.status === 0 && String(r.stdout).split(/\s+/)[0];
    if (ip && net.isIPv4(ip)) return ip;
  }
  return null;
}

function lanIp() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address)) return a.address;
    }
  }
  return null;
}

/// 手機要連的位址；只聽本機時沒有
function phoneHost(c) {
  return c.any ? tailscaleIp() || lanIp() : c.hosts.find((h) => h !== '127.0.0.1' && h !== 'localhost') || null;
}

const portFree = (port, host) => new Promise((resolve) => {
  const s = net.createServer();
  s.once('error', () => resolve(false));
  s.listen(port, host, () => s.close(() => resolve(true)));
});

async function setup() {
  if (readEnv() && !flag('--force')) {
    say(t(`已經設定過了（${ENV_FILE}）。要重做請加 --force。`, `Already set up (${ENV_FILE}). Use --force to start over.`));
    return;
  }
  const ts = tailscaleIp();
  const hosts = flag('--lan') ? ['0.0.0.0'] : ts ? [ts, '127.0.0.1'] : ['127.0.0.1'];
  let port = parseInt(option('--port') || '', 10);
  if (option('--port') !== undefined && !(port > 0 && port < 65536)) fail(t('埠號不正確', 'Invalid port'));
  if (!port) {
    for (port = 3000; port < 3020; port++) {
      const free = await Promise.all(hosts.map((h) => portFree(port, h)));
      if (free.every(Boolean)) break;
    }
  }
  fs.mkdirSync(HOME, { recursive: true, mode: 0o700 });
  fs.writeFileSync(ENV_FILE, [
    `DEVILSHELL_HOST=${hosts.join(',')}`,
    `DEVILSHELL_PORT=${port}`,
    `DEVILSHELL_TOKEN=${crypto.randomBytes(24).toString('hex')}`,
    '',
  ].join('\n'), { mode: 0o600 });
  fs.chmodSync(ENV_FILE, 0o600);
  say(t(`✓ 設定好了（${ENV_FILE}）`, `✓ Set up (${ENV_FILE})`));
  if (flag('--lan')) say(t('⚠️ 同一個網路的裝置都連得到，而且連線沒有加密。請只在信任的網路使用。', '⚠️ Any device on this network can reach it and traffic is not encrypted. Use trusted networks only.'));
  else if (!ts) say(t('⚠️ 沒找到 Tailscale，目前只有這台電腦連得到。請安裝並登入 Tailscale 後執行 devilshell setup --force。', '⚠️ Tailscale was not found, so only this computer can connect. Install and sign in to Tailscale, then run devilshell setup --force.'));
  say(t('\n接下來：\n  devilshell start    開始執行\n  devilshell pair     和手機配對\n  devilshell hooks    開啟 AI 通知', '\nNext:\n  devilshell start    start it\n  devilshell pair     pair your phone\n  devilshell hooks    turn on AI notifications'));
}

/// 背景執行時看不到伺服器的畫面，所以 start／restart／status／pair 也要警告
function warnExposure(c, r) {
  const e = bindExposure(c.hosts);
  if (e.level === 'public' || (r && r.publicAccess)) {
    say(t(`\n⚠️ 這台伺服器${e.level === 'public' ? `開在公開的 IP 上（${e.addresses.join(', ')}）` : '已經有人從公開的網際網路連進來'}。\n   拿到 token 的人就能控制這台電腦。請關掉路由器轉送、Tunnel 或 Funnel，改用 Tailscale。\n`,
      `\n⚠️ ${e.level === 'public' ? `This server listens on a public IP (${e.addresses.join(', ')}).` : 'Someone has reached this server from the public internet.'}\n   Anyone with the token can control this computer. Turn off port forwarding, tunnels or Funnel, and use Tailscale.\n`));
  } else if (e.level === 'lan') {
    say(t('⚠️ 同一個網路的裝置都連得到，連線沒有加密。', '⚠️ Any device on this network can reach it, and traffic is not encrypted.'));
  }
}

// ---------- 伺服器 ----------
/// 前景執行：載入設定後直接跑 server.js
function run() {
  const { env } = config();
  for (const [k, v] of Object.entries(env)) if (process.env[k] === undefined) process.env[k] = v;
  process.env.DEVILSHELL_DEVICES_FILE ||= path.join(HOME, 'devices.json');
  process.env.DEVILSHELL_SESSIONS_FILE ||= path.join(HOME, 'sessions.json');
  process.env.DEVILSHELL_PROJECTS ||= path.join(HOME, 'projects.json');
  process.env.DEVILSHELL_HIDE_TOKEN = '1';
  require('../server.js');
}

async function api(c, p, opts = {}) {
  const res = await fetch(`http://${c.local}:${c.port}${p}`, {
    ...opts, headers: { Authorization: `Bearer ${c.token}` }, signal: AbortSignal.timeout(4000),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return res.json();
}
const info = (c) => api(c, '/api/info').catch(() => null);

async function waitFor(c, up) {
  for (let i = 0; i < 40; i++) {
    if (!!(await info(c)) === up) return true;
    await new Promise((r) => setTimeout(r, 500));
  }
  return false;
}

async function confirm(question) {
  if (flag('--yes') || flag('-y')) return true;
  if (!process.stdin.isTTY) fail(t('需要確認。確定要做請加 --yes。', 'Confirmation needed. Add --yes to go ahead.'));
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const a = await new Promise((r) => { rl.on('close', () => r('')); rl.question(`${question} (y/N) `, r); });
  rl.close();
  return /^y(es)?$/i.test(a.trim());
}

/// 有終端機開著就先問
async function confirmClosing(c) {
  const r = await api(c, '/api/sessions').catch(() => null);
  if (!r || !r.sessions.length) return true;
  say(t(`有 ${r.sessions.length} 個終端機開著，會被關閉：`, `${r.sessions.length} open terminal(s) will be closed:`));
  for (const s of r.sessions) say(`  - ${s.title || s.cwd}`);
  return confirm(t('要繼續嗎？', 'Continue?'));
}

// ---------- 背景服務 ----------
const exec = (cmd, args) => spawnSync(cmd, args, { encoding: 'utf8' });
const xml = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const domain = () => `gui/${process.getuid()}`;
const noService = () => fail(t('這個系統還不支援背景執行。請用：devilshell run', 'Background mode is not supported on this system yet. Use: devilshell run'));
const CLI = path.join(__dirname, 'devilshell.js');
// install.sh 裝的：程式在 ~/.devilshell/app（可能還有專用的 Node.js）
const BY_SCRIPT = (() => {
  try { return fs.realpathSync(ROOT).startsWith(fs.realpathSync(path.join(HOME, 'app')) + path.sep); } catch { return false; }
})();
// Windows：登入時由 HKCU 的 Run 啟動，不需要系統管理員。
// start.vbs（不跳視窗）→ devilshell supervise（當掉就重開）→ devilshell run
const RUN_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const RUN_NAME = process.env.DEVILSHELL_LABEL || 'DevilShell';
const VBS = path.join(HOME, 'start.vbs');
const PID_FILE = path.join(HOME, 'supervisor.pid');
const PS_ARGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command'];
const powershell = (script, env) => spawnSync('powershell.exe', [...PS_ARGS, script],
  { encoding: 'utf8', windowsHide: true, env: { ...process.env, ...env } });

/// 背景的 supervisor 還在跑就回傳 pid（確認真的是我們的程式，pid 可能已經被別人用了）
function supervisorPid() {
  let pid = 0;
  try { pid = parseInt(fs.readFileSync(PID_FILE, 'utf8'), 10); } catch {}
  if (!(pid > 0)) return 0;
  const r = powershell('(Get-CimInstance Win32_Process -Filter ("ProcessId=" + $env:DS_PID)).CommandLine', { DS_PID: String(pid) });
  return /devilshell\.js"?\s+supervise/.test(r.stdout || '') ? pid : 0;
}

/// 背景執行時看著伺服器：結束就 5 秒後重開
function supervise() {
  if (supervisorPid()) return;
  fs.writeFileSync(PID_FILE, String(process.pid));
  const loop = () => {
    const log = fs.openSync(LOG_FILE, 'a');
    const child = spawn(process.execPath, [CLI, 'run'], { stdio: ['ignore', log, log], windowsHide: true, cwd: os.homedir() });
    fs.closeSync(log);
    let again = false;
    const retry = () => {
      if (again) return;
      again = true;
      setTimeout(loop, 5000);
    };
    child.on('exit', retry);
    child.on('error', retry);
  };
  loop();
}

const LAUNCHER = path.join(os.homedir(), '.local', 'bin', 'devilshell');

const service = {
  installed: () => (MAC ? fs.existsSync(PLIST) : LINUX ? fs.existsSync(UNIT_FILE)
    : WIN ? exec('reg', ['query', RUN_KEY, '/v', RUN_NAME]).status === 0 : false),
  start() {
    if (MAC) {
      fs.mkdirSync(path.dirname(PLIST), { recursive: true });
      fs.writeFileSync(PLIST, `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>Label</key><string>${xml(LABEL)}</string>
<key>ProgramArguments</key><array><string>${xml(process.execPath)}</string><string>${xml(CLI)}</string><string>run</string></array>
<key>EnvironmentVariables</key><dict><key>DEVILSHELL_HOME</key><string>${xml(HOME)}</string><key>SHELL</key><string>${xml(process.env.SHELL || '/bin/zsh')}</string><key>LANG</key><string>${xml(process.env.LANG || 'en_US.UTF-8')}</string></dict>
<key>WorkingDirectory</key><string>${xml(os.homedir())}</string>
<key>RunAtLoad</key><true/><key>KeepAlive</key><true/><key>ThrottleInterval</key><integer>10</integer>
<key>ProcessType</key><string>Interactive</string>
<key>StandardOutPath</key><string>${xml(LOG_FILE)}</string><key>StandardErrorPath</key><string>${xml(LOG_FILE)}</string>
</dict></plist>
`);
      exec('launchctl', ['enable', `${domain()}/${LABEL}`]);
      let r = exec('launchctl', ['bootstrap', domain(), PLIST]);
      if (r.status !== 0 && exec('launchctl', ['print', `${domain()}/${LABEL}`]).status !== 0) fail(`launchctl: ${(r.stderr || '').trim()}`);
    } else if (LINUX) {
      const q = (s) => `"${s.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/%/g, '%%').replace(/\$/g, '$$$$')}"`;
      fs.mkdirSync(path.dirname(UNIT_FILE), { recursive: true });
      fs.writeFileSync(UNIT_FILE, `[Unit]
Description=DevilShell server
StartLimitIntervalSec=0

[Service]
ExecStart=${q(process.execPath)} ${q(CLI)} run
Environment=${q(`DEVILSHELL_HOME=${HOME}`)} ${q(`SHELL=${process.env.SHELL || '/bin/bash'}`)} ${q(`LANG=${process.env.LANG || 'C.UTF-8'}`)}
WorkingDirectory=%h
Restart=always
RestartSec=5
StandardOutput=append:${LOG_FILE.replace(/%/g, '%%')}
StandardError=append:${LOG_FILE.replace(/%/g, '%%')}

[Install]
WantedBy=default.target
`);
      exec('systemctl', ['--user', 'daemon-reload']);
      const r = exec('systemctl', ['--user', 'enable', '--now', UNIT]);
      if (r.status !== 0) fail(`systemctl: ${(r.stderr || '').trim()}`);
    } else if (WIN) {
      const v = (x) => x.replace(/"/g, '""');
      // UTF-16：使用者名稱可能是中文
      fs.writeFileSync(VBS, ['﻿Set s = CreateObject("WScript.Shell")',
        `s.Environment("PROCESS")("DEVILSHELL_HOME") = "${v(HOME)}"`,
        `s.Run """${v(process.execPath)}"" ""${v(CLI)}"" supervise", 0, False`, ''].join('\r\n'), 'utf16le');
      const r = exec('reg', ['add', RUN_KEY, '/v', RUN_NAME, '/t', 'REG_SZ', '/d', `wscript.exe "${VBS}"`, '/f']);
      if (r.status !== 0) fail(`reg: ${(r.stderr || '').trim()}`);
      exec('wscript.exe', [VBS]);
    } else noService();
  },
  stop() {
    if (MAC) exec('launchctl', ['bootout', `${domain()}/${LABEL}`]);
    else if (LINUX) exec('systemctl', ['--user', 'disable', '--now', UNIT]);
    else if (WIN) {
      exec('reg', ['delete', RUN_KEY, '/v', RUN_NAME, '/f']);
      const pid = supervisorPid();
      if (pid) exec('taskkill', ['/PID', String(pid), '/T', '/F']);
      fs.rmSync(PID_FILE, { force: true });
    } else noService();
  },
  remove() {
    if (!this.installed()) return;
    this.stop();
    fs.rmSync(MAC ? PLIST : LINUX ? UNIT_FILE : VBS, { force: true });
    if (LINUX) exec('systemctl', ['--user', 'daemon-reload']);
  },
};

async function start() {
  const c = config();
  if (!MAC && !LINUX && !WIN) noService();
  const running = await info(c);
  if (running) {
    say(t('✓ 已經在執行了', '✓ Already running'));
    return warnExposure(c, running);
  }
  service.start();
  if (!(await waitFor(c, true))) fail(t(`啟動失敗，請看：${LOG_FILE}`, `Could not start. See: ${LOG_FILE}`));
  say(t('✓ 已開始執行，以後登入會自動啟動', '✓ Running. It will start automatically when you log in.'));
  warnExposure(c);
  if (LINUX) say(t('想在沒登入時也執行：sudo loginctl enable-linger $USER', 'To keep it running while logged out: sudo loginctl enable-linger $USER'));
}

/// 回傳 false＝使用者取消
async function stop() {
  const c = config();
  const running = await info(c);
  if (!service.installed()) {
    return running ? fail(t('它不是由 devilshell start 啟動的，請到原本的視窗按 Ctrl+C。', 'It was not started by devilshell start. Press Ctrl+C in its own window.')) : true;
  }
  if (running && !(await confirmClosing(c))) return false;
  service.stop();
  if (!(await waitFor(c, false))) fail(t('停不下來', 'Could not stop'));
  return true;
}

async function status() {
  const c = config();
  const r = await info(c);
  say(`DevilShell ${PKG.version}`);
  say(r ? t(`● 執行中（版本 ${r.version}）`, `● Running (version ${r.version})`) : t('○ 沒有執行', '○ Not running'));
  say(t(`位址：${c.hosts.join(', ')}　埠：${c.port}`, `Address: ${c.hosts.join(', ')}  Port: ${c.port}`));
  if (MAC || LINUX || WIN) say(service.installed() ? t('自動啟動：有', 'Starts at login: yes') : t('自動啟動：沒有', 'Starts at login: no'));
  if (r) {
    const s = await api(c, '/api/sessions').catch(() => null);
    if (s) say(t(`開著的終端機：${s.sessions.length}`, `Open terminals: ${s.sessions.length}`));
    say(r.push.configured ? t(`推播：可用，${r.push.devices} 台裝置`, `Push: ready, ${r.push.devices} device(s)`) : t(`推播：${r.push.error}`, `Push: ${r.push.error}`));
  }
  warnExposure(c, r);
  say(t(`設定：${HOME}`, `Settings: ${HOME}`));
  if (!r) process.exitCode = 3;      // 給安裝程式判斷：0＝執行中
}

async function pair() {
  const c = config({ local: true });
  const host = phoneHost(c);
  const relay = (c.env.DEVILSHELL_RELAY || '').trim();
  const useRelay = relay && (flag('--relay') || !host);
  if (!host && !relay) fail(t('目前只有這台電腦連得到，沒辦法和手機配對。請先安裝 Tailscale，再執行 devilshell setup --force；不能裝 Tailscale 的話，可以設定中繼（DEVILSHELL_RELAY）。', 'Only this computer can connect, so a phone cannot be paired. Install Tailscale, then run devilshell setup --force. If you cannot install Tailscale, set up a relay (DEVILSHELL_RELAY).'));
  const running = await info(c);
  warnExposure(c, running);
  if (!running) say(t('⚠️ 伺服器沒有在執行，請先執行 devilshell start\n', '⚠️ The server is not running. Run devilshell start first.\n'));
  let url;
  if (useRelay) {
    const identity = require('../tunnel/identity');
    const file = c.env.DEVILSHELL_RELAY_FILE || path.join(c.dir, 'relay.json');
    const id = identity.loadOrCreate(file);
    url = identity.pairUrl({ relay, id: id.id, fingerprint: id.fingerprint, token: c.token, name: os.hostname() });
    if (running && running.relay && running.relay.state !== 'connected') {
      say(t(`⚠️ 伺服器目前還沒連上中繼（${running.relay.state}），配對後可能要等一下才連得到\n`, `⚠️ The server is not connected to the relay yet (${running.relay.state}). The phone may need to wait after pairing.\n`));
    }
  } else {
    url = `http://${host}:${c.port}/?token=${c.token}`;
  }
  require('qrcode-terminal').generate(url, { small: true });
  say(t(`\n或在 App 按「新增伺服器」，貼上這個網址：\n  ${url}\n\n⚠️ 這個網址等於密碼，不要給別人看。`, `\nOr choose “Add Server” in the app and paste this URL:\n  ${url}\n\n⚠️ This URL works like a password. Keep it private.`));
  if (useRelay) say(t('（經中繼連線：內容用這台電腦自己的憑證加密，中繼看不到）', '(Through the relay: traffic is encrypted with this computer\'s own certificate; the relay cannot read it.)'));
  else if (relay) say(t('要經中繼連線的話：devilshell pair --relay', 'To connect through the relay: devilshell pair --relay'));
}

function hooks(args) {
  const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'install-hooks.js'), ...args], { stdio: 'inherit' });
  return r.status === 0;
}

// ---------- devilshell claude / codex ----------
async function tool(name) {
  const c = config({ local: true });
  if (process.env.DEVILSHELL_SESSION_ID) fail(t(`這裡已經是 DevilShell 終端機，直接執行 ${name} 就好。`, `This is already a DevilShell terminal. Just run ${name}.`));
  if (!process.stdin.isTTY || !process.stdout.isTTY) fail(t('要在終端機裡執行', 'Run this in a terminal'));
  if (!(await info(c))) fail(t('伺服器沒有在執行，請先執行 devilshell start', 'The server is not running. Run devilshell start first.'));
  const WebSocket = require('ws');
  const q = new URLSearchParams({ v: '1', tool: name, cwd: process.cwd() });
  const ws = new WebSocket(`ws://${c.local}:${c.port}/pty?${q}`, { headers: { Authorization: `Bearer ${c.token}` } });
  const { stdin, stdout } = process;
  const send = (o) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(o)); };
  const resize = () => send({ type: 'resize', cols: stdout.columns, rows: stdout.rows });
  let done = false;
  const leave = (msg, code = 0) => {
    if (done) return;
    done = true;
    if (stdin.isRaw) stdin.setRawMode(false);
    // 關掉 AI 可能打開的模式：全螢幕、滑鼠、貼上標記、隱藏游標、鍵盤延伸
    stdout.write('\x1b[?1049l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?2004l\x1b[?1004l\x1b[<u\x1b[?25h\x1b[0m\r\n');
    say(msg);
    process.exit(code);
  };
  ws.on('open', () => {
    stdin.setRawMode(true);
    stdin.setEncoding('utf8');
    stdin.resume();
    resize();
    send({ type: 'view', visible: true, idleSec: 120 });
  });
  ws.on('message', (m) => {
    let o;
    try { o = JSON.parse(m); } catch { return; }
    if (o.t === 'o') stdout.write(o.d);
    else if (o.t === 'exit') leave(t('已結束', 'Ended'));
  });
  const DETACH = ['\x1d', '\x1b[93;5u'];      // Ctrl+]（一般／kitty 鍵盤協定）
  stdin.on('data', (d) => {
    if (DETACH.includes(d)) {
      ws.close();
      return leave(t('已離開，AI 繼續執行。可以用 App 接著用。', 'Detached. The AI keeps running. Pick it up in the app.'));
    }
    send({ type: 'input', data: d });
  });
  stdout.on('resize', resize);
  ws.on('close', (code) => leave(code === 4001 ? t('已在其他裝置開啟', 'Opened on another device') : t('連線中斷，AI 可能還在執行，可以用 App 接回。', 'Disconnected. The AI may still be running. Reconnect in the app.'), code === 4001 ? 0 : 1));
  ws.on('error', (e) => leave(e.message, 1));
  for (const s of ['SIGTERM', 'SIGHUP']) process.on(s, () => leave('', 0));
}

// ---------- 更新、移除 ----------
async function update() {
  if (PKG.private) fail(t('請下載新版原始碼來更新。', 'Download the new source code to update.'));
  if (fs.existsSync(path.join(ROOT, '.git'))) fail(t('這是 git 下載的版本，請用 git pull 更新。', 'This is a git checkout. Update it with git pull.'));
  // 用和目前同一份 Node.js 的 npm；直接用 node 執行，路徑有空白也沒問題
  const dir = path.dirname(process.execPath);
  const npmCli = [path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(dir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')].find((f) => fs.existsSync(f));
  if (!npmCli && WIN) fail(t('找不到 npm', 'npm was not found'));
  process.env.PATH = dir + path.delimiter + process.env.PATH;
  const npm = (args, opts) => (npmCli ? spawnSync(process.execPath, [npmCli, ...args], opts) : spawnSync('npm', args, opts));
  const view = npm(['view', PKG.name, 'version'], { encoding: 'utf8' });
  const latest = view.status === 0 ? view.stdout.trim() : '';
  if (!latest) fail(t('查不到最新版本', 'Could not look up the latest version'));
  if (latest === PKG.version) return say(t('✓ 已經是最新版', '✓ Already up to date'));
  say(`${PKG.version} → ${latest}`);
  const c = config();
  const managed = service.installed() && !!(await info(c));
  if (managed && !(await confirmClosing(c))) return;
  // 從全域安裝位置推回 prefix，才會更新到同一份
  const lib = path.dirname(ROOT);
  const prefix = path.basename(path.dirname(lib)) === 'lib' ? path.dirname(path.dirname(lib)) : path.dirname(lib);
  // Windows 不能換掉正在使用的檔案，要先停
  if (managed && WIN) {
    service.stop();
    await waitFor(c, false);
  }
  const r = npm(['install', '-g', '--prefix', prefix, `${PKG.name}@${latest}`], { stdio: 'inherit' });
  if (r.status !== 0) {
    if (managed && WIN) service.start();
    fail(t('更新失敗，還是原本的版本', 'Update failed. You still have the previous version.'));
  }
  if (managed) {
    if (!WIN) {
      service.stop();
      await waitFor(c, false);
    }
    service.start();
    if (!(await waitFor(c, true))) fail(t(`啟動失敗，請看：${LOG_FILE}`, `Could not start. See: ${LOG_FILE}`));
  }
  say(t('✓ 更新完成', '✓ Updated'));
}

async function uninstall() {
  if (readEnv()) {
    const c = config();
    if (service.installed() && await info(c) && !(await confirmClosing(c))) return;
  }
  service.remove();
  hooks(['--uninstall', '--own']);
  if (flag('--purge')) {
    if (!(await confirm(t(`要刪除設定、配對與紀錄嗎？（${HOME}）無法復原。`, `Delete settings, pairing and logs? (${HOME}) This cannot be undone.`)))) return;
    // 只刪自己放的檔案
    for (const f of ['.env', 'devices.json', 'projects.json', 'sessions.json', 'server.log', 'supervisor.pid', 'start.vbs']) fs.rmSync(path.join(HOME, f), { force: true });
    try { fs.rmdirSync(HOME); } catch {}
  }
  if (BY_SCRIPT) {
    // 只刪安裝程式放的東西；設定留著（--purge 才刪）
    if (WIN) {
      powershell(`$k=[Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment',$true)
$p=[string]$k.GetValue('Path','',[Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
$n=($p -split ';' | Where-Object { $_ -and $_ -ne $env:DS_BIN }) -join ';'
if ($n -ne $p) { $k.SetValue('Path',$n,[Microsoft.Win32.RegistryValueKind]::ExpandString) }`, { DS_BIN: path.join(HOME, 'bin') });
      // 正在執行的 node.exe 刪不掉：等自己結束後再刪（安裝檔的移除程式會自己刪，不用這一步）
      if (!process.env.DEVILSHELL_KEEP_FILES) {
        spawn('powershell.exe', [...PS_ARGS,
          'Wait-Process -Id $env:DS_PID -ErrorAction SilentlyContinue; Start-Sleep 2; foreach ($d in "app","runtime","bin") { Remove-Item -LiteralPath (Join-Path $env:DS_HOME $d) -Recurse -Force -ErrorAction SilentlyContinue }'],
        { detached: true, stdio: 'ignore', windowsHide: true, cwd: os.homedir(), env: { ...process.env, DS_PID: String(process.pid), DS_HOME: HOME } }).unref();
      }
    } else {
      if (fs.existsSync(LAUNCHER) && /devilshell-launcher/.test(fs.readFileSync(LAUNCHER, 'utf8'))) fs.rmSync(LAUNCHER);
      // Mac 安裝檔放的
      const pairDir = path.join(os.homedir(), 'Applications', 'DevilShell');
      fs.rmSync(path.join(pairDir, 'Pair Phone.command'), { force: true });
      try { fs.rmdirSync(pairDir); } catch {}
      for (const d of ['app', 'runtime']) fs.rmSync(path.join(HOME, d), { recursive: true, force: true });
      if (MAC) exec('pkgutil', ['--volume', os.homedir(), '--forget', 'com.momosoft.devilshell-server.pkg']);
      try { fs.rmdirSync(HOME); } catch {}
    }
    return say(t('✓ 已移除 DevilShell', '✓ DevilShell was removed'));
  }
  say(t(`✓ 已移除背景服務與 hook。最後執行：npm uninstall -g ${PKG.name}`, `✓ Removed the background service and hooks. Finally run: npm uninstall -g ${PKG.name}`));
}

function logs() {
  let text = '';
  try { text = fs.readFileSync(LOG_FILE, 'utf8'); } catch {}
  say(text.split('\n').slice(-60).join('\n').replace(/token=[^\s&]+/g, 'token=***') || t('沒有紀錄', 'No log yet'));
}

const commands = {
  setup, run, supervise, start, status, pair, logs, update, uninstall,
  stop: async () => { if (await stop()) say(t('✓ 已停止', '✓ Stopped')); },
  restart: async () => { if (await stop()) await start(); },
  hooks: () => { if (!hooks(argv)) process.exitCode = 1; },
  claude: () => tool('claude'),
  codex: () => tool('codex'),
  help,
};
if (flag('--version') || flag('-v')) say(PKG.version);
else if (!command) help();
else if (!Object.prototype.hasOwnProperty.call(commands, command)) {
  help();
  process.exitCode = 1;
} else Promise.resolve(commands[command]()).catch((e) => fail(e.message));
