/**
 * 13_Chat.gs
 * 問い合わせチャット連携（Phase 1）：LINE メッセージの保存と、SKY STANDARD 管理画面向けのチャット API。
 *
 * 構成：お客様 LINE → GAS（Webhook）→「メッセージログ」シート → 管理画面（Cloud Run）→ chat_api（署名付き）→ GAS → LINE Push → お客様
 *
 * 方針：
 *  - メッセージ本文を保存するのは「メッセージログ」シートだけ。実行ログ・エラーログ・LINE操作ログには本文を残さない。
 *  - 「メッセージログ」シートは自動では作らない。管理操作 chatSetup（adminRun('chatSetup')）で作成するまで保存は行わない
 *    （＝このコードを反映しただけでは本番スプレッドシートは変わらない）。
 *  - 保存は自動返信の「後」に行う（応答トークンの期限内に返信することを優先）。保存に失敗しても自動返信は止めない。
 *  - 同じ LINE メッセージID は1行だけ（キャッシュ＋シートのメッセージID列で確認）。Webhook の再送でも行は増えない。
 *  - 管理画面からの返信は chat_api（CHAT_API_SECRET の HMAC 署名）だけが受け付ける。GAS の URL を知っているだけでは返信できない。
 *  - 返信は Push（X-Line-Retry-Key 付き）。送信前に「送信待ち」を記録し、結果で 送信済み／失敗／不明 に更新する。
 *    タイムアウト・5xx は「不明（unknown）」で、成功とは扱わない。LINE の受理（2xx）は相手の端末への到達・既読を意味しない。
 */

var CHAT = {
  SHEET: 'メッセージログ',
  HEADERS: ['メッセージID', 'LINEユーザーID', '方向', 'メッセージ種別', 'メッセージ本文', '日時', '送信状態', '対応管理者ID',
    '問い合わせID', '追跡ID', 'エラーコード', '最終更新日時'],
  DIR: { IN: '受信', OUT: '送信' },
  /** 送信状態（シートと API で同じ値） */
  STATUS: {
    RECEIVED: 'received',                 // 受信（署名検証済み、または応答トークンが LINE に受理された＝本物の受信）
    RECEIVED_UNVERIFIED: 'received_unverified', // 受信（direct 方式で、返信していないため真正性を確認できない。有人対応中など）
    PENDING: 'pending',                   // 送信要求を記録し、LINE へ送信中
    SENT: 'sent',                         // LINE が受理（2xx）。到達・既読ではない
    FAILED: 'failed',                     // LINE が拒否、または送信前の検証で中止
    UNKNOWN: 'unknown'                    // タイムアウト・通信エラー・5xx。送信されたか不明（同じ冪等性キーで再送すると LINE 側で重複排除）
  },
  OUT_ID_PREFIX: 'out_',
  REPLY_MAX_CHARS: 5000,
  SUMMARY_CHARS: 40,
  LIST_DEFAULT: 50,
  LIST_MAX: 100,
  HISTORY_DEFAULT: 50,
  HISTORY_MAX: 100,
  /** 「送信待ち」のまま止まった行（実行の中断等）を「不明」とみなすまでの時間 */
  PENDING_STALE_MS: 2 * 60 * 1000,
  /** X-Line-Retry-Key の有効期間（24時間）より短くする。これを過ぎた「不明」は再送しない（二重送信の防止） */
  RESEND_WINDOW_MS: 23 * 60 * 60 * 1000,
  DEDUP_TTL_SEC: 21600
};

var CHAT_API = {
  VERSION: 1,
  MAX_BODY_CHARS: 16384,
  REQUEST_ID_PATTERN: /^[A-Za-z0-9_-]{8,64}$/,
  IDEMPOTENCY_KEY_PATTERN: /^[A-Za-z0-9_-]{16,64}$/,
  ACTOR_PATTERN: /^[A-Za-z0-9_.:-]{1,64}$/,
  CURSOR_PATTERN: /^c_[0-9]{13}_[A-Za-z0-9_]{1,64}$/,
  CONV_CURSOR_PATTERN: /^v_[0-9]{13}_U[0-9a-f]{32}$/
};

/** 再送してよい失敗の原因コード（LINE が受理していない、または受理したか不明） */
var CHAT_RETRYABLE_CAUSES = ['LINE_API_429', 'LINE_API_5XX', 'LINE_API_NETWORK', 'CHAT_PENDING_STALE'];

/* ---------- シート ---------- */

