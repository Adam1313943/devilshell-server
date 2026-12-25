#!/usr/bin/env node
'use strict';

// 經由中繼連到 DevilShell Server 的小工具（測試用，也可以給網頁版用）。
// 在本機開一個 http://127.0.0.1:<port>，每條連線都經中繼轉到 Server，
// 並在這裡做內層 TLS：只接受指紋相符的 Server 憑證，所以中繼和中間的 proxy 看不到內容。
//
//   node tunnel/client.js '<devilshell://pair?... 配對網址>' [--port 8123]
//
// 開好之後在瀏覽器打開印出來的網址就能用網頁版。

const net = require('net');
const tls = require('tls');
const crypto = require('crypto');
const WebSocket = require('ws');
const { wsOptions } = require('./proxy');

const args = process.argv.slice(2);
const link = args.find((a) => a.startsWith('devilshell://'));
const portArg = args.indexOf('--port');
const PORT = portArg >= 0 ? parseInt(args[portArg + 1], 10) : 0;
if (!link) {
  console.error('用法：node tunnel/client.js \'devilshell://pair?...\' [--port 8123]');
  process.exit(1);
}
const q = new URL(link).searchParams;
const RELAY = (q.get('relay') || '').replace(/\/+$/, '');
const ID = q.get('id');
const FP = (q.get('fp') || '').toLowerCase();
const TOKEN = q.get('token');
if (!RELAY || !ID || !/^[0-9a-f]{64}$/.test(FP)) {
  console.error('配對網址缺少 relay、id 或 fp');
  process.exit(1);
}

const log = (m) => console.log(`[${new Date().toISOString()}] ${m}`);
let count = 0;

const server = net.createServer((local) => {
  const n = ++count;
  local.pause();
  local.on('error', () => {});
  const target = `${RELAY}/c/${ID}`;
  const { via, ...opts } = wsOptions(target);
  const ws = new WebSocket(target, { ...opts, handshakeTimeout: 20000, perMessageDeflate: false });
  ws.on('unexpected-response', (req, res) => {
    log(`#${n} 中繼回應 ${res.statusCode}${res.statusCode === 404 ? '（Server 目前沒有連上中繼）' : ''}`);
    ws.terminate();
    local.destroy();
  });
  ws.on('error', (e) => { log(`#${n} 中繼連線錯誤：${e.message}`); local.destroy(); });
  ws.on('open', () => {
    const raw = WebSocket.createWebSocketStream(ws);
    raw.on('error', () => {});
    const t = tls.connect({ socket: raw, rejectUnauthorized: false, ALPNProtocols: ['http/1.1'] });
    t.on('error', (e) => { log(`#${n} TLS 錯誤：${e.message}`); local.destroy(); });
    t.once('secureConnect', () => {
      const cert = t.getPeerCertificate(true);
      const fp = cert && cert.raw ? crypto.createHash('sha256').update(cert.raw).digest('hex') : '';
      if (fp !== FP) {
        log(`#${n} ⚠️ Server 憑證指紋不符，中斷連線（可能有人冒充，或 Server 換了憑證要重新配對）`);
        t.destroy();
        local.destroy();
        return;
      }
      local.pipe(t);
      t.pipe(local);
      local.resume();
      local.on('close', () => t.destroy());
      t.on('close', () => local.destroy());
    });
  });
});

server.listen(PORT, '127.0.0.1', () => {
  const { port } = server.address();
  const v = wsOptions(`${RELAY}/c/${ID}`).via;
  console.log(`經中繼 ${RELAY} 連到 Server ${ID.slice(0, 6)}…${v ? `（經 proxy ${v}）` : ''}`);
  console.log(`在瀏覽器打開：http://127.0.0.1:${port}/${TOKEN ? '?token=' + TOKEN : ''}`);
});
