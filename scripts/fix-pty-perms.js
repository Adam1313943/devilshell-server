'use strict';
// node-pty 用 prebuilds 時，解壓出的 spawn-helper 可能沒有執行權限，
// 導致在 macOS/Linux 上 spawn 失敗（posix_spawnp failed）。
// 這支 postinstall 腳本自動補上權限。Windows 用 ConPTY，不需要。
const fs = require('fs');
const path = require('path');

if (process.platform === 'win32') process.exit(0);

const base = path.join(__dirname, '..', 'node_modules', 'node-pty', 'prebuilds');
let fixed = 0;
try {
  for (const dir of fs.readdirSync(base)) {
    const helper = path.join(base, dir, 'spawn-helper');
    if (fs.existsSync(helper)) {
      fs.chmodSync(helper, 0o755);
      fixed++;
    }
  }
  console.log(`[fix-pty-perms] 已處理 ${fixed} 個 spawn-helper`);
} catch (e) {
  // node-pty 若是從原始碼編譯（build/Release），不會有 prebuilds，略過即可
  console.log('[fix-pty-perms] 略過：', e.message);
}
