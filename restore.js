'use strict';

// 服務重啟後自動接回：記住每個終端機的資料夾、名稱、正在跑的 AI 與對話編號。
// App 用原本的 session id 連回來時，用同一個 id 重開終端機，並接回同一段對話。
// 只存這些資訊，不存終端機內容。重啟當下正在跑的指令不會繼續。

const fs = require('fs');
const path = require('path');

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';

/// 從對話紀錄的檔名取出對話編號；不是預期的樣子就回 null（編號會放進指令，格式要嚴格）
function conversationId(log) {
  if (!log || typeof log.file !== 'string') return null;
  const name = path.basename(log.file.replace(/\\/g, '/'));
  const m = log.tool === 'claude' ? new RegExp(`^(${UUID})\\.jsonl$`).exec(name)
    : log.tool === 'codex' ? new RegExp(`^rollout-.*-(${UUID})\\.jsonl$`).exec(name) : null;
  return m ? m[1] : null;
}

/// 接回對話的參數（接在工具指令後面）
function resumeArgs(toolId, id) {
  if (!new RegExp(`^${UUID}$`).test(String(id || ''))) return '';
  return toolId === 'claude' ? ` --resume ${id}` : toolId === 'codex' ? ` resume ${id}` : '';
}

function createStore(file, log = console.log) {
  let timer = null;
  let due = 0;
  let closed = false;

  function load() {
    try {
      const list = JSON.parse(fs.readFileSync(file, 'utf8'));
      return Array.isArray(list) ? list.filter((e) => e && typeof e.id === 'string' && typeof e.cwd === 'string') : [];
    } catch {
      return [];
    }
  }

  function write(list) {
    try {
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(list, null, 1), { mode: 0o600 });
      fs.renameSync(tmp, file);
    } catch (e) {
      log(`[restore] 無法寫入 ${file}：${e.message}`);
    }
  }

  return {
    load,
    /// 過一會再存。終端機或 AI「不見了」要多等幾秒才存：
    /// 服務被停止時它們常常先結束，那不是使用者關的，不能忘記
    schedule(snapshot, delay) {
      if (closed) return;
      const at = Date.now() + delay;
      if (timer && due >= at) return;
      clearTimeout(timer);
      due = at;
      timer = setTimeout(() => {
        timer = null;
        if (!closed) write(snapshot());
      }, delay);
      timer.unref();
    },
    /// 服務要結束了：之後不再寫，保留最後一次的內容
    close() {
      closed = true;
      clearTimeout(timer);
    },
  };
}

module.exports = { createStore, conversationId, resumeArgs };
