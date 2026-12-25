'use strict';

// Server 端：主動連到中繼並保持連線，把中繼轉來的每條 App 連線變成一個 Duplex stream，
// 交給 onStream（server.js 會再用 Server 自己的憑證把內層 TLS 解開）。
//
//   const a = new RelayAgent({ url, id, secret, onStream, log });
//   a.start();  a.stop();  a.status → { state, since, error }
//
// 支援 HTTPS_PROXY／WSS_PROXY（見 proxy.js）。斷線會自動重連（1、2、4… 秒，最多 30 秒）。

const { Duplex } = require('stream');
const WebSocket = require('ws');
const { T, frame, parse, HIGH_WATER, LOW_WATER, MAX_FRAME, HEARTBEAT_MS } = require('./protocol');
const { wsOptions } = require('./proxy');

class RelayStream extends Duplex {
  constructor(agent, id, meta) {
    super({ allowHalfOpen: false });
    this.agent = agent;
    this.id = id;
    this.meta = meta;
    this.peerPaused = false;   // 中繼叫我們先別送
    this.askedPause = false;   // 我們叫中繼先別送
    this.waiting = null;       // 等著繼續寫的 callback
    this.closeSent = false;
  }
  _write(chunk, enc, cb) {
    for (let i = 0; i < chunk.length; i += MAX_FRAME) this.agent.send(T.DATA, this.id, chunk.subarray(i, i + MAX_FRAME));
    if (!this.peerPaused && this.agent.buffered() < HIGH_WATER) return cb();
    this.waiting = cb;
    this.agent.watchDrain();
  }
  _read() {
    if (this.askedPause) {
      this.askedPause = false;
      this.agent.send(T.RESUME, this.id);
    }
  }
  _final(cb) {
    this.sendClose();
    cb();
  }
  _destroy(err, cb) {
    this.sendClose();
    this.agent.streams.delete(this.id);
    const w = this.waiting;
    this.waiting = null;
    if (w) w(err || new Error('stream closed'));
    cb(err);
  }
  sendClose() {
    if (this.closeSent) return;
    this.closeSent = true;
    this.agent.send(T.CLOSE, this.id);
  }
  // ---- 中繼送來的 ----
  incoming(buf) {
    if (!this.push(Buffer.from(buf)) && !this.askedPause) {
      this.askedPause = true;
      this.agent.send(T.PAUSE, this.id);
    }
  }
  remoteClosed() {
    this.closeSent = true;     // 對方已經關了，不用再通知
    this.push(null);
    setImmediate(() => this.destroy());
  }
  tryContinue() {
    if (this.waiting && !this.peerPaused && this.agent.buffered() < LOW_WATER) {
      const w = this.waiting;
      this.waiting = null;
      w();
    }
  }
}

