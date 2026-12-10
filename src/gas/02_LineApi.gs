/**
 * 02_LineApi.gs
 * LINE Messaging API 呼び出し（返信・プッシュ・プロフィール・リッチメニュー）とエラー処理。
 */

/** LINE API エラー */
function LineApiError(status, body, retryable, retryAfterMs) {
  this.name = 'LineApiError';
  this.status = status;
  this.body = body;
  this.retryable = !!retryable;
  this.retryAfterMs = retryAfterMs == null ? null : retryAfterMs;
  this.message = 'LINE API error ' + status + ': ' + summarizeLineError_(body);
}
LineApiError.prototype = Object.create(Error.prototype);
LineApiError.prototype.constructor = LineApiError;

/** Retry-After の delay-seconds または HTTP-date をミリ秒に変換する。 */
function parseRetryAfter_(value, nowMs) {
  if (value == null) return null;
  var text = String(value).trim();
  if (/^\d{1,8}$/.test(text)) return Number(text) * 1000;
  // Date.parse は負数や小数も日付と解釈するため、HTTP-date の形式だけを渡す。
  // asctime 形式の HTTP-date も UTC として扱う。
  var imfFixdate = /^[a-z]{3}, \d{2} [a-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/i;
  var rfc850 = /^[a-z]+, \d{2}-[a-z]{3}-\d{2} \d{2}:\d{2}:\d{2} GMT$/i;
  var asctime = /^[a-z]{3} [a-z]{3} [ \d]\d \d{2}:\d{2}:\d{2} \d{4}$/i;
  if (asctime.test(text)) text += ' GMT';
  else if (!imfFixdate.test(text) && !rfc850.test(text)) return null;
  var time = Date.parse(text);
  return isNaN(time) ? null : Math.max(0, time - nowMs);
}

function summarizeLineError_(body) {
  try {
    var j = JSON.parse(body);
    var s = j.message || '';
    if (j.details && j.details.length) s += ' / ' + j.details.map(function (d) { return d.property + ':' + d.message; }).join(', ');
    return s.substring(0, 300);
  } catch (e) {
    return String(body || '').substring(0, 200);
  }
}

function lineResponseHeader_(res, name) {
  var headers = (res.getAllHeaders && res.getAllHeaders()) || (res.getHeaders && res.getHeaders()) || {};
  var key = Object.keys(headers).find(function (k) { return k.toLowerCase() === name; });
  return key ? headers[key] : null;
}

function lineResponseId_(res, name) {
  var value = lineResponseHeader_(res, name);
  return typeof value === 'string' && /^[a-zA-Z0-9-]{1,80}$/.test(value) ? value : null;
}

/**
 * LINE API 呼び出し共通。
 * 429 / 5xx は retryable=true として LineApiError を投げる。
 */
function lineFetch_(method, path, payload, opts) {
  opts = opts || {};
  var token = opts.token === undefined ? requireProp_(PROP_KEYS.CHANNEL_ACCESS_TOKEN) : opts.token;
  var headers = { Authorization: 'Bearer ' + token };
  if (opts.retryKey) headers['X-Line-Retry-Key'] = opts.retryKey;
  var params = {
    method: method,
    headers: headers,
    muteHttpExceptions: true
  };
  if (opts.blob) {
    params.contentType = opts.blob.getContentType();
    params.payload = opts.blob.getBytes();
  } else if (payload !== undefined) {
    params.contentType = 'application/json; charset=UTF-8';
    params.payload = JSON.stringify(payload);
  }
  var base = opts.dataApi ? APP.LINE_DATA_API_BASE : APP.LINE_API_BASE;
  var res;
  if (opts.deadline !== undefined && Date.now() >= opts.deadline) return null;
  try {
    res = UrlFetchApp.fetch(base + path, params);
  } catch (e) {
    // 通信エラー（タイムアウト・DNS 等）。HTTP 応答を確認できないため成功とは扱わない（再試行可能）
    var ne = new LineApiError(0, sanitizeErrorText_(e && e.message), true);
    ne.network = true;
    throw ne;
  }
  var code = res.getResponseCode();
  var text = res.getContentText();
  // X-Line-Retry-Key 重複時（409）は既に受理済み＝成功扱い
  var acceptedId = opts.groupDelivery ? lineResponseId_(res, 'x-line-accepted-request-id') : null;
  var requestId = opts.groupDelivery ? lineResponseId_(res, 'x-line-request-id') : null;
  if (code === 409 && opts.retryKey && (!opts.groupDelivery || acceptedId)) {
    var duplicate = { status: 409, body: {}, duplicated: true };
    if (opts.groupDelivery) Object.assign(duplicate, { requestId: requestId, acceptedId: acceptedId });
    return duplicate;
  }
  if (code < 200 || code >= 300) {
    var retryable = code === 429 || code >= 500;
    var retryAfterMs = null;
    if (retryable) {
      retryAfterMs = parseRetryAfter_(lineResponseHeader_(res, 'retry-after'), Date.now());
    }
    var failure = new LineApiError(code, text, retryable, retryAfterMs);
    if (opts.groupDelivery) failure.requestId = requestId;
    throw failure;
  }
  var body = {};
  if (text) { try { body = JSON.parse(text); } catch (e) { body = {}; } }
  var success = { status: code, body: body };
  return opts.groupDelivery ? Object.assign(success, { requestId: requestId, acceptedId: acceptedId }) : success;
}

/** メッセージ配列を正規化（文字列はテキストメッセージに、最大5件） */
function normalizeMessages_(messages) {
  if (!Array.isArray(messages)) messages = [messages];
  return messages.slice(0, 5).map(function (m) {
    if (typeof m === 'string') m = { type: 'text', text: m };
    if (m.type === 'text' && String(m.text).length > 5000) m.text = String(m.text).substring(0, 4990) + '…';
    return m;
  });
}

/** 現在処理中のイベントで応答済みか（Webhook 再処理可否の判定に使用） */
var __replySent = false;
/** この実行で使用した応答トークン（同じトークンへの2回目の返信を送らない） */
var __usedReplyTokens = {};

/**
 * 応答メッセージ（replyToken は1回限り・短時間有効）。
 * 同じ実行の中で同じ replyToken に2回目の返信をしようとした場合は送らずに記録する（LINE 側でもエラーになるため）。
 * 別の実行への再送（同じ Webhook イベント）は 01_Webhook.gs の claimEvent_ で除外している。
 */
function replyMessage_(replyToken, messages) {
  if (!replyToken) return null;
  if (__usedReplyTokens[replyToken]) {
    logWarn_('line.reply_token_reused', {});
    traceStage_('LINE 返信 API（同じ応答トークン）', OPLOG.RESULT.IGNORED, CAUSE.REPLY_TOKEN_REUSED);
    return null;
  }
  __usedReplyTokens[replyToken] = true;
  var res;
  try {
    res = lineFetch_('post', '/v2/bot/message/reply', {
      replyToken: replyToken,
      messages: normalizeMessages_(messages)
    });
  } catch (e) {
    // 失敗の記録（LINE操作ログ）。エラーログへの記録は呼び出し元（processLineEvents_ 等）が原因コード付きで行う
    traceReply_(false, lineApiCause_(e) || CAUSE.LINE_API_HTTP);
    throw e;
  }
  // lineFetch_ は 2xx の場合だけ戻る＝LINE が応答を受理した。利用者の端末に表示されたこと（既読・到達）までは確認できない
  __replySent = true;
  traceReply_(true, '');
  return res;
}

/**
 * プッシュメッセージ。retryKey（UUID）を指定すると LINE 側でも重複送信が防止される。
 * deadline（Unix ミリ秒）を指定し、HTTP 呼び出し直前に到達済みなら null を返す。
 */
function pushMessage_(to, messages, retryKey, groupDelivery, token, deadline) {
  if (!to) throw new Error('送信先が未指定です');
  return lineFetch_('post', '/v2/bot/message/push', {
    to: to,
    messages: normalizeMessages_(messages)
  }, { retryKey: retryKey, groupDelivery: groupDelivery, token: token, deadline: deadline });
}

/** プロフィール取得（失敗時 null） */
function getProfile_(userId) {
  try {
    return lineFetch_('get', '/v2/bot/profile/' + encodeURIComponent(userId)).body;
  } catch (e) {
    logWarn_('line.profile_failed', { userId: userId, status: e.status });
    return null;
  }
}

/** 月間配信上限と消費数（管理用） */
function getMessageQuota_() {
  var quota = lineFetch_('get', '/v2/bot/message/quota').body;
  var used = lineFetch_('get', '/v2/bot/message/quota/consumption').body;
  return { type: quota.type, limit: quota.value, used: used.totalUsage };
}

/** 文字列から決定的な UUID(v4 形式) を生成（X-Line-Retry-Key 用） */
function deterministicUuid_(seed) {
  var bytes = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, seed, Utilities.Charset.UTF_8);
  var hex = bytes.slice(0, 16).map(function (b) { return ('0' + ((b + 256) % 256).toString(16)).slice(-2); }).join('');
  // version 4 / variant 10xx を設定
  hex = hex.substring(0, 12) + '4' + hex.substring(13, 16) +
    ((parseInt(hex.charAt(16), 16) & 0x3) | 0x8).toString(16) + hex.substring(17);
  return hex.substring(0, 8) + '-' + hex.substring(8, 12) + '-' + hex.substring(12, 16) + '-' +
    hex.substring(16, 20) + '-' + hex.substring(20, 32);
}