/** 「メッセージログ」シート（なければ null。自動作成しない） */
function getChatSheet_() {
  return getSpreadsheet_().getSheetByName(CHAT.SHEET);
}

/**
 * 「メッセージログ」シートを作成する（管理操作 chatSetup）。既存シートがあれば変更しない（不足列の末尾追加のみ）。
 * @return {{created:boolean, addedColumns:string[]}}
 */
function setupChatSheet_() {
  return withLock_(function () {
    var ss = getSpreadsheet_();
    var sh = ss.getSheetByName(CHAT.SHEET);
    if (!sh) {
      sh = ss.insertSheet(CHAT.SHEET);
      sh.getRange(1, 1, 1, CHAT.HEADERS.length).setValues([CHAT.HEADERS]);
      sh.setFrozenRows(1);
      try { sh.getRange(1, 1, 1, CHAT.HEADERS.length).setFontWeight('bold'); } catch (e) { /* 書式は任意 */ }
      return { created: true, addedColumns: [] };
    }
    if (sh.getLastRow() === 0) {
      sh.getRange(1, 1, 1, CHAT.HEADERS.length).setValues([CHAT.HEADERS]);
      return { created: false, addedColumns: CHAT.HEADERS.slice() };
    }
    return { created: false, addedColumns: ensureColumns_(CHAT.SHEET, CHAT.HEADERS) };
  }, 20000);
}

/** シートの列位置（ヘッダー名 → 0始まりの列番号）。必要な列が欠けていればエラー */
function chatColumns_(sh) {
  var headers = getHeaders_(sh);
  var idx = {};
  CHAT.HEADERS.forEach(function (h) {
    var i = headers.indexOf(h);
    if (i === -1) throw new Error('メッセージログの列が不足しています: ' + h + '（管理操作「chatSetup」で補完してください）');
    idx[h] = i;
  });
  idx.__width = headers.length;
  return idx;
}

/** シートへ書く値（文字列は先頭に ' を付けて、日時・数値・数式への自動変換を防ぐ。読み出し時は ' は付かない） */
function chatCell_(v) {
  if (v == null || v === '') return '';
  return "'" + String(v);
}

/** 1行を追記（ロック内で呼ぶ） */
function appendChatRow_(sh, idx, rec) {
  var row = [];
  for (var i = 0; i < idx.__width; i++) row.push('');
  CHAT.HEADERS.forEach(function (h) { row[idx[h]] = chatCell_(rec[h]); });
  sh.getRange(sh.getLastRow() + 1, 1, 1, idx.__width).setValues([row]);
}

/** 指定行の指定列を更新（ロック内で呼ぶ） */
function updateChatRow_(sh, idx, rowNumber, patch) {
  Object.keys(patch).forEach(function (h) {
    if (idx[h] === undefined) return;
    sh.getRange(rowNumber, idx[h] + 1).setValue(chatCell_(patch[h]));
  });
}

/** 全行を読む（[{__row, メッセージID, ...}]） */
function readChatRows_(sh) {
  var idx = chatColumns_(sh);
  var last = sh.getLastRow();
  if (last < 2) return [];
  var values = sh.getRange(2, 1, last - 1, idx.__width).getValues();
  var out = [];
  values.forEach(function (v, i) {
    var id = String(v[idx['メッセージID']] || '');
    if (!id) return;
    var r = { __row: i + 2 };
    CHAT.HEADERS.forEach(function (h) { r[h] = v[idx[h]] instanceof Date ? v[idx[h]] : String(v[idx[h]] == null ? '' : v[idx[h]]); });
    out.push(r);
  });
  return out;
}

/** メッセージID列だけを読んで行番号を探す（ロック内で呼ぶ。見つからなければ 0） */
function findChatRowNumber_(sh, idx, messageId) {
  var last = sh.getLastRow();
  if (last < 2) return 0;
  var col = sh.getRange(2, idx['メッセージID'] + 1, last - 1, 1).getValues();
  for (var i = col.length - 1; i >= 0; i--) if (String(col[i][0]) === messageId) return i + 2;
  return 0;
}

/** 1行を読む */
function readChatRowAt_(sh, idx, rowNumber) {
  var v = sh.getRange(rowNumber, 1, 1, idx.__width).getValues()[0];
  var r = { __row: rowNumber };
  CHAT.HEADERS.forEach(function (h) { r[h] = v[idx[h]] instanceof Date ? v[idx[h]] : String(v[idx[h]] == null ? '' : v[idx[h]]); });
  return r;
}

