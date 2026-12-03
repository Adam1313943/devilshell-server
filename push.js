'use strict';

// 推播通知（APNs）：裝置註冊、事件 → 推播。
//
// 兩種送法：
//   1. 推播轉送服務（預設）：把通知交給 DEVILSHELL_PUSH_RELAY（預設 https://push.momosoft.one），
//      由它用 App 開發者的金鑰轉給 Apple。使用者不需要任何 Apple 金鑰。
//   2. 直接連 Apple：有設定下面的 .p8 金鑰時優先使用（App 開發者自己、或自己編譯 App 的人）。
//
// 設定（.env）：
//   DEVILSHELL_PUSH_RELAY      推播轉送服務網址；設成 off 停用（預設 https://push.momosoft.one）
//   DEVILSHELL_APNS_KEY_FILE   Apple 開發者後台建立的 .p8 金鑰檔路徑（Keys → Apple Push Notifications service）
//   DEVILSHELL_APNS_KEY_ID     金鑰 ID（10 碼）
//   DEVILSHELL_APNS_TEAM_ID    Team ID（10 碼）
//   DEVILSHELL_APNS_TOPIC      App 的 bundle id（例 com.example.App）
//   DEVILSHELL_APNS_HOST       （測試用）覆寫 APNs 主機，例 localhost:8443
//
// 裝置清單存在 devices.json（不進 git）。

const fs = require('fs');
const path = require('path');
const { Apns } = require('./apns');
const { M, text, match } = require('./i18n');

const DEVICES_FILE = process.env.DEVILSHELL_DEVICES_FILE || path.join(__dirname, 'devices.json');

// 事件種類（App 可以分別開關）
const EVENTS = {
  stop: { title: M('stopTitle'), defaultBody: M('stopBody') },
  notification: { title: M('askTitle'), defaultBody: M('askBody') },
  aiExit: { title: M('exitTitle'), defaultBody: M('exitBody') },
  bell: { title: M('bellTitle'), defaultBody: M('bellBody') },
  idle: { title: M('idleTitle'), defaultBody: M('idleBody') },
  ended: { title: M('endedTitle'), defaultBody: M('endedBody') },
  expiring: { title: M('expiringTitle'), defaultBody: M('expiringBody') },
  test: { title: M('testTitle'), defaultBody: M('testBody') },
};

// ---------- 裝置清單 ----------

