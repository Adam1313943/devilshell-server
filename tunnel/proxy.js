'use strict';

// 往外連線時穿過 HTTP proxy（HTTP CONNECT），給受限網路用，例如 ChatGPT dots 的 VM：
// 那裡不能直接連外網，只能走 HTTPS_PROXY，而且 proxy 會用自己的憑證解開 HTTPS，
// 所以還要信任系統憑證庫（proxy 的 CA 裝在系統裡，不在 Node 內建的清單）。

const http = require('http');
const net = require('net');
const tls = require('tls');

/// Node 內建 CA + 系統 CA（Node 22.15／23.5 以上才有 getCACertificates；舊版只用內建）
let caCache;
function caList() {
  if (caCache !== undefined) return caCache;
  caCache = null;
  if (typeof tls.getCACertificates !== 'function') return caCache;
  const all = new Set();
  for (const type of ['default', 'system']) {
    try { for (const c of tls.getCACertificates(type)) all.add(c); } catch {}
  }
  if (all.size) caCache = [...all];
  return caCache;
}

/// NO_PROXY 有沒有包含這台主機（支援 *、網域後綴、IPv4 CIDR）
function bypass(host, port) {
  const list = process.env.NO_PROXY || process.env.no_proxy || '';
  host = host.replace(/^\[|\]$/g, '').toLowerCase();
  for (let e of list.split(/[\s,]+/).filter(Boolean)) {
    e = e.toLowerCase();
    if (e === '*') return true;
    const cidr = /^(\d+\.\d+\.\d+\.\d+)\/(\d+)$/.exec(e);
    if (cidr) {
      if (net.isIPv4(host)) {
        const bl = new net.BlockList();
        bl.addSubnet(cidr[1], parseInt(cidr[2], 10), 'ipv4');
        if (bl.check(host, 'ipv4')) return true;
      }
      continue;
    }
    const m = /^(.*?)(?::(\d+))?$/.exec(e.replace(/^\[|\]$/g, ''));
    if (m[2] && String(port) !== m[2]) continue;
    const d = m[1].replace(/^\*?\./, '');
    if (host === d || host.endsWith('.' + d)) return true;
  }
  return false;
}

/// 這個 ws:// 或 wss:// 網址要用的 proxy（URL 物件）；不用 proxy 時回傳 null
function proxyFor(target) {
  const u = new URL(target);
  const secure = u.protocol === 'wss:' || u.protocol === 'https:';
  const port = u.port || (secure ? 443 : 80);
  if (bypass(u.hostname, port)) return null;
  const e = process.env;
  const raw = secure
    ? e.WSS_PROXY || e.wss_proxy || e.HTTPS_PROXY || e.https_proxy
    : e.WS_PROXY || e.ws_proxy || e.HTTP_PROXY || e.http_proxy;
  if (!raw) return null;
  const p = new URL(raw);
  if (p.protocol !== 'http:') throw new Error(`只支援 http:// 的 proxy（目前是 ${p.protocol}）`);
  return p;
}

/// 給 ws 的 createConnection：先對 proxy 送 CONNECT，通了再在上面做 TLS
function connectVia(proxy, secure = true) {
  return (opts, cb) => {
    const host = opts.host || opts.hostname;
    const port = opts.port || 443;
    const headers = { Host: `${host}:${port}` };
    if (proxy.username) {
      const cred = `${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`;
      headers['Proxy-Authorization'] = 'Basic ' + Buffer.from(cred).toString('base64');
    }
    const req = http.request({
      host: proxy.hostname, port: proxy.port || 80, method: 'CONNECT', path: `${host}:${port}`, headers,
      timeout: 15000,
    });
    let done = false;
    const finish = (err, sock) => { if (!done) { done = true; cb(err, sock); } };
    req.on('timeout', () => req.destroy(new Error('proxy 沒有回應')));
    req.on('error', (e) => finish(new Error(`proxy 連線失敗：${e.message}`)));
    req.on('connect', (res, sock) => {
      if (res.statusCode !== 200) {
        sock.destroy();
        return finish(new Error(`proxy 拒絕連線（${res.statusCode}）`));
      }
      if (!secure) return finish(null, sock);
      const sni = net.isIP(host) ? undefined : opts.servername || host;
      const t = tls.connect({ socket: sock, servername: sni, ALPNProtocols: ['http/1.1'], ...(caList() ? { ca: caList() } : {}) });
      t.once('secureConnect', () => finish(null, t));
      t.once('error', (e) => finish(e));
    });
    req.end();
  };
}

/// 給 new WebSocket(url, options) 用的額外選項（proxy 與系統 CA）
function wsOptions(target) {
  const p = proxyFor(target);
  const secure = /^(wss|https):/.test(target);
  if (p) return { createConnection: connectVia(p, secure), via: `${p.hostname}:${p.port}` };
  return caList() ? { ca: caList() } : {};
}

module.exports = { proxyFor, connectVia, wsOptions, caList, bypass };