class RelayAgent {
  constructor({ url, id, secret, onStream, log = console.log }) {
    this.url = url.replace(/\/+$/, '');
    this.id = id;
    this.secret = secret;
    this.onStream = onStream;
    this.log = log;
    this.streams = new Map();
    this.ws = null;
    this.stopped = true;
    this.retry = 0;
    this.status = { state: 'off', since: Date.now(), error: null };
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    this.connect();
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.retryTimer);
    clearInterval(this.beat);
    clearInterval(this.drainTimer);
    this.drainTimer = null;
    if (this.ws) this.ws.terminate();
    this.ws = null;
    this.closeAll();
    this.setState('off');
  }

  setState(state, error = null) {
    this.status = { state, since: Date.now(), error };
  }

  buffered() {
    return this.ws ? this.ws.bufferedAmount : 0;
  }

  send(type, id, payload) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) this.ws.send(frame(type, id, payload));
  }

  watchDrain() {
    if (this.drainTimer) return;
    this.drainTimer = setInterval(() => {
      if (this.buffered() >= LOW_WATER) return;
      clearInterval(this.drainTimer);
      this.drainTimer = null;
      for (const s of this.streams.values()) s.tryContinue();
    }, 50);
  }

  closeAll() {
    for (const s of this.streams.values()) {
      s.closeSent = true;
      s.destroy();
    }
    this.streams.clear();
  }

  connect() {
    const target = `${this.url}/agent?id=${this.id}`;
    let extra;
    try {
      extra = wsOptions(target);
    } catch (e) {
      this.setState('error', e.message);
      this.log(`[中繼] ${e.message}`);
      return this.scheduleRetry();
    }
    const { via, ...opts } = extra;
    this.setState('connecting');
    const ws = new WebSocket(target, {
      ...opts,
      headers: { Authorization: `Bearer ${this.secret}` },
      handshakeTimeout: 20000,
      maxPayload: 4 * MAX_FRAME,
      perMessageDeflate: false,
    });
    this.ws = ws;
    let alive = true;

    ws.on('open', () => {
      this.retry = 0;
      this.setState('connected');
      this.log(`[中繼] 已連上 ${this.url}${via ? `（經 proxy ${via}）` : ''}`);
      clearInterval(this.beat);
      this.beat = setInterval(() => {
        if (!alive) return ws.terminate();
        alive = false;
        ws.ping();
      }, HEARTBEAT_MS);
    });
    ws.on('pong', () => { alive = true; });
    ws.on('ping', () => { alive = true; });

    ws.on('message', (data, isBinary) => {
      alive = true;
      if (!isBinary) return;
      const f = parse(data);
      if (!f) return;
      const s = this.streams.get(f.id);
      switch (f.type) {
        case T.OPEN: {
          if (s) s.destroy();
          let meta = {};
          try { meta = JSON.parse(f.payload.toString()); } catch {}
          const st = new RelayStream(this, f.id, meta);
          this.streams.set(f.id, st);
          try {
            this.onStream(st, meta);
          } catch (e) {
            this.log(`[中繼] 處理連線失敗：${e.message}`);
            st.destroy();
          }
          break;
        }
        case T.DATA:
          if (s) s.incoming(f.payload);
          else this.send(T.CLOSE, f.id);
          break;
        case T.CLOSE:
          if (s) s.remoteClosed();
          break;
        case T.PAUSE:
          if (s) s.peerPaused = true;
          break;
        case T.RESUME:
          if (s) { s.peerPaused = false; s.tryContinue(); }
          break;
      }
    });

    ws.on('unexpected-response', (req, res) => {
      const code = res.statusCode;
      const msg = code === 403 ? '中繼拒絕：這個 ID 已經被別的 Server 用了（密碼不符）'
        : code === 429 ? '中繼拒絕：連線太頻繁，稍後再試'
        : `中繼回應 ${code}`;
      this.setState('error', msg);
      this.log(`[中繼] ${msg}`);
      if (code === 403) this.fatal = true;
      ws.terminate();
    });
    ws.on('error', (e) => {
      if (this.status.state !== 'error' || this.status.error !== e.message) this.log(`[中繼] 連線錯誤：${e.message}`);
      this.setState('error', e.message);
    });
    ws.on('close', (code) => {
      clearInterval(this.beat);
      if (this.ws === ws) this.ws = null;
      this.closeAll();
      if (this.stopped) return;
      if (this.status.state === 'connected') this.log(`[中繼] 斷線（${code}），重新連線中`);
      if (code === 4000) this.log('[中繼] 同一個 ID 在別的地方連上了（同一份設定開了兩個 Server？）');
      if (this.fatal) {
        this.log('[中繼] 不再重試。要換新的 ID 就刪掉中繼身分檔（relay.json）後重啟，再重新配對');
        return;
      }
      if (this.status.state === 'connected') this.setState('connecting');
      this.scheduleRetry();
    });
  }

  scheduleRetry() {
    if (this.stopped) return;
    const delay = Math.min(30000, 1000 * 2 ** this.retry) * (0.8 + Math.random() * 0.4);
    this.retry = Math.min(this.retry + 1, 5);
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.connect(), delay);
  }
}

module.exports = { RelayAgent };
