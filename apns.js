'use strict';

// APNs（Apple 推播）用戶端：ES256 JWT 簽章、HTTP/2 連線重用。
// 伺服器（push.js，有自己的 .p8 時直接發）與推播轉送服務（relay/index.js）共用。

const fs = require('fs');
const http2 = require('http2');
const crypto = require('crypto');

class Apns {
  constructor({ keyFile, keyId, teamId, topic, hostOverride }) {
    this.keyId = keyId;
    this.teamId = teamId;
    this.topic = topic;
    this.hostOverride = hostOverride;
    this.key = crypto.createPrivateKey(fs.readFileSync(keyFile));
    this.jwt = null;
    this.jwtAt = 0;
    this.sessions = {};
  }

  /// APNs 的 provider token：ES256 JWT，20～60 分鐘內重用（太常換會被 APNs 拒絕）
  token() {
    const now = Math.floor(Date.now() / 1000);
    if (this.jwt && now - this.jwtAt < 50 * 60) return this.jwt;
    const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
    const unsigned = `${b64({ alg: 'ES256', kid: this.keyId })}.${b64({ iss: this.teamId, iat: now })}`;
    const sig = crypto.sign('sha256', Buffer.from(unsigned), { key: this.key, dsaEncoding: 'ieee-p1363' });
    this.jwt = `${unsigned}.${sig.toString('base64url')}`;
    this.jwtAt = now;
    return this.jwt;
  }

  host(environment) {
    if (this.hostOverride) return this.hostOverride;
    return environment === 'sandbox' ? 'api.sandbox.push.apple.com' : 'api.push.apple.com';
  }

  session(environment) {
    const host = this.host(environment);
    let s = this.sessions[host];
    if (s && !s.closed && !s.destroyed) return s;
    s = http2.connect(`https://${host}`, this.hostOverride ? { rejectUnauthorized: false } : {});
    s.on('error', () => {});
    s.on('goaway', () => s.close());
    s.setTimeout(10 * 60 * 1000, () => s.close());
    this.sessions[host] = s;
    return s;
  }

  /// 送一則推播；回傳 { status, reason }
  send(deviceToken, environment, payload, { collapseId } = {}) {
    return new Promise((resolve) => {
      let req;
      try {
        const headers = {
          ':method': 'POST',
          ':path': `/3/device/${deviceToken}`,
          authorization: `bearer ${this.token()}`,
          'apns-topic': this.topic,
          'apns-push-type': 'alert',
          'apns-priority': '10',
        };
        if (collapseId) headers['apns-collapse-id'] = collapseId.slice(0, 64);
        req = this.session(environment).request(headers);
      } catch (e) {
        resolve({ status: 0, reason: e.message });
        return;
      }
      let status = 0;
      let body = '';
      req.setEncoding('utf8');
      req.on('response', (h) => { status = h[':status']; });
      req.on('data', (d) => { body += d; });
      req.on('end', () => {
        let reason = '';
        try { reason = body ? JSON.parse(body).reason || '' : ''; } catch {}
        resolve({ status, reason });
      });
      req.on('error', (e) => resolve({ status: 0, reason: e.message }));
      req.setTimeout(15000, () => { req.close(); resolve({ status: 0, reason: 'timeout' }); });
      req.end(JSON.stringify(payload));
    });
  }

  /// 送出；裝置碼的環境不對（BadDeviceToken）時換另一個環境再試一次。
  /// 裝置碼屬於 sandbox 還是 production 取決於 App 的簽章（開發簽章＝sandbox），App 自己不一定知道。
  /// 回傳 { status, reason, environment }，environment 是實際成功（或最後嘗試）的環境
  async sendAuto(deviceToken, environment, payload, opts) {
    const first = environment === 'sandbox' ? 'sandbox' : 'production';
    let r = await this.send(deviceToken, first, payload, opts);
    if (r.status === 400 && r.reason === 'BadDeviceToken' && !this.hostOverride) {
      const other = first === 'sandbox' ? 'production' : 'sandbox';
      const r2 = await this.send(deviceToken, other, payload, opts);
      if (r2.status === 200 || r2.reason !== 'BadDeviceToken') return { ...r2, environment: other };
    }
    return { ...r, environment: first };
  }

  close() {
    for (const s of Object.values(this.sessions)) { try { s.close(); } catch {} }
    this.sessions = {};
  }
}

module.exports = { Apns };