/** 日時（Asia/Tokyo、ミリ秒まで） */
function chatTimeString_(ms) {
  var d = new Date(ms);
  var msPart = ('00' + (ms % 1000)).slice(-3);
  return Utilities.formatDate(d, APP.TIMEZONE, 'yyyy-MM-dd HH:mm:ss') + '.' + msPart;
}

/** シートの日時（文字列 'yyyy-MM-dd HH:mm:ss(.SSS)' JST または Date）→ Unix ミリ秒（不正なら 0） */
function chatTimeMs_(v) {
  if (v instanceof Date) return v.getTime();
  var m = String(v || '').match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?$/);
  if (!m) return 0;
  return Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6], m[7] ? +(m[7] + '00').substring(0, 3) : 0) - 9 * 3600 * 1000;
}

/* ---------- 受信メッセージの保存 ---------- */

/**
 * Webhook のメッセージイベントを「メッセージログ」に保存する（processLineEvents_ から、自動返信の後に呼ぶ）。
 * 例外を投げない。保存できなかった場合はエラーログ（本文なし）と LINE操作ログに記録し、自動返信には影響させない。
 * 対象：1対1トークの message イベント（LINE ユーザーID とメッセージID があるもの）。グループ・トークルームは保存しない。
 * @return {'saved'|'duplicate'|'disabled'|'skipped'|'failed'}
 */
function saveInboundChatMessage_(ev, trusted) {
  if (!ev || ev.type !== 'message' || !ev.message || !ev.source || ev.source.type !== 'user') return 'skipped';
  var userId = String(ev.source.userId || '');
  var lineMessageId = String(ev.message.id || '');
  if (!/^U[0-9a-f]{32}$/.test(userId) || !/^[0-9A-Za-z]{1,64}$/.test(lineMessageId)) return 'skipped';
  var cache = CacheService.getScriptCache();
  var key = 'chatin:' + lineMessageId;
  try {
    if (cache.get(key)) return 'duplicate';
    var sh = getChatSheet_();
    if (!sh) return 'disabled'; // 導入前（chatSetup 未実行）。保存しない
    var type = String(ev.message.type || '');
    var text = type === 'text' ? String(ev.message.text || '') : '';
    var st = null;
    try { st = getOperatorState_(userId); } catch (e) { st = null; }
    var at = Number(ev.timestamp) > 0 ? Number(ev.timestamp) : Date.now();
    var result = withLock_(function () {
      var idx = chatColumns_(sh);
      if (findChatRowNumber_(sh, idx, lineMessageId)) return 'duplicate';
      appendChatRow_(sh, idx, {
        'メッセージID': lineMessageId, 'LINEユーザーID': userId, '方向': CHAT.DIR.IN, 'メッセージ種別': type,
        'メッセージ本文': text, '日時': chatTimeString_(at),
        '送信状態': trusted ? CHAT.STATUS.RECEIVED : CHAT.STATUS.RECEIVED_UNVERIFIED,
        '対応管理者ID': '', '問い合わせID': st && st.id ? String(st.id) : '', '追跡ID': String(ev.webhookEventId || ''),
        'エラーコード': '', '最終更新日時': chatTimeString_(Date.now())
      });
      return 'saved';
    }, 10000);
    cache.put(key, '1', CHAT.DEDUP_TTL_SEC);
    if (result === 'saved') logInfo_('chat.inbound_saved', { type: type, user: hashForLog_(userId), trusted: !!trusted });
    return result;
  } catch (e) {
    logError_('chat.inbound_save_failed', e, { type: ev.message.type, user: hashForLog_(userId) },
      { cause: CAUSE.CHAT_LOG_FAILED, result: '保存失敗（自動返信には影響なし）' });
    try { traceStage_('メッセージログへの保存', OPLOG.RESULT.ERROR, CAUSE.CHAT_LOG_FAILED); } catch (e2) { /* noop */ }
    return 'failed';
  }
}

/* ---------- 管理画面向け API（kind: 'chat_api'） ---------- */

/**
 * チャット API の入口（doPost の kind:'chat_api'）。常に JSON オブジェクトを返す（例外を投げない）。
 * 封筒：{ kind:'chat_api', ts, body:"<JSON文字列>", sig: base64(HMAC_SHA256(CHAT_API_SECRET, ts + "." + body)) }
 */
