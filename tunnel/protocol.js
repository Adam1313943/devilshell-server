'use strict';

// 中繼和 Server 之間那條長連線（WebSocket）上的封包格式。
// 一條連線裡同時跑很多個「串流」，每個串流對應一條 App 連線。
//
//   [type 1 byte][streamId 4 bytes, big-endian][payload]
//
//   OPEN    中繼 → Server：有新的 App 連線。payload 是 JSON（{ ip }），只用來寫日誌
//   DATA    雙向：串流的資料（內層 TLS 的密文，中繼看不懂）
//   CLOSE   雙向：串流結束
//   PAUSE   雙向：對方先別送這個串流的資料（接收端塞住了）
//   RESUME  雙向：可以繼續送

const T = { OPEN: 1, DATA: 2, CLOSE: 3, PAUSE: 4, RESUME: 5 };

function frame(type, id, payload) {
  const head = Buffer.allocUnsafe(5);
  head[0] = type;
  head.writeUInt32BE(id >>> 0, 1);
  return payload && payload.length ? Buffer.concat([head, payload]) : head;
}

function parse(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 5) return null;
  return { type: buf[0], id: buf.readUInt32BE(1), payload: buf.subarray(5) };
}

// 送出去還沒寫進網路的資料超過這個量，就先暫停來源；降到 LOW 以下再繼續
const HIGH_WATER = 4 * 1024 * 1024;
const LOW_WATER = 1024 * 1024;
// 單一封包的上限（一般是 TLS record，16 KB 左右）
const MAX_FRAME = 1024 * 1024;
const HEARTBEAT_MS = 20000;

module.exports = { T, frame, parse, HIGH_WATER, LOW_WATER, MAX_FRAME, HEARTBEAT_MS };