/* ---------- メッセージ部品 ---------- */

/**
 * URI ボタン付きのテキスト（URL 未設定ならボタンを付けず「準備中」の案内のみ）。
 * ボタンテンプレートの本文上限(160字)を超える場合はテキスト＋ボタンの2通に分ける。
 * URL 未設定のときは、ページがあるかのような案内（text）は出さず、pendingText（なければ既定の準備中案内）だけを返す。
 * @param {string=} pendingText URL 未設定時の文面
 * @return {Object[]} メッセージ配列
 */
function buildLinkMessage_(text, label, url, pendingText) {
  if (!url) {
    return [{ type: 'text', text: pendingText || ('🚁 「' + label + '」のページは、現在準備中でございます。\n' +
      '恐れ入りますが、公開まで今しばらくお待ちくださいませ。') }];
  }
  var short = text.length <= 160;
  var button = {
    type: 'template',
    altText: (label + ' ' + url).substring(0, 400),
    template: {
      type: 'buttons',
      text: short ? text : label + 'はこちらから',
      actions: [{ type: 'uri', label: label.substring(0, 20), uri: url }]
    }
  };
  return short ? [button] : [{ type: 'text', text: text }, button];
}

/** クイックリプライ付与 */
function withQuickReply_(message, items) {
  var m = typeof message === 'string' ? { type: 'text', text: message } : message;
  m.quickReply = {
    items: items.slice(0, 13).map(function (it) {
      return { type: 'action', action: it };
    })
  };
  return m;
}

/** postback アクション */
function postbackAction_(label, data, displayText) {
  var a = { type: 'postback', label: label.substring(0, 20), data: data };
  if (displayText) a.displayText = displayText;
  return a;
}

/** メッセージアクション */
function messageAction_(label, text) {
  return { type: 'message', label: label.substring(0, 20), text: text };
}