function handleChatApiRequest_(req) {
  var started = Date.now();
  var res;
  try {
    res = chatApiRequest_(req, started);
  } catch (e) {
    logError_('chat_api.failed', e, {}, { cause: CAUSE.INTERNAL_ERROR, result: '失敗' });
    res = chatApiError_('internal_error', true, '');
  }
  res.kind = 'chat_api';
  res.v = CHAT_API.VERSION;
  res.build = APP.BUILD;
  res.serverTime = new Date().toISOString();
  return res;
}

function chatApiError_(code, retryable, requestId, extra) {
  var r = { ok: false, error: code, retryable: !!retryable, requestId: requestId || null };
  if (extra) Object.keys(extra).forEach(function (k) { r[k] = extra[k]; });
  return r;
}

function chatApiRequest_(req, started) {
  var secret = getProp_(PROP_KEYS.CHAT_API_SECRET);
  if (!secret) {
    logIncident_(LOG_LEVEL.CONFIG_WARNING, 'chat_api.not_configured', 'チャット API の要求を受けましたが、スクリプトプロパティ CHAT_API_SECRET が未設定のため処理していません。',
      { cause: CAUSE.CONFIG_MISSING, settingKeys: ['CHAT_API_SECRET'], result: '拒否' });
    return chatApiError_('not_configured', false, '');
  }
  var body = req.body;
  if (typeof body !== 'string' || !body || body.length > CHAT_API.MAX_BODY_CHARS) return chatApiError_('bad_request', false, '');
  if (!isFreshTimestamp_(req.ts)) {
    logWarn_('chat_api.stale', {});
    return chatApiError_('stale', false, '');
  }
  if (!safeEqual_(hmacBase64_(String(req.ts) + '.' + body, secret), String(req.sig || ''))) {
    logIncident_(LOG_LEVEL.WARNING, 'chat_api.unauthorized', 'チャット API の署名が一致しない要求を拒否しました（共有シークレットの不一致、または不正な要求）。',
      { cause: CAUSE.API_UNAUTHORIZED, settingKeys: ['CHAT_API_SECRET'], result: '拒否' });
    return chatApiError_('unauthorized', false, '');
  }
  var p;
  try { p = JSON.parse(body); } catch (e) { return chatApiError_('bad_request', false, ''); }
  if (!p || typeof p !== 'object' || p.kind !== 'chat_api' || Number(p.v) !== CHAT_API.VERSION) return chatApiError_('bad_request', false, '');
  var requestId = String(p.requestId || '');
  if (!CHAT_API.REQUEST_ID_PATTERN.test(requestId)) return chatApiError_('bad_request', false, '');
  // 呼び出した管理者（管理画面バックエンドで認証・権限確認済みの AdminUser.id 等）。すべての操作で必須
  var actor = String(p.actor || '');
  if (!CHAT_API.ACTOR_PATTERN.test(actor)) return chatApiError_('bad_request', false, requestId);

  var sh = getChatSheet_();
  if (!sh) return chatApiError_('chat_log_unavailable', false, requestId);

  if (p.op === 'list_conversations') return chatListConversations_(sh, p, requestId);
  if (p.op === 'get_messages') return chatGetMessages_(sh, p, requestId);
  if (p.op === 'send_reply') return chatSendReply_(sh, p, requestId, actor, started);
  return chatApiError_('bad_request', false, requestId);
}

/** シートの行 → API のメッセージ */
function chatMessageOut_(r) {
  var inbound = r['方向'] === CHAT.DIR.IN;
  var at = chatTimeMs_(r['日時']);
  var upd = chatTimeMs_(r['最終更新日時']);
  return {
    messageId: r['メッセージID'],
    direction: inbound ? 'in' : 'out',
    type: r['メッセージ種別'] || 'text',
    text: r['メッセージ本文'],
    at: at ? new Date(at).toISOString() : null,
    status: r['送信状態'],
    verified: inbound ? r['送信状態'] === CHAT.STATUS.RECEIVED : null,
    actor: inbound ? null : (r['対応管理者ID'] || null),
    inquiryId: r['問い合わせID'] || null,
    errorCode: r['エラーコード'] || null,
    updatedAt: upd ? new Date(upd).toISOString() : null
  };
}

/** 一覧用の概要（本文の先頭。テキスト以外は種別名） */
function chatSummary_(r) {
  var labels = { image: '［画像］', video: '［動画］', audio: '［音声］', file: '［ファイル］', location: '［位置情報］', sticker: '［スタンプ］' };
  var type = r['メッセージ種別'] || 'text';
  if (type !== 'text') return labels[type] || '［' + type + '］';
  var t = String(r['メッセージ本文'] || '').replace(/\s+/g, ' ');
  return t.length > CHAT.SUMMARY_CHARS ? t.substring(0, CHAT.SUMMARY_CHARS) + '…' : t;
}

