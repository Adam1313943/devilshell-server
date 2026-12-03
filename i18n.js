'use strict';

// 伺服器會顯示給使用者看的文字（推播、終端機訊息、專案清單），四種語言。
//   M('done', { tool })   → 訊息物件（還不知道是誰要看時先傳這個）
//   text(訊息, lang)      → 文字；傳進來的是一般字串就原樣回傳

const LANGS = ['zh-Hant', 'zh-Hans', 'en', 'ja'];

// 每一項依 LANGS 的順序
const T = {
  stopTitle: ['Claude 完成了', 'Claude 完成了', 'Claude is done', 'Claudeが完了しました'],
  stopBody: ['等你下一個指令', '等你下一个指令', 'Waiting for your next request', '次の指示を待っています'],
  askTitle: ['Claude 需要你回應', 'Claude 需要你回应', 'Claude needs your response', 'Claudeが返事を待っています'],
  askBody: ['有權限確認或問題等你處理', '有权限确认或问题等你处理', 'A permission request or question is waiting', '許可の確認または質問があります'],
  exitTitle: ['AI 已離開', 'AI 已退出', 'The AI has exited', 'AIが終了しました'],
  exitBody: ['終端機還開著，可以接回', '终端还开着，可以接回', 'The terminal is still open. You can reconnect.', 'ターミナルは開いたままです。再接続できます'],
  bellTitle: ['終端機提醒', '终端提醒', 'Terminal alert', 'ターミナルからの通知'],
  bellBody: ['有程式在提醒你', '有程序在提醒你', 'A program wants your attention', 'プログラムが呼んでいます'],
  idleTitle: ['跑完了', '运行完了', 'Finished running', '実行が終わりました'],
  idleBody: ['終端機已經安靜下來', '终端已经安静下来', 'The terminal has gone quiet', 'ターミナルの出力が止まりました'],
  endedTitle: ['終端機已結束', '终端已结束', 'Terminal ended', 'ターミナルが終了しました'],
  endedBody: ['程式已經結束', '程序已经结束', 'The program has ended', 'プログラムが終了しました'],
  expiringTitle: ['終端機即將關閉', '终端即将关闭', 'Terminal closing soon', 'まもなくターミナルが閉じます'],
  expiringBody: ['斷線太久，即將被關閉', '断线太久，即将被关闭', 'It has been disconnected for too long', '切断が長く続いたため閉じられます'],
  testTitle: ['測試通知', '测试通知', 'Test notification', 'テスト通知'],
  testBody: ['推播設定正常 🎉', '推送设置正常 🎉', 'Push notifications are working 🎉', 'プッシュ通知は正常です 🎉'],

  done: ['{tool} 完成了', '{tool} 完成了', '{tool} is done', '{tool}が完了しました'],
  needsYou: ['{tool} 需要你回應', '{tool} 需要你回应', '{tool} needs your response', '{tool}が返事を待っています'],
  wantsTool: ['想使用 {name}，等你同意', '想使用 {name}，等你同意', 'Wants to use {name}. Waiting for your approval.', '{name}を使う許可を待っています'],
  alerts: ['{tool} 在提醒你', '{tool} 在提醒你', '{tool} wants your attention', '{tool}が呼んでいます'],
  exited: ['{tool} 已離開', '{tool} 已退出', '{tool} has exited', '{tool}が終了しました'],
  crashed: ['{tool} 異常結束', '{tool} 异常结束', '{tool} stopped with an error', '{tool}が異常終了しました'],
  crashedBody: ['結束代碼 {code}，終端機還開著', '结束代码 {code}，终端还开着', 'Exit code {code}. The terminal is still open.', '終了コード {code}。ターミナルは開いたままです'],
  exitCode: ['結束代碼 {code}', '结束代码 {code}', 'Exit code {code}', '終了コード {code}'],
  expiringSoon: ['10 分鐘後會被關閉，打開 App 就能接回', '10 分钟后会被关闭，打开 App 就能接回', 'Closes in 10 minutes. Open the app to reconnect.', '10分後に閉じます。アプリを開くと再接続できます'],
  aiQuiet: ['AI 已停止輸出', 'AI 已停止输出', 'The AI has stopped printing output', 'AIの出力が止まりました'],
  maybeDone: ['{tool} 可能完成了', '{tool} 可能完成了', '{tool} may be done', '{tool}が完了した可能性があります'],
  maybeDoneBody: ['已經安靜一陣子，可能完成了，也可能在等你', '已经安静一阵子，可能完成了，也可能在等你', 'It has been quiet for a while. It may be done or waiting for you.', 'しばらく出力がありません。完了したか、返事を待っている可能性があります'],
  maybeFinished: ['可能跑完了', '可能运行完了', 'May have finished running', '実行が終わった可能性があります'],
  quiet3min: ['3 分鐘沒有新的輸出', '3 分钟没有新的输出', 'No new output for 3 minutes', '3分間、新しい出力がありません'],

  apnsKeyError: ['APNs 金鑰讀取失敗：{why}', 'APNs 密钥读取失败：{why}', 'Could not read the APNs key: {why}', 'APNsキーを読み込めません：{why}'],
  pushOff: ['推播轉送服務已停用（DEVILSHELL_PUSH_RELAY=off），也沒有設定 APNs 金鑰', '推送转发服务已停用（DEVILSHELL_PUSH_RELAY=off），也没有设置 APNs 密钥', 'The push relay is off (DEVILSHELL_PUSH_RELAY=off) and no APNs key is set', 'プッシュ中継がオフ（DEVILSHELL_PUSH_RELAY=off）で、APNsキーも未設定です'],
  relayDown: ['推播轉送服務連不上：{why}', '推送转发服务连接不上：{why}', 'Could not reach the push relay: {why}', 'プッシュ中継に接続できません：{why}'],

  home: ['家目錄 (~)', '主目录 (~)', 'Home (~)', 'ホーム (~)'],
  sessionEnded: ['session 已結束，exit code {code}', 'session 已结束，exit code {code}', 'session ended, exit code {code}', 'セッションが終了しました。exit code {code}'],
  installing: ['正在安裝 {tool}…', '正在安装 {tool}…', 'Installing {tool}…', '{tool}をインストール中…'],
  installFailed: ['{tool} 沒有安裝成功，原因請看上面的訊息。', '{tool} 没有安装成功，原因请看上面的信息。', '{tool} was not installed. See the messages above for the reason.', '{tool}をインストールできませんでした。上のメッセージを確認してください。'],
  nodeTooOld: ['{tool} 需要 Node.js {min} 以上，請先安裝或更新 Node.js。', '{tool} 需要 Node.js {min} 以上，请先安装或更新 Node.js。', '{tool} needs Node.js {min} or later. Please install or update Node.js first.', '{tool}にはNode.js {min}以上が必要です。先にNode.jsをインストールまたは更新してください。'],
};

