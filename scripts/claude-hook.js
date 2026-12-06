#!/usr/bin/env node
'use strict';

// Claude Code hook → DevilShell 推播。
// 用法（由 scripts/install-hooks.js 寫進各工具的設定）：
//   node claude-hook.js start          claude 打開、接回或 /clear（SessionStart hook；只記下對話紀錄檔的位置）
//   node claude-hook.js stop           claude 回完一輪（Stop hook）
//   node claude-hook.js notification   claude 需要你回應（Notification hook：權限確認、等待輸入）
//
//   node claude-hook.js exit <代碼>    （伺服器自動啟動的）AI 工具結束，由 shell 呼叫
//   node claude-hook.js installed      伺服器幫忙安裝的工具裝好了：請伺服器重新偵測
//
// 只有在 DevilShell 開的 session 裡執行的 claude 才會有 DEVILSHELL_* 環境變數；
// 其他地方（例如直接在電腦上開的 claude）執行時什麼都不做。
// 任何錯誤都靜靜結束（exit 0、不輸出），絕不影響 claude 本身。

const event = process.argv[2];
const sessionId = process.env.DEVILSHELL_SESSION_ID;
const url = process.env.DEVILSHELL_NOTIFY_URL;
// HOOK_ID 與 HOOK_SECRET 內容相同：有些工具（例如 Gemini CLI 的嚴格設定）會把名稱含 SECRET 的環境變數拿掉
const secret = process.env.DEVILSHELL_HOOK_SECRET || process.env.DEVILSHELL_HOOK_ID;
// 第三個參數＝工具（沒帶＝claude）；exit 的第三個參數是結束代碼
const tool = event === 'start' || event === 'stop' || event === 'notification' ? process.argv[3] : undefined;

// Codex 的 Stop、Gemini 的 hook 規定 stdout 要是 JSON；空物件＝不做任何決定
if ((tool === 'codex' && event === 'stop') || tool === 'gemini') process.stdout.write('{}\n');

if (!sessionId || !url || !secret || !['start', 'stop', 'notification', 'exit', 'installed'].includes(event)) {
  process.exit(0);
}

// 最多等 3 秒（stdin + 送出），超過就放棄
setTimeout(() => process.exit(0), 3000).unref();

if (event === 'exit' || event === 'installed') {
  send({});
  return;
}

// 手動在終端機執行（stdin 是終端機、不是 claude 傳來的 JSON）時不要等輸入
if (process.stdin.isTTY) {
  send({});
  return;
}

let input = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => { input += d; });
process.stdin.on('error', () => send({}));
process.stdin.on('end', () => {
  let data = {};
  try { data = JSON.parse(input); } catch {}
  send(data);
});

function send(data) {
  // Notification hook 的 message 例：「Claude needs your permission to use Bash」
  // 其他工具不轉送內容（可能含指令），Codex 只帶工具名稱
  let message;
  let wants;
  if (!tool && typeof data.message === 'string') message = data.message;
  else if (tool === 'codex' && event === 'notification' && /^[\w.:-]{1,60}$/.test(String(data.tool_name || ''))) {
    wants = data.tool_name;
  }
  // 對話紀錄檔的路徑：App 的「完整對話」用，只傳給自己的伺服器
  const transcript = typeof data.transcript_path === 'string' ? data.transcript_path : undefined;
  const cwd = typeof data.cwd === 'string' ? data.cwd : undefined;
  fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-devilshell-hook': secret },
    // pid：伺服器用來分辨是不是「AI 底下又開的 AI」（例如 claude 自己執行 claude -p），那種的不算
    body: JSON.stringify({ sessionId, event, message, wants, tool, transcript, cwd, pid: process.pid, code: event === 'exit' ? parseInt(process.argv[3], 10) : undefined }),
    signal: AbortSignal.timeout(2500),
  })
    .catch(() => {})
    .finally(() => process.exit(0));
}