/** 並び順のキー（日時ミリ秒＋行番号。同時刻でも安定） */
function chatSortKey_(r) {
  return [chatTimeMs_(r['日時']), r.__row];
}

function chatLimit_(v, def, max) {
  if (v == null || v === '') return def;
  var n = Number(v);
  if (!isFinite(n) || n < 1 || n > max || Math.floor(n) !== n) return -1;
  return n;
}

/**
 * 会話一覧（最終メッセージの新しい順）。
 * p: { limit?:1-100（既定50）, cursor?: 前ページの nextCursor }
 */
function chatListConversations_(sh, p, requestId) {
  var limit = chatLimit_(p.limit, CHAT.LIST_DEFAULT, CHAT.LIST_MAX);
  if (limit < 0) return chatApiError_('bad_request', false, requestId);
  if (p.cursor != null && !CHAT_API.CONV_CURSOR_PATTERN.test(String(p.cursor))) return chatApiError_('bad_request', false, requestId);
  var byUser = {};
  readChatRows_(sh).forEach(function (r) {
    var u = r['LINEユーザーID'];
    if (!/^U[0-9a-f]{32}$/.test(u)) return;
    var c = byUser[u] || (byUser[u] = { last: null, lastKey: null, lastOut: 0, unanswered: 0, rows: [] });
    c.rows.push(r);
    var k = chatSortKey_(r);
    if (!c.lastKey || k[0] > c.lastKey[0] || (k[0] === c.lastKey[0] && k[1] > c.lastKey[1])) { c.last = r; c.lastKey = k; }
    if (r['方向'] === CHAT.DIR.OUT && r['送信状態'] === CHAT.STATUS.SENT && k[0] > c.lastOut) c.lastOut = k[0];
  });
  var users = Object.keys(byUser);
  users.forEach(function (u) {
    var c = byUser[u];
    c.unanswered = c.rows.filter(function (r) { return r['方向'] === CHAT.DIR.IN && chatTimeMs_(r['日時']) > c.lastOut; }).length;
  });
  users.sort(function (a, b) {
    var x = byUser[a].lastKey[0], y = byUser[b].lastKey[0];
    return x !== y ? y - x : (a < b ? 1 : -1);
  });
  if (p.cursor) {
    var m = String(p.cursor).match(/^v_([0-9]{13})_(U[0-9a-f]{32})$/);
    var cAt = Number(m[1]), cUser = m[2];
    users = users.filter(function (u) {
      var t = byUser[u].lastKey[0];
      return t < cAt || (t === cAt && u < cUser);
    });
  }
  var page = users.slice(0, limit);
  // 対応状態（有人対応／自動返信）と表示名。シートは1回ずつ読む
  var inquiries = null, degraded = false;
  try { inquiries = inquiryRowsByUser_(); } catch (e) { degraded = true; logWarn_('chat_api.inquiry_read_failed', {}); }
  var names = {};
  try {
    readRows_(SHEETS.CUSTOMERS).forEach(function (r) {
      names[String(r['LINEユーザーID'])] = { name: String(r['表示名'] || ''), blocked: r['友だち状態'] === 'ブロック' };
    });
  } catch (e) { /* 表示名なしで返す */ }
  var items = page.map(function (u) {
    var c = byUser[u];
    var item = {
      lineUserId: u,
      displayName: names[u] ? names[u].name || null : null,
      blocked: names[u] ? names[u].blocked : false,
      lastMessageAt: c.lastKey[0] ? new Date(c.lastKey[0]).toISOString() : null,
      lastDirection: c.last['方向'] === CHAT.DIR.IN ? 'in' : 'out',
      lastSummary: chatSummary_(c.last),
      lastStatus: c.last['送信状態'],
      unansweredCount: c.unanswered,
      messageCount: c.rows.length
    };
    if (inquiries) {
      var d = decideAutoReply_(inquiries[u] || []);
      item.mode = d.enabled ? 'auto' : 'operator';
      item.inquiryId = d.row ? String(d.row['受付ID'] || '') || null : null;
      item.inquiryStatus = d.row ? String(d.row['対応状況'] || '') || null : null;
    } else {
      var st = getOperatorState_(u);
      item.mode = st ? 'operator' : 'auto';
      item.inquiryId = st && st.id ? String(st.id) : null;
      item.inquiryStatus = null;
    }
    return item;
  });
  var last = page.length === limit && users.length > limit ? page[page.length - 1] : null;
  logInfo_('chat_api.list', { count: items.length, degraded: degraded });
  return { ok: true, op: 'list_conversations', result: 'ok', requestId: requestId, degraded: degraded, conversations: items,
    nextCursor: last ? 'v_' + ('000000000000' + byUser[last].lastKey[0]).slice(-13) + '_' + last : null };
}