/// 'zh-Hant-TW'、'zh-CN'、'ja-JP'… → 支援的語言；空的或不認得＝null
function match(tag) {
  const t = String(tag || '').trim().toLowerCase();
  if (/^zh\b/.test(t)) {
    if (/hant/.test(t)) return 'zh-Hant';
    return /hans|-(cn|sg|my)\b/.test(t) ? 'zh-Hans' : 'zh-Hant';
  }
  if (/^ja\b/.test(t)) return 'ja';
  if (/^en\b/.test(t)) return 'en';
  return null;
}

/// 請求的語言（Accept-Language）。沒有這個標頭＝照舊用繁中；有但都不支援＝英文
function langOf(req) {
  const h = String((req && req.headers && req.headers['accept-language']) || '').slice(0, 200);
  if (!h.trim() || h.trim() === '*') return 'zh-Hant';
  const tags = h.split(',').map((p, i) => {
    const [tag, ...rest] = p.split(';');
    const q = rest.map((x) => /^\s*q=([\d.]+)/.exec(x)).find(Boolean);
    return { tag, q: q ? Number(q[1]) || 0 : 1, i };
  }).filter((x) => x.q > 0).sort((a, b) => b.q - a.q || a.i - b.i);
  for (const x of tags) {
    const l = match(x.tag);
    if (l) return l;
  }
  return 'en';
}

const M = (key, params) => ({ key, params: params || {} });

function text(msg, lang) {
  if (!msg || typeof msg !== 'object') return msg;
  const row = T[msg.key];
  if (!row) return undefined;
  const i = LANGS.indexOf(lang);
  return row[i < 0 ? 0 : i].replace(/\{(\w+)\}/g, (m, k) => (k in msg.params ? String(msg.params[k]) : m));
}

module.exports = { LANGS, T, M, text, match, langOf };