function loadDevices() {
  try {
    const list = JSON.parse(fs.readFileSync(DEVICES_FILE, 'utf8'));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
}

function saveDevices(list) {
  try {
    fs.writeFileSync(DEVICES_FILE, JSON.stringify(list, null, 2));
  } catch (e) {
    console.log(`[push] 無法寫入 ${DEVICES_FILE}：${e.message}`);
  }
}

const DEFAULT_RELAY = 'https://push.momosoft.one';

// onlyWhenDetached：名稱沿用舊版，現在的意思是「有人正在看的終端機不通知」
const DEFAULT_PREFS = {
  stop: true, notification: true, aiExit: true, bell: true, ended: true, expiring: true, onlyWhenDetached: true,
};

function createPush(log = console.log) {
  const cfg = {
    keyFile: process.env.DEVILSHELL_APNS_KEY_FILE,
    keyId: process.env.DEVILSHELL_APNS_KEY_ID,
    teamId: process.env.DEVILSHELL_APNS_TEAM_ID,
    topic: process.env.DEVILSHELL_APNS_TOPIC,
    hostOverride: process.env.DEVILSHELL_APNS_HOST || '',
  };
  let apns = null;
  let configError = null;
  const relayRaw = (process.env.DEVILSHELL_PUSH_RELAY || DEFAULT_RELAY).trim();
  const relay = /^(off|none|false|0)$/i.test(relayRaw) ? '' : relayRaw.replace(/\/+$/, '');
  if (cfg.keyFile && cfg.keyId && cfg.teamId && cfg.topic) {
    try {
      apns = new Apns(cfg);
    } catch (e) {
      configError = M('apnsKeyError', { why: e.message });
    }
  } else if (!relay) {
    configError = M('pushOff');
  }
  // 有金鑰但讀取失敗時也退回轉送服務
  const mode = apns ? 'direct' : relay ? 'relay' : null;
  if (mode === 'relay') configError = null;

  /// 送出一則推播；回傳 { status, reason, environment }
  async function sendPayload(device, payload, collapseId) {
    if (mode === 'direct') return apns.sendAuto(device.deviceToken, device.environment, payload, { collapseId });
    try {
      const res = await fetch(`${relay}/v1/push`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ deviceToken: device.deviceToken, environment: device.environment, collapseId, payload }),
        signal: AbortSignal.timeout(20000),
      });
      let j = {};
      try { j = await res.json(); } catch {}
      return { status: j.status || res.status, reason: j.reason || (res.ok ? '' : `relay HTTP ${res.status}`),
               environment: j.environment || device.environment };
    } catch (e) {
      return { status: 0, reason: text(M('relayDown', { why: e.message }), device.lang) };
    }
  }
  let devices = loadDevices();
  const recent = new Map(); // 同 session 同事件 5 秒內不重複

  function register(info) {
    const token = String(info.deviceToken || '').replace(/[^0-9a-fA-F]/g, '');
    if (token.length < 32 || token.length > 200) throw new Error('invalid deviceToken');
    const environment = info.environment === 'sandbox' ? 'sandbox' : 'production';
    const prefs = { ...DEFAULT_PREFS };
    for (const k of Object.keys(DEFAULT_PREFS)) {
      if (info.prefs && typeof info.prefs[k] === 'boolean') prefs[k] = info.prefs[k];
    }
    const entry = {
      deviceToken: token.toLowerCase(),
      environment,
      clientServerId: String(info.clientServerId || '').slice(0, 64),
      name: String(info.name || '').slice(0, 80),
      // 通知要用的語言；舊版 App 不會帶＝繁中
      lang: info.lang ? match(info.lang) || 'en' : 'zh-Hant',
      prefs,
      updated: Date.now(),
    };
    devices = devices.filter((d) => d.deviceToken !== entry.deviceToken);
    devices.push(entry);
    saveDevices(devices);
    return entry;
  }

  function unregister(deviceToken) {
    const t = String(deviceToken || '').toLowerCase();
    const before = devices.length;
    devices = devices.filter((d) => d.deviceToken !== t);
    if (devices.length !== before) saveDevices(devices);
    return before !== devices.length;
  }

  async function deliver(device, event, { sessionId, title, body, heading }) {
    const meta = EVENTS[event];
    const payload = {
      aps: {
        alert: { title: text(heading || meta.title, device.lang), body: text(body || meta.defaultBody, device.lang), ...(title ? { subtitle: title } : {}) },
        sound: 'default',
        'thread-id': sessionId || 'devilshell',
      },
      event,
      sessionId: sessionId || null,
      clientServerId: device.clientServerId || null,
    };
    const r = await sendPayload(device, payload, sessionId ? `${sessionId}:${event}` : undefined);
    if (r.status === 200) {
      // 裝置碼實際屬於另一個環境（例如開發簽章的 App 回報 production）：記下來，下次直接用對的
      if (r.environment && r.environment !== device.environment) {
        device.environment = r.environment;
        saveDevices(devices);
      }
      return r;
    }
    log(`[push] ${device.name || device.deviceToken.slice(0, 8)} 推播失敗 ${r.status} ${r.reason}`);
    // 裝置已移除 App／token 失效：從清單拿掉
    if (r.status === 410 || r.reason === 'BadDeviceToken' || r.reason === 'Unregistered') {
      unregister(device.deviceToken);
    }
    return r;
  }

  /// 發送事件。session：{ id, title, watched, force }
  /// message、heading 可以是字串，或 i18n 的 M(...)（依各裝置的語言顯示）
  /// （watched＝有人正在看；force＝使用者開了「這次跑完通知我」，不管事件開關）
  async function notify(event, session, message, heading) {
    if (!mode || !EVENTS[event]) return 0;
    const key = `${session ? session.id : ''}:${event}`;
    const last = recent.get(key) || 0;
    if (Date.now() - last < 5000) return 0;
    recent.set(key, Date.now());
    let sent = 0;
    let watching = 0;
    for (const d of [...devices]) {
      // 舊版 App 註冊的裝置沒有新的開關：用預設值
      const prefs = { ...DEFAULT_PREFS, ...d.prefs };
      if (event !== 'idle' && !prefs[event] && !(session && session.force)) continue;
      if (prefs.onlyWhenDetached && session && session.watched) { watching++; continue; }
      const r = await deliver(d, event, { sessionId: session && session.id, title: session && session.title, body: message, heading });
      if (r.status === 200) sent++;
    }
    if (sent) log(`[push] ${event}${session ? ` session ${session.id.slice(0, 8)}` : ''} → ${sent} 台裝置`);
    if (watching) log(`[push] ${event}${session ? ` session ${session.id.slice(0, 8)}` : ''} 有人正在看，${watching} 台裝置不通知`);
    return sent;
  }

  async function test(deviceToken) {
    if (!mode) return { status: 0, reason: text(configError) };
    const d = devices.find((x) => x.deviceToken === String(deviceToken || '').toLowerCase());
    if (!d) return { status: 404, reason: 'device not registered' };
    return deliver(d, 'test', {});
  }

  return {
    get configured() { return !!mode; },
    get mode() { return mode; },
    configErrorText: (lang) => text(configError, lang),
    get deviceCount() { return devices.length; },
    register,
    unregister,
    notify,
    test,
    close: () => apns && apns.close(),
  };
}

module.exports = { createPush, EVENTS, Apns };