/**
 * 会話履歴（1ページは古い順に並べて返す。nextCursor で「さらに古い」ページを取得）。
 * p: { lineUserId, limit?:1-100（既定50）, before?: 前ページの nextCursor }
 */
function chatGetMessages_(sh, p, requestId) {
  var userId = String(p.lineUserId || '');
  if (!isLineUserId_(userId)) return chatApiError_('bad_request', false, requestId);
  var limit = chatLimit_(p.limit, CHAT.HISTORY_DEFAULT, CHAT.HISTORY_MAX);
  if (limit < 0) return chatApiError_('bad_request', false, requestId);
  if (p.before != null && !CHAT_API.CURSOR_PATTERN.test(String(p.before))) return chatApiError_('bad_request', false, requestId);
  var rows = readChatRows_(sh).filter(function (r) { return r['LINEユーザーID'] === userId; });
  rows.forEach(function (r) { r.__key = chatSortKey_(r); });
  rows.sort(function (a, b) { return a.__key[0] - b.__key[0] || a.__key[1] - b.__key[1]; });
  if (p.before) {
    var m = String(p.before).match(/^c_([0-9]{13})_(.+)$/);
    var bAt = Number(m[1]), bId = m[2];
    var pos = -1;
    for (var i = 0; i < rows.length; i++) if (rows[i]['メッセージID'] === bId) { pos = i; break; }
    rows = pos >= 0 ? rows.slice(0, pos) : rows.filter(function (r) { return r.__key[0] < bAt; });
  }
  var page = rows.slice(Math.max(0, rows.length - limit));
  var hasMore = rows.length > page.length;
  var first = page[0];
  return { ok: true, op: 'get_messages', result: 'ok', requestId: requestId, lineUserId: userId,
    messages: page.map(chatMessageOut_), hasMore: hasMore,
    nextCursor: hasMore && first ? 'c_' + ('000000000000' + first.__key[0]).slice(-13) + '_' + first['メッセージID'] : null };
}

/** 冪等性キー → 送信メッセージID（同じキーは同じ行） */
function chatOutboundId_(idempotencyKey) {
  var d = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, 'chatout|' + idempotencyKey, Utilities.Charset.UTF_8);
  return CHAT.OUT_ID_PREFIX + d.slice(0, 12).map(function (b) { return ('0' + ((b + 256) % 256).toString(16)).slice(-2); }).join('');
}

/** 返信本文の検証（null=OK、それ以外はエラーコード） */
function validateReplyText_(text) {
  if (typeof text !== 'string') return 'bad_request';
  if (!text.trim()) return 'empty_text';
  if (text.length > CHAT.REPLY_MAX_CHARS) return 'text_too_long';
  if (/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(text)) return 'bad_request';
  return null;
}

/** LINE API の例外 → [送信状態, 原因コード, 再送可] */
function classifyPushError_(e) {
  if (e instanceof ConfigError) return [CHAT.STATUS.FAILED, CAUSE.CONFIG_MISSING, false];
  if (e instanceof LineApiError) {
    if (e.network) return [CHAT.STATUS.UNKNOWN, CAUSE.LINE_API_NETWORK, true];
    if (e.status >= 500) return [CHAT.STATUS.UNKNOWN, CAUSE.LINE_API_5XX, true];
    if (e.status === 429) return [CHAT.STATUS.FAILED, CAUSE.LINE_API_429, true];
    return [CHAT.STATUS.FAILED, lineApiCause_(e) || CAUSE.LINE_API_HTTP, false];
  }
  return [CHAT.STATUS.UNKNOWN, CAUSE.INTERNAL_ERROR, true];
}

