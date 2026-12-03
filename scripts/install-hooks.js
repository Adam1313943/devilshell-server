#!/usr/bin/env node
'use strict';

// 把推播用的 hooks 加進主機上各個 AI 工具的設定：完成一輪、需要你回應時通知手機。
//
// 用法：
//   node scripts/install-hooks.js                  幫這台主機上有的工具都裝（重複執行不會重複加）
//   node scripts/install-hooks.js codex qwen       只裝指定的工具
//   node scripts/install-hooks.js --uninstall      移除
//   node scripts/install-hooks.js --dry-run        只顯示會改什麼，不寫入
//
// 修改前會備份成 <檔名>.bak-<時間>，其他設定與你自己的 hooks 都不動。
// hook 只在 DevilShell 開的終端機裡才有作用，其他地方執行到會立刻結束。

const fs = require('fs');
const os = require('os');
const path = require('path');

const home = os.homedir();
const hookScript = path.resolve(__dirname, 'claude-hook.js').replace(/\\/g, '/');
const MARKER = 'claude-hook.js';
// claude 不帶工具名稱：與舊版安裝的指令相同
const command = (event, tool) => `node "${hookScript}" ${event}${tool === 'claude' ? '' : ` ${tool}`}`;

// events：[工具的事件名稱, 我們的事件, matcher]；timeout 的單位各家不同
const dir = (env, name) => process.env[env] || path.join(home, name);
const TARGETS = [
  { id: 'claude', label: 'Claude Code', dir: dir('CLAUDE_CONFIG_DIR', '.claude'), file: 'settings.json', timeout: 10,
    events: [['SessionStart', 'start'], ['Stop', 'stop'], ['Notification', 'notification']] },
  { id: 'codex', label: 'Codex', dir: dir('CODEX_HOME', '.codex'), file: 'hooks.json', timeout: 10,
    events: [['Stop', 'stop'], ['PermissionRequest', 'notification']],
    todo: '打開 Codex，輸入 /hooks，選擇信任這兩個 hook。沒有信任之前，Codex 不會執行它們。' },
  // Antigravity 也用 ~/.gemini，所以要看到 settings.json 才算有 Gemini CLI。timeout 是毫秒
  { id: 'gemini', label: 'Gemini CLI', dir: path.join(home, '.gemini'), file: 'settings.json', timeout: 10000, needFile: true,
    events: [['AfterAgent', 'stop'], ['Notification', 'notification', 'ToolPermission']] },
  // 只要「權限確認」：閒置提醒和「完成」是同一件事
  { id: 'qwen', label: 'Qwen Code', dir: path.join(home, '.qwen'), file: 'settings.json', timeout: 10,
    events: [['Stop', 'stop'], ['Notification', 'notification', 'permission_prompt']] },
];

const argv = process.argv.slice(2);
const uninstall = argv.includes('--uninstall');
const dryRun = argv.includes('--dry-run');
// --own：移除時只移除指向這一份程式的 hook（同一台可能還有另一份 DevilShell）
const own = argv.includes('--own');
const wanted = argv.filter((a) => !a.startsWith('--'));
const unknown = wanted.filter((w) => !TARGETS.some((t) => t.id === w));
if (unknown.length) {
  console.error(`不認得的工具：${unknown.join(', ')}（可用：${TARGETS.map((t) => t.id).join(', ')}）`);
  process.exit(1);
}

const isObject = (x) => !!x && typeof x === 'object' && !Array.isArray(x);

/// 回傳 true＝有改動
function apply(t) {
  const file = path.join(t.dir, t.file);
  const exists = fs.existsSync(file);
  if (uninstall && !exists) return false;
  const before = exists ? fs.readFileSync(file, 'utf8') : '';
  const settings = before.trim() ? JSON.parse(before) : {};
  if (!isObject(settings)) throw new Error('內容不是 JSON 物件');
  if (settings.hooks !== undefined && !isObject(settings.hooks)) throw new Error('hooks 欄位的格式不認得');
  const original = JSON.stringify(settings);
  const hooks = settings.hooks || {};
  for (const [name] of t.events) {
    if (hooks[name] === undefined) continue;
    if (!Array.isArray(hooks[name])) throw new Error(`hooks.${name} 的格式不認得`);
    // 移除我們之前加的，保留使用者自己的
    hooks[name] = hooks[name]
      .map((g) => (isObject(g) && Array.isArray(g.hooks)
        ? { ...g, hooks: g.hooks.filter((h) => !String((h && h.command) || '').includes(own ? hookScript : MARKER)) } : g))
      .filter((g) => !(isObject(g) && Array.isArray(g.hooks) && g.hooks.length === 0));
    if (hooks[name].length === 0) delete hooks[name];
  }
  if (!uninstall) {
    for (const [name, event, matcher] of t.events) {
      hooks[name] = hooks[name] || [];
      hooks[name].push({
        ...(matcher ? { matcher } : {}),
        hooks: [{ type: 'command', command: command(event, t.id), timeout: t.timeout }],
      });
    }
  }
  if (Object.keys(hooks).length) settings.hooks = hooks;
  else delete settings.hooks;
  if (JSON.stringify(settings) === original) return false;

  const out = JSON.stringify(settings, null, 2) + '\n';
  if (dryRun) {
    console.log(`--- ${file}\n${JSON.stringify({ hooks: settings.hooks }, null, 2)}`);
    return true;
  }
  fs.mkdirSync(t.dir, { recursive: true });
  if (exists) fs.copyFileSync(file, `${file}.bak-${new Date().toISOString().replace(/[:.]/g, '-')}`);
  fs.writeFileSync(file, out);
  return true;
}

const todos = [];
let failed = false;
for (const t of TARGETS) {
  const found = t.needFile ? fs.existsSync(path.join(t.dir, t.file)) : fs.existsSync(t.dir);
  if (wanted.length ? !wanted.includes(t.id) : !found) {
    if (!wanted.length) console.log(`－ ${t.label}：這台主機沒有，略過`);
    continue;
  }
  try {
    const changed = apply(t);
    const done = uninstall ? '已移除' : '已安裝';
    console.log(`✓ ${t.label}：${dryRun ? (changed ? '會修改' : '不需修改') : changed ? `${done}（${path.join(t.dir, t.file)}）` : uninstall ? '沒有安裝' : '先前已安裝'}`);
    if (!uninstall && changed && t.todo) todos.push(`${t.label}：${t.todo}`);
  } catch (e) {
    failed = true;
    console.error(`✗ ${t.label}：沒有修改 ${path.join(t.dir, t.file)}（${e.message}）`);
  }
}
if (todos.length) console.log(`\n⚠️ 還要你自己做：\n${todos.map((x) => `  - ${x}`).join('\n')}`);
if (failed) process.exitCode = 1;
