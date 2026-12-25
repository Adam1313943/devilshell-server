'use strict';

// Server 在中繼上的身分：
//   id        中繼上的名字（App 用它找到這台 Server）
//   secret    向中繼註冊用的密碼（中繼只存雜湊；第一次註冊的人擁有這個 id）
//   key/cert  內層 TLS 用的自簽憑證。App 只接受這張憑證（比對 SHA-256 指紋），
//             所以中繼、Cloudflare、公司的 proxy 都看不到內容
//
// 憑證用 Node 內建的 crypto 自己組，不需要 openssl（Windows 常常沒有）。

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

// ---------- 最小的 DER 編碼 ----------
function derLen(n) {
  if (n < 0x80) return Buffer.from([n]);
  const b = [];
  while (n) { b.unshift(n & 0xff); n = Math.floor(n / 256); }
  return Buffer.from([0x80 | b.length, ...b]);
}
const tlv = (tag, ...parts) => {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag]), derLen(body.length), body]);
};
const seq = (...p) => tlv(0x30, ...p);
const set = (...p) => tlv(0x31, ...p);
const int = (buf) => tlv(0x02, buf[0] & 0x80 ? Buffer.concat([Buffer.from([0]), buf]) : buf);
function oid(s) {
  const a = s.split('.').map(Number);
  const out = [a[0] * 40 + a[1]];
  for (const v of a.slice(2)) {
    const st = [v & 0x7f];
    let x = Math.floor(v / 128);
    while (x) { st.unshift((x & 0x7f) | 0x80); x = Math.floor(x / 128); }
    out.push(...st);
  }
  return tlv(0x06, Buffer.from(out));
}
const utf8 = (s) => tlv(0x0c, Buffer.from(s, 'utf8'));
const utcTime = (d) => tlv(0x17, Buffer.from(d.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z'));

/// 產生 ECDSA P-256 自簽憑證（有效 20 年）。回傳 PEM 格式的 { key, cert }
function selfSigned(commonName = 'DevilShell') {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  const name = seq(set(seq(oid('2.5.4.3'), utf8(commonName))));
  const sigAlg = seq(oid('1.2.840.10045.4.3.2')); // ecdsa-with-SHA256
  const serial = crypto.randomBytes(16);
  serial[0] &= 0x7f;
  const now = Date.now();
  const tbs = seq(
    tlv(0xa0, int(Buffer.from([2]))),              // v3
    int(serial),
    sigAlg,
    name,
    seq(utcTime(new Date(now - 86400e3)), utcTime(new Date(now + 20 * 365 * 86400e3))),
    name,
    spki,
  );
  const sig = crypto.sign('sha256', tbs, { key: privateKey, dsaEncoding: 'der' });
  const der = seq(tbs, sigAlg, tlv(0x03, Buffer.concat([Buffer.from([0]), sig])));
  const pem = (label, buf) =>
    `-----BEGIN ${label}-----\n${buf.toString('base64').match(/.{1,64}/g).join('\n')}\n-----END ${label}-----\n`;
  return { key: privateKey.export({ type: 'pkcs8', format: 'pem' }), cert: pem('CERTIFICATE', der) };
}

/// 憑證 DER 的 SHA-256（小寫 hex，64 字）。App 用它釘選憑證
function fingerprint(certPem) {
  return new crypto.X509Certificate(certPem).fingerprint256.replace(/:/g, '').toLowerCase();
}

/// 中繼 id：小寫英數 20 字（約 100 bits），放在網址裡
function newId() {
  const abc = 'abcdefghijklmnopqrstuvwxyz234567';
  return [...crypto.randomBytes(20)].map((b) => abc[b & 31]).join('');
}

/// 讀取身分檔；沒有就建立一個（權限 600）
function loadOrCreate(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (j.id && j.secret && j.key && j.cert) return { ...j, fingerprint: fingerprint(j.cert) };
  } catch (e) {
    if (e.code !== 'ENOENT') throw new Error(`無法讀取中繼身分檔 ${file}：${e.message}`);
  }
  const { key, cert } = selfSigned();
  const j = { id: newId(), secret: crypto.randomBytes(32).toString('hex'), key, cert, created: new Date().toISOString() };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(j, null, 2), { mode: 0o600 });
  return { ...j, fingerprint: fingerprint(cert) };
}

/// 給 App 掃的配對網址
function pairUrl({ relay, id, fingerprint: fp, token, name }) {
  const q = new URLSearchParams({ relay, id, fp, token });
  if (name) q.set('name', name);
  return `devilshell://pair?${q}`;
}

module.exports = { selfSigned, fingerprint, loadOrCreate, pairUrl, newId };