/** 送信の結果（シートの行）→ API 応答 */
function chatSendResult_(requestId, r, extra) {
  var status = r['送信状態'];
  var code = r['エラーコード'] || null;
  var retryable = status === CHAT.STATUS.UNKNOWN || (status === CHAT.STATUS.FAILED && CHAT_RETRYABLE_CAUSES.indexOf(code) !== -1);
  var res = { ok: status === CHAT.STATUS.SENT, op: 'send_reply', requestId: requestId, result: status, message: chatMessageOut_(r),
    retryable: status === CHAT.STATUS.SENT ? false : retryable };
  if (status === CHAT.STATUS.FAILED) res.error = 'line_api_failed';
  if (status === CHAT.STATUS.UNKNOWN) res.error = 'delivery_unknown';
  if (extra) Object.keys(extra).forEach(function (k) { res[k] = extra[k]; });
  return res;
}

/**
 * 管理者返信（Push）。
 * p: { lineUserId, text, idempotencyKey }（問い合わせID は GAS の有人対応状態から記録する）
 * 1. 検証（ID・本文・冪等性キー）
 * 2. ロック内：同じ冪等性キーの行を確認 → 送信済み／恒久失敗なら前回の結果を返す（再送しない）。送信中なら in_progress。
 *    新規または再送可能（不明・一時的な失敗）なら、送信条件（有人対応中・ブロックされていない・受信履歴あり）を確認して「送信待ち」を記録
 * 3. ロック外で Push（X-Line-Retry-Key＝冪等性キーから決定的に生成。LINE 側でも重複排除）
 * 4. ロック内で結果を記録（sent／failed／unknown）
 */
function chatSendReply_(sh, p, requestId, actor, started) {
  var userId = String(p.lineUserId || '');
  var key = String(p.idempotencyKey || '');
  if (!isLineUserId_(userId) || !CHAT_API.IDEMPOTENCY_KEY_PATTERN.test(key)) return chatApiError_('bad_request', false, requestId);
  var textErr = validateReplyText_(p.text);
  if (textErr) return chatApiError_(textErr, false, requestId);
  var text = String(p.text);
  var messageId = chatOutboundId_(key);
  var claim;
  try {
    claim = withLock_(function () {
      var idx = chatColumns_(sh);
      var rowNo = findChatRowNumber_(sh, idx, messageId);
      var existing = rowNo ? readChatRowAt_(sh, idx, rowNo) : null;
      if (existing) {
        if (existing['LINEユーザーID'] !== userId || existing['メッセージ本文'] !== text) return { error: 'idempotency_key_reused' };
        var status = existing['送信状態'];
        var age = Date.now() - chatTimeMs_(existing['最終更新日時']);
        if (status === CHAT.STATUS.SENT) return { replay: existing };
        if (status === CHAT.STATUS.PENDING && age < CHAT.PENDING_STALE_MS) return { error: 'in_progress', retryable: true, row: existing };
        if (status === CHAT.STATUS.FAILED && CHAT_RETRYABLE_CAUSES.indexOf(existing['エラーコード']) === -1) return { replay: existing };
        if (Date.now() - chatTimeMs_(existing['日時']) > CHAT.RESEND_WINDOW_MS) {
          // LINE の重複排除（24時間）が切れるため、二重送信を避けて再送しない
          if (status !== CHAT.STATUS.FAILED || existing['エラーコード'] !== 'CHAT_RESEND_EXPIRED') {
            updateChatRow_(sh, idx, rowNo, { '送信状態': status === CHAT.STATUS.FAILED ? CHAT.STATUS.FAILED : CHAT.STATUS.UNKNOWN,
              'エラーコード': 'CHAT_RESEND_EXPIRED', '最終更新日時': chatTimeString_(Date.now()) });
          }
          return { error: 'resend_expired', row: readChatRowAt_(sh, idx, rowNo) };
        }
      }
      var guard = chatReplyGuard_(sh, idx, userId);
      if (guard.error) return guard;
      var now = Date.now();
      if (existing) {
        updateChatRow_(sh, idx, rowNo, { '送信状態': CHAT.STATUS.PENDING, 'エラーコード': '', '対応管理者ID': actor,
          '追跡ID': requestId, '最終更新日時': chatTimeString_(now) });
        return { send: true, resend: true, rowNo: rowNo };
      }
      appendChatRow_(sh, idx, {
        'メッセージID': messageId, 'LINEユーザーID': userId, '方向': CHAT.DIR.OUT, 'メッセージ種別': 'text', 'メッセージ本文': text,
        '日時': chatTimeString_(now), '送信状態': CHAT.STATUS.PENDING, '対応管理者ID': actor,
        '問い合わせID': guard.state.inquiryId || '',
        '追跡ID': requestId, 'エラーコード': '', '最終更新日時': chatTimeString_(now)
      });
      return { send: true, resend: false, rowNo: sh.getLastRow() };
    }, 10000);
  } catch (e) {
    if (/ロックを取得できませんでした/.test(String(e && e.message))) return chatApiError_('busy', true, requestId);
    throw e;
  }
  if (claim.error) {
    var extra = {};
    if (claim.state) extra.state = claim.state;
    if (claim.row) extra.message = chatMessageOut_(claim.row);
    auditChatReply_({ requestId: requestId, userId: userId, actor: actor, result: claim.error, ms: Date.now() - started });
    return chatApiError_(claim.error, !!claim.retryable, requestId, extra);
  }
  if (claim.replay) return chatSendResult_(requestId, claim.replay, { replayed: true });

  // Push（ロック外）
  var status = CHAT.STATUS.SENT, cause = '', lineIds = [];
  try {
    var r = pushMessage_(userId, [{ type: 'text', text: text }], deterministicUuid_('chatout|' + key));
    if (r && r.body && Array.isArray(r.body.sentMessages)) lineIds = r.body.sentMessages.map(function (m) { return String(m.id); });
  } catch (e) {
    var c = classifyPushError_(e);
    status = c[0]; cause = c[1];
    logError_('chat_api.push_failed', e, { user: hashForLog_(userId), status: e && e.status, requestId: requestId },
      { cause: cause, result: status === CHAT.STATUS.UNKNOWN ? '送信結果不明（成功と断定しない）' : '送信失敗' });
  }
  var row = withLock_(function () {
    var idx = chatColumns_(sh);
    var rowNo = findChatRowNumber_(sh, idx, messageId) || claim.rowNo;
    updateChatRow_(sh, idx, rowNo, { '送信状態': status, 'エラーコード': cause, '最終更新日時': chatTimeString_(Date.now()) });
    return readChatRowAt_(sh, idx, rowNo);
  }, 20000);
  auditChatReply_({ requestId: requestId, userId: userId, actor: actor, result: status, cause: cause, resend: claim.resend, ms: Date.now() - started });
  var extra2 = { replayed: false, resent: !!claim.resend };
  if (lineIds.length) extra2.lineMessageIds = lineIds;
  return chatSendResult_(requestId, row, extra2);
}

