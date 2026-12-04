'use strict';

// 檢查伺服器是不是放到公開的網際網路上，是的話要警告。
//   bindExposure(hosts)  啟動前：看監聽位址
//   requestIsPublic(req) 執行中：看連線來源（路由器轉送、Tunnel、Funnel 在啟動時看不出來）
// 看不出來的情況：雲端主機把公開 IP 轉成內部 IP，而且還沒有人從外面連進來。

const os = require('os');
const net = require('net');

/// 私人網路、Tailscale、本機位址；其他的 IP 都當成公開
function isPrivateIP(raw) {
  let ip = String(raw || '').trim().replace(/^\[|\]$/g, '').replace(/%.*$/, '').toLowerCase();
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(ip);
  if (mapped) ip = mapped[1];
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  if (net.isIPv6(ip)) return ip === '::' || ip === '::1' || /^f[cd]/.test(ip) || /^fe[89ab]/.test(ip);
  return false;
}
const isPublicIP = (ip) => net.isIP(String(ip || '').replace(/%.*$/, '')) > 0 && !isPrivateIP(ip);
const isTailscaleOrLocal = (h) => h === 'localhost' || h === '::1' || /^127\./.test(h) ||
  /^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(h) || /^fd7a:115c:a1e0:/i.test(h);

/// { level: 'public'|'lan'|'private', addresses }
function bindExposure(hosts, interfaces = os.networkInterfaces()) {
  const all = Object.values(interfaces).flat().filter((i) => i && !i.internal);
  const addrs = [];
  let lan = false;
  for (const h of hosts) {
    if (h === '0.0.0.0' || h === '::') {
      lan = true;
      for (const i of all) {
        const v4 = i.family === 'IPv4' || i.family === 4;
        if ((v4 || h === '::') && isPublicIP(i.address)) addrs.push(i.address);
      }
    } else if (isPublicIP(h)) addrs.push(h);
    else if (!isTailscaleOrLocal(h)) lan = true;
  }
  return { level: addrs.length ? 'public' : lan ? 'lan' : 'private', addresses: [...new Set(addrs)] };
}

/// 從公開網路來的連線：來源是公開 IP，或經過本機的 Tunnel／反向代理轉進來
function requestIsPublic(req) {
  if (isPublicIP(req.socket && req.socket.remoteAddress)) return true;
  const h = req.headers || {};
  if (h['tailscale-funnel-request'] || h['cf-ray']) return true;
  return String(h['x-forwarded-for'] || '').split(',').some((ip) => isPublicIP(ip.trim()));
}

module.exports = { isPrivateIP, isPublicIP, bindExposure, requestIsPublic };