/** 送信直前の条件確認（ロック内）。問題があれば {error}、なければ {state}（有人対応状態） */
function chatReplyGuard_(sh, idx, userId) {
  // 1. 会話の実在：この顧客からの受信がメッセージログにあること（任意の ID への送信を防ぐ）
  var last = sh.getLastRow();
  var hasInbound = false;
  if (last >= 2) {
    var cols = sh.getRange(2, 1, last - 1, idx.__width).getValues();
    for (var i = 0; i < cols.length && !hasInbound; i++) {
      if (String(cols[i][idx['LINEユーザーID']]) === userId && String(cols[i][idx['方向']]) === CHAT.DIR.IN) hasInbound = true;
    }
  }
  if (!hasInbound) return { error: 'conversation_not_found' };
  // 2. ブロックされていない（顧客管理の友だち状態）
  if (!isPushAllowed_(userId)) return { error: 'user_blocked' };
  // 3. 有人対応中（自動返信と有人返信が重ならないよう、GAS 側でも確認する）
  var st = getOperatorStateFor_(userId);
  if (st.mode !== 'operator') return { error: 'not_operator_mode', state: st };
  return { state: st };
}

/** 管理者返信の監査（LINE操作ログ。本文・LINE ユーザーIDは残さない） */
function auditChatReply_(o) {
  var labels = { sent: ['送信成功', ''], failed: ['送信失敗', o.cause || ''], unknown: ['送信結果不明', o.cause || ''] };
  var m = labels[o.result] || ['拒否', String(o.result).toUpperCase()];
  var op = '管理画面からの返信（顧客 h:' + hashForLog_(o.userId) + '／担当 ' + o.actor + (o.resend ? '／再送' : '') + '）';
  try {
    console.info(JSON.stringify({ level: 'INFO', event: 'chat_api.send_reply', result: o.result, cause: o.cause || '',
      user: hashForLog_(o.userId), actor: o.actor, requestId: o.requestId }));
  } catch (e) { /* noop */ }
  writeOpLog_([[nowString_(), o.requestId, 'chat_reply', op.substring(0, 120), m[0], m[1], o.ms]]);
}
