/**
 * 07_Notification.gs
 * 予約通知・搭乗前リマインド・運航変更（承認制）・再試行。
 *
 * ■ 予約サイトからのイベント（doPost）
 *   { kind:'reservation_event', ts:<epoch ms>, payload:'<JSON文字列>', sig:'<hex HMAC-SHA256>' }
 *   sig = HMAC_SHA256(RESERVATION_WEBHOOK_SECRET, ts + "." + payload) の16進
 *   payload = { eventId, eventType, occurredAt, reservation: {...} }
 *
 * ■ 冪等性
 *   冪等キー = 予約ID:イベント種別:イベントID を「送信ログ」に記録し、同じキーは二度処理しない。
 *   さらに LINE の X-Line-Retry-Key（冪等キーから生成した UUID）で API 側でも重複送信を防ぐ。
 *
 * ■ 承認制
 *   FLIGHT_CHANGE（運航変更・欠航案内）は自動送信せず「承認待ち」として送信ログに記録し、
 *   担当者がスプレッドシートのメニューから承認したときに送信する。
 */

var EVENT_TYPES = {
  BOOKING_RECEIVED: { template: 'BOOKING_RECEIVED', status: 'requested', approval: false },
  BOOKING_CONFIRMED: { template: 'BOOKING_CONFIRMED', status: 'confirmed', approval: false },
  // 変更後の状態（確定のまま等）は予約サイトが送る reservation.status をそのまま採用する
  BOOKING_CHANGED: { template: 'BOOKING_CHANGED', status: null, approval: false },
  BOOKING_CANCELLED: { template: 'BOOKING_CANCELLED', status: 'cancelled', approval: false },
  PAYMENT_COMPLETED: { template: 'PAYMENT_COMPLETED', status: null, payment: 'paid', approval: false },
  FLIGHT_CHANGE: { template: 'FLIGHT_CHANGE', status: null, approval: true }
};

/** 不足時に「通知テンプレート」へ追加するテンプレート（文面確認のため 有効=OFF で追加） */
var DEFAULT_TEMPLATES = [
  // 本文は管理台帳（2026-10-28 時点）の承認済み文面と同じ。シートに行がある場合は追加・上書きしない
  { id: 'BOOKING_CHANGED', use: '予約変更', timing: '予約サイトで変更時',
    body: '🗓️【SKY STANDARD｜ご予約内容変更のご案内】\n\nご予約内容の変更を承りました。\n\n🔖 予約ID：{{予約ID}}\n📅 変更後の搭乗日時：{{搭乗日時}}\n\n変更内容の詳細は、予約確認ページにてご確認くださいませ。\n\n引き続き、どうぞよろしくお願いいたします。✨\n\nSKY STANDARD' },
  { id: 'BOOKING_CANCELLED', use: 'キャンセル', timing: '予約サイトでキャンセル時',
    body: '📋【SKY STANDARD｜キャンセル受付のご案内】\n\nご予約のキャンセルを承りました。\n\n🔖 予約ID：{{予約ID}}\n\nキャンセル条件や返金に関するご案内は、予約確認ページにてご確認くださいませ。\n\nまたの機会に、空の旅をご案内できますことを心よりお待ちしております。🚁\n\nSKY STANDARD' },
  { id: 'PAYMENT_COMPLETED', use: '決済完了', timing: '予約サイトで決済完了時',
    body: '💳【SKY STANDARD｜お支払い完了のご案内】\n\nお支払いのお手続きが完了いたしました。\n\n🔖 予約ID：{{予約ID}}\n\nご予約の確定状況やフライトの詳細は、予約確認ページにてご確認いただけます。\n\nこの度は誠にありがとうございます。✨\n\nSKY STANDARD' },
  // 「オペレーターに相談」選択時の案内（相談内容の入力を促す。ON の場合のみ使用。OFF なら 12_Operator.gs の既定文。受付IDは受付完了の返信で案内）
  { id: 'OPERATOR_START', use: 'オペレーター対応開始', timing: 'お問い合わせで「オペレーターに相談」を選択時',
    body: '💬【SKY STANDARD｜コンシェルジュへのご相談】\n\nお問い合わせいただき、誠にありがとうございます。\n\nただいま担当スタッフへおつなぎしております。\n\n📝 ご相談内容をこのトークにお送りください。確認のうえ、担当者より順次ご返信いたします。\n\n※担当者による対応中は、自動返信を一時停止いたします。\n\nSKY STANDARD' }
];

var SEND_RESULT = {
  PROCESSING: '処理中',
  SUCCESS: '成功',
  PENDING_APPROVAL: '承認待ち',
  RETRY_WAIT: '失敗(再試行待ち)',
  CONFIRMATION_PENDING: '確認待ち',
  FAILED: '失敗',
  NO_TARGET: '対象なし',
  BLOCKED: '対象外(ブロック)',
  TEMPLATE_OFF: 'テンプレート無効',
  REJECTED: '承認却下',
  OUT_OF_ORDER: '古いイベント(スキップ)'
};

/** 処理中のまま放置された送信を再送対象とみなすまでの時間 */
var STALE_PROCESSING_MS = 15 * 60 * 1000;
/** X-Line-Retry-Key は24時間有効。余裕を見て23時間を自動再送の上限にする */
var RETRY_KEY_SAFE_MS = 23 * 60 * 60 * 1000;

var NOTIFICATION_DELIVERY_KEY_PREFIX = 'notification-delivery/v1:';
var COMMON_DELIVERY_MAX_ATTEMPTS = 6;
var COMMON_DELIVERY_RETRY_DELAYS_MS = [1, 5, 15, 60, 240].map(function (minutes) { return minutes * 60 * 1000; });
var FIRST_DELIVERY_ATTEMPT_COLUMN = '初回試行日時';
var NEXT_DELIVERY_ATTEMPT_COLUMN = '次回試行日時';
var COMMON_RETRY_STOP_REASONS = {
  expired: '初回試行から23時間の安全期限を守るため自動再送を停止',
  scheduledAtOrAfterDeadline: '次回試行が初回試行から23時間の安全期限以降になるため自動再送を停止',
  exhausted: '再試行上限（初回を含め6試行）に達したため自動再送を停止',
  invalid: '試行記録を確認できないため自動再送を停止'
};

/** 発生元のキーを不透明な文字列として扱い、配信先ごとにキーを分ける。 */
function notificationDeliveryKey_(eventKey, channel, recipientKey) {
  var parts = [eventKey, channel, recipientKey];
  if (!parts.every(function (part) { return typeof part === 'string' && part.trim().length > 0; })) {
    throw new Error('notificationDeliveryKey_: event key, channel and recipient are required');
  }
  return NOTIFICATION_DELIVERY_KEY_PREFIX + JSON.stringify(parts);
}

function isCommonDelivery_(key) {
  return typeof key === 'string' && key.indexOf(NOTIFICATION_DELIVERY_KEY_PREFIX + '[') === 0;
}

/** イベント日時・シート日時の解釈（Date / ISO / 'yyyy-MM-dd HH:mm:ss'(JST)） */
function parseEventTime_(v) {
  if (!v) return null;
  if (v instanceof Date) return isNaN(v.getTime()) ? null : v;
  var s = String(v).trim();
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s)) s = s.replace(' ', 'T') + '+09:00';
  var d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}

/* ---------- テンプレート ---------- */

/** 有効なテンプレート本文（言語別 ID_en 等があれば優先）。無効・未登録は '' */
function getTemplate_(id, lang) {
  var rows;
  try { rows = readRows_(SHEETS.TEMPLATES); } catch (e) { logError_('template.read', e); return ''; }
  var ids = lang && lang !== 'ja' ? [id + '_' + lang, id] : [id];
  for (var i = 0; i < ids.length; i++) {
    for (var j = 0; j < rows.length; j++) {
      var r = rows[j];
      if (String(r['テンプレートID']) === ids[i] && String(r['有効']).toUpperCase() === 'ON' && r['本文']) return String(r['本文']);
    }
  }
  return '';
}

/** {{変数}} 置換。値がない変数は空文字 */
function renderTemplate_(body, vars) {
  return String(body).replace(/\{\{\s*([^}]+?)\s*\}\}/g, function (_, k) {
    return vars && vars[k] != null ? String(vars[k]) : '';
  });
}

function reservationVars_(r) {
  return {
    '予約ID': r.reservationId,
    'プラン名': r.planName,
    '搭乗日': r.flightDate,
    '時間帯': r.timeSlot,
    '搭乗日時': [r.flightDate, r.timeSlot].filter(String).join(' '),
    '人数': r.passengers,
    '集合場所': r.meetingPoint
  };
}

/* ---------- 予約イベント受信 ---------- */

function handleReservationEvent_(req) {
  var secret = requireProp_(PROP_KEYS.RESERVATION_WEBHOOK_SECRET);
  if (safeEqual_(secret, getProp_(PROP_KEYS.STAFF_LIVE_RESERVATION_WEBHOOK_SECRET))) {
    return { ok: false, error: 'not_configured' };
  }
  if (!isFreshTimestamp_(req.ts)) return { ok: false, error: 'stale' };
  if (!safeEqual_(hmacHex_(String(req.ts) + '.' + String(req.payload || ''), secret), String(req.sig || '').toLowerCase())) {
    logWarn_('reservation_event.bad_signature', {});
    return { ok: false, error: 'bad_signature' };
  }
  var p = JSON.parse(req.payload || '{}');
  if (hasStaffLiveIdentifier_(p)) return { ok: false, error: 'staff_live_route_unavailable' };
  // 明示停止は旧経路にも適用し、未設定の既存環境では従来の動作を維持する。
  if (getProp_('GROUP_NOTIFICATION_LIVE') === 'OFF') return { ok: false, error: 'delivery_disabled' };
  var def = EVENT_TYPES[p.eventType];
  if (!def) return { ok: false, error: 'unknown_event_type' };
  if (!p.eventId) return { ok: false, error: 'event_id_required' };
  var r = normalizeReservation_(p.reservation);
  if (!r.reservationId) return { ok: false, error: 'reservation_id_required' };

  var idemKey = r.reservationId + ':' + p.eventType + ':' + p.eventId;

  // 再送・リプレイ：同期より前に冪等キーを確認し、処理済みならシートも変更しない
  var dup = findRow_(SHEETS.SEND_LOG, '冪等キー', idemKey);
  if (dup) return { ok: true, result: String(dup['結果']), duplicate: true };

  // 順序逆転：既に新しいイベントを反映済みなら、古いイベントで状態を戻さない・通知しない
  var existing = findRow_(SHEETS.RESERVATIONS, '予約ID', r.reservationId);
  var occurred = parseEventTime_(p.occurredAt);
  var lastApplied = existing ? parseEventTime_(existing['最終イベント日時']) : null;
  if (occurred && lastApplied && occurred.getTime() < lastApplied.getTime()) {
    writeSendLog_({ userId: r.lineUserId, type: p.eventType, reservationId: r.reservationId, result: SEND_RESULT.OUT_OF_ORDER,
      idempotencyKey: idemKey, eventId: String(p.eventId) });
    logWarn_('reservation_event.out_of_order', { reservationId: r.reservationId, type: p.eventType });
    return { ok: true, result: SEND_RESULT.OUT_OF_ORDER, duplicate: false };
  }

  // 予約管理シートへ同期（正本は予約サイト）
  if (def.status) r.status = def.status;
  if (def.payment) r.paymentStatus = def.payment;
  if (occurred) r.lastEventAt = occurred.toISOString();
  if (!r.lineUserId && existing && existing['LINEユーザーID']) r.lineUserId = String(existing['LINEユーザーID']);
  syncReservationToSheet_(r);

  var result = queueAndSend_({
    userId: r.lineUserId,
    templateId: def.template,
    type: p.eventType,
    reservationId: r.reservationId,
    eventId: String(p.eventId),
    idempotencyKey: idemKey,
    vars: reservationVars_(r),
    requireApproval: def.approval
  });
  return { ok: true, result: result.result, duplicate: !!result.duplicate };
}

/* ---------- 送信本体 ---------- */

/**
 * 冪等キーで重複を排除して送信（または承認待ちに登録）する。
 * @return {{result:string, sendId?:string, duplicate?:boolean}}
 */
function queueAndSend_(n) {
  // 共通キーは呼び出し側で解決する。既存の予約イベントとリマインドは従来のキーを渡す。
  var common = n.eventKey !== undefined;
  if (common) n = Object.assign({}, n, { idempotencyKey: notificationDeliveryKey_(n.eventKey, 'line', n.userId) });
  var claim = withLock_(function () {
    var dup = findRow_(SHEETS.SEND_LOG, '冪等キー', n.idempotencyKey);
    if (dup) return { duplicate: true, result: String(dup['結果']), sendId: String(dup['送信ID']) };
    var sendId = 'SND-' + Utilities.getUuid().replace(/-/g, '').substring(0, 12).toUpperCase();
    var initial = n.requireApproval ? SEND_RESULT.PENDING_APPROVAL : SEND_RESULT.PROCESSING;
    var entry = {
      '送信ID': sendId, 'LINEユーザーID': n.userId || '', '通知種別': n.type, '予約ID': n.reservationId || '',
      '送信日時': common ? new Date().toISOString() : nowString_(), '結果': initial, 'エラー内容': '', '冪等キー': n.idempotencyKey,
      'イベントID': n.eventId || '', '再試行回数': 0
    };
    if (common) {
      ensureColumns_(SHEETS.SEND_LOG, [FIRST_DELIVERY_ATTEMPT_COLUMN, NEXT_DELIVERY_ATTEMPT_COLUMN]);
      if (!n.requireApproval) entry[FIRST_DELIVERY_ATTEMPT_COLUMN] = entry['送信日時'];
      savePendingPayload_(sendId, n);
    }
    var row = appendRow_(SHEETS.SEND_LOG, entry);
    if (common) SpreadsheetApp.flush();
    return { duplicate: false, sendId: sendId, row: row };
  });
  if (claim.duplicate) {
    logInfo_('notify.duplicate_skipped', { sendId: claim.sendId });
    return claim;
  }
  if (!common) savePendingPayload_(claim.sendId, n);
  if (n.requireApproval) {
    notifyAdmin_(common ? '【承認待ち】通知' : '【承認待ち】運航案内',
      (common ? '通知が承認待ちです。' : '運航変更・欠航案内が承認待ちです。') + '\n送信ID：' + claim.sendId + '\n予約ID：' + (n.reservationId || '') +
      '\n\nスプレッドシート「送信ログ」で該当行を選択し、メニュー「SKY STANDARD → 選択中の通知を承認して送信」を実行してください。');
    return { result: SEND_RESULT.PENDING_APPROVAL, sendId: claim.sendId };
  }
  return deliver_(claim.sendId, claim.row, n, 0);
}

/** 実送信して送信ログを更新 */
function deliver_(sendId, row, n, retryCount, firstAttempt) {
  var result, error = '';
  var retryAfterMs = null;
  var common = isCommonDelivery_(n.idempotencyKey);
  var messages = common ? n.messages : null;
  var token = n.groupTest ? getProp_(PROP_KEYS.CHANNEL_ACCESS_TOKEN) : undefined;
  if (!n.userId) {
    result = SEND_RESULT.NO_TARGET;
  } else if (n.groupTest && !groupTestTargetAllowed_(n.userId, n.groupTest, token)) {
    result = SEND_RESULT.NO_TARGET;
    error = 'テスト通知の宛先またはチャネルが無効';
  } else if (!n.groupTest && !isPushAllowed_(n.userId)) {
    result = SEND_RESULT.BLOCKED;
  } else if (!messages) {
    var body = getTemplate_(n.templateId, getCustomerLanguage_(n.userId));
    if (body) {
      messages = [{ type: 'text', text: renderTemplate_(body, n.vars) }];
      var checkUrl = getBookingCheckUrl_();
      if (checkUrl) messages = messages.concat(buildLinkMessage_('🔖 ご予約の詳細は、下記よりご確認いただけます。', '予約確認', checkUrl));
      if (common) {
        messages = normalizeMessages_(messages);
        savePendingPayload_(sendId, Object.assign({}, n, { messages: messages }));
      }
    } else {
      result = SEND_RESULT.TEMPLATE_OFF;
    }
  }
  if (!result && firstAttempt && Date.now() - firstAttempt.getTime() >= RETRY_KEY_SAFE_MS) {
    result = SEND_RESULT.CONFIRMATION_PENDING;
    error = COMMON_RETRY_STOP_REASONS.expired;
  }
  if (!result) {
    try {
      pushMessage_(n.userId, messages, deterministicUuid_(n.idempotencyKey), !!n.groupTest, token);
      result = SEND_RESULT.SUCCESS;
    } catch (e) {
      error = e.message || String(e);
      var retryable = e.retryable || !(e instanceof LineApiError);
      result = retryable && (common || retryCount < APP.MAX_SEND_RETRY) ? SEND_RESULT.RETRY_WAIT : SEND_RESULT.FAILED;
      if (n.groupTest && e instanceof LineApiError && e.status === 409) {
        result = SEND_RESULT.CONFIRMATION_PENDING;
        error = 'LINE_CONFLICT_UNVERIFIED';
      } else if (n.groupTest && groupLineQuotaExceeded_(e)) {
        result = SEND_RESULT.FAILED;
        error = 'LINE_QUOTA';
      }
      if (common && e instanceof LineApiError) retryAfterMs = e.retryAfterMs;
      logError_('notify.push_failed', e, { sendId: sendId, type: n.type });
    }
  }
  // 共通配信（eventKey経由）は claimForDelivery_ がシートの再試行回数を確保時点で確定させるため、
  // 同じ送信IDを別の実行（遅延した旧試行とタイムトリガーの再送等）が並行処理していないかを、
  // 確保時点の再試行回数・「処理中」のままであることでロック内照合してから書き込む。
  // 一致しなければ、より新しい試行が既に結果を確定させているため、この結果で上書きしない。
  // 共通配信でない従来経路は再試行回数をシートへ確保時点で保存しないため、この照合対象外とする。
  if (common) {
    var applied = withLock_(function () {
      var current = findRow_(SHEETS.SEND_LOG, '送信ID', sendId);
      if (!current || current['結果'] !== SEND_RESULT.PROCESSING ||
          (parseInt(current['再試行回数'], 10) || 0) !== (parseInt(retryCount, 10) || 0)) {
        return null;
      }
      var now = Date.now();
      var nextAttempt = '';
      if (result === SEND_RESULT.RETRY_WAIT) {
        var first = parseEventTime_(current[FIRST_DELIVERY_ATTEMPT_COLUMN]);
        var decision = commonRetryDecision_(retryCount, first ? first.getTime() : NaN, now, retryAfterMs);
        if (decision.result === 'RETRY_WAIT') {
          nextAttempt = new Date(decision.nextAttemptMs).toISOString();
          error = 'Retry-After(ms): ' + (retryAfterMs == null ? 'なし' : retryAfterMs) + ' / ' + error;
        } else {
          result = decision.result;
          error = decision.reason + ' / Retry-After(ms): ' + (retryAfterMs == null ? 'なし' : retryAfterMs) + ' / ' + error;
        }
      } else if (result === SEND_RESULT.CONFIRMATION_PENDING && current['エラー内容']) {
        error += ' / ' + current['エラー内容'];
      }
      updateRow_(SHEETS.SEND_LOG, current.__row, {
        'エラー内容': error.substring(0, 500), '送信日時': new Date(now).toISOString(),
        '再試行回数': retryCount, '次回試行日時': nextAttempt, '結果': result
      });
      SpreadsheetApp.flush();
      if (result !== SEND_RESULT.RETRY_WAIT) deletePendingPayload_(sendId);
      return current;
    });
    if (!applied) {
      logInfo_('notify.delivery_superseded', { sendId: sendId, type: n.type });
      var superseded = findRow_(SHEETS.SEND_LOG, '送信ID', sendId);
      return { result: superseded ? String(superseded['結果']) : result, sendId: sendId, superseded: true };
    }
  } else {
    updateRow_(SHEETS.SEND_LOG, row, { '結果': result, 'エラー内容': error.substring(0, 500), '送信日時': nowString_(), '再試行回数': retryCount });
    if (result !== SEND_RESULT.RETRY_WAIT) deletePendingPayload_(sendId);
  }
  if (n.groupTest) return { result: result, sendId: sendId };
  if (result === SEND_RESULT.FAILED) {
    notifyAdmin_('【通知失敗】' + n.type, '通知の送信に失敗しました。\n送信ID：' + sendId + '\n予約ID：' + (n.reservationId || '') + '\nエラー：' + error.substring(0, 200));
  } else if (result === SEND_RESULT.CONFIRMATION_PENDING) {
    notifyAdmin_('【確認待ち】' + n.type, 'LINEの受付結果を確認してください。\n送信ID：' + sendId + '\n理由：' + error.substring(0, 200));
  }
  return { result: result, sendId: sendId };
}

/* 再送・承認のため送信内容を一時保存（スクリプトプロパティ。送信完了で削除） */
function savePendingPayload_(sendId, n) {
  PropertiesService.getScriptProperties().setProperty('PENDING_' + sendId, JSON.stringify({
    userId: n.userId, templateId: n.templateId, type: n.type, reservationId: n.reservationId,
    eventId: n.eventId, idempotencyKey: n.idempotencyKey, vars: n.vars, messages: n.messages, groupTest: n.groupTest
  }));
}
function loadPendingPayload_(sendId) {
  var v = PropertiesService.getScriptProperties().getProperty('PENDING_' + sendId);
  if (!v) return null;
  try { return JSON.parse(v); } catch (e) { return null; }
}
function loadDeliveryPayload_(row) {
  var n = loadPendingPayload_(String(row['送信ID']));
  if (n && isCommonDelivery_(row['冪等キー']) &&
      (n.idempotencyKey !== row['冪等キー'] || n.userId !== row['LINEユーザーID'])) return null;
  return n;
}
function deletePendingPayload_(sendId) {
  PropertiesService.getScriptProperties().deleteProperty('PENDING_' + sendId);
}

/* ---------- 再試行（時間主導トリガー） ---------- */

/**
 * 送信ログの行をロック内で「処理中」に切り替えて確保する（承認・再送の同時実行による二重送信防止）。
 * @return {Object|null} 確保できた行（確保できなければ null）
 */
function claimForDelivery_(sendId, canClaim, retry) {
  return withLock_(function () {
    var row = findRow_(SHEETS.SEND_LOG, '送信ID', sendId);
    if (!row || !canClaim(row)) return null;
    var common = isCommonDelivery_(row['冪等キー']);
    var patch = { '送信日時': common ? new Date().toISOString() : nowString_() };
    if (common) {
      ensureColumns_(SHEETS.SEND_LOG, [NEXT_DELIVERY_ATTEMPT_COLUMN]);
      patch[NEXT_DELIVERY_ATTEMPT_COLUMN] = '';
    }
    if (retry) {
      row['再試行回数'] = (parseInt(row['再試行回数'], 10) || 0) + 1;
      if (common) patch['再試行回数'] = row['再試行回数'];
    } else if (common) {
      patch[FIRST_DELIVERY_ATTEMPT_COLUMN] = patch['送信日時'];
    }
    patch['結果'] = SEND_RESULT.PROCESSING;
    updateRow_(SHEETS.SEND_LOG, row.__row, patch);
    if (common) SpreadsheetApp.flush();
    return row;
  });
}

/** retryCount は初回が0。現在までの試行数は retryCount + 1。 */
function commonRetryDecision_(retryCount, firstAttemptMs, nowMs, retryAfterMs) {
  var nextAttemptMs = nowMs + Math.max(COMMON_DELIVERY_RETRY_DELAYS_MS[retryCount] || 0, retryAfterMs || 0);
  var reason;
  if (retryCount + 1 >= COMMON_DELIVERY_MAX_ATTEMPTS) reason = COMMON_RETRY_STOP_REASONS.exhausted;
  else if (!Number.isFinite(firstAttemptMs)) reason = COMMON_RETRY_STOP_REASONS.invalid;
  else if (nextAttemptMs >= firstAttemptMs + RETRY_KEY_SAFE_MS) reason = COMMON_RETRY_STOP_REASONS.scheduledAtOrAfterDeadline;
  else return { result: 'RETRY_WAIT', nextAttemptMs: nextAttemptMs };
  return { result: SEND_RESULT.CONFIRMATION_PENDING, reason: reason };
}

/** 共通配信だけに適用する。初回試行日時は再試行で更新しない。 */
function commonDeliveryRetryState_(row, now) {
  var state = row['結果'];
  if (state !== SEND_RESULT.PROCESSING && state !== SEND_RESULT.RETRY_WAIT) return 'inactive';
  var first = parseEventTime_(row[FIRST_DELIVERY_ATTEMPT_COLUMN]);
  var last = parseEventTime_(row['送信日時']);
  if (!first || !last || first > last || last.getTime() > now) return 'invalid';
  if (now - first.getTime() >= RETRY_KEY_SAFE_MS) return 'expired';
  var scheduled = row[NEXT_DELIVERY_ATTEMPT_COLUMN];
  var next = parseEventTime_(scheduled);
  if (scheduled && (!next || next < last)) return 'invalid';
  if (next && next.getTime() >= first.getTime() + RETRY_KEY_SAFE_MS) return 'expired';
  var age = now - last.getTime();
  if (state === SEND_RESULT.PROCESSING && age < STALE_PROCESSING_MS) return 'waiting';
  var retryValue = row['再試行回数'];
  var retryCount = typeof retryValue === 'string' && retryValue.trim() ? Number(retryValue) : retryValue;
  if (!Number.isInteger(retryCount) || retryCount < 0) return 'invalid';
  if (retryCount + 1 >= COMMON_DELIVERY_MAX_ATTEMPTS) return 'exhausted';
  if (next) return now >= next.getTime() ? 'ready' : 'waiting';
  var delay = COMMON_DELIVERY_RETRY_DELAYS_MS[retryCount];
  return age >= delay ? 'ready' : 'waiting';
}

function isRetryTarget_(row) {
  if (isCommonDelivery_(row['冪等キー'])) return commonDeliveryRetryState_(row, Date.now()) === 'ready';
  if (row['結果'] === SEND_RESULT.RETRY_WAIT) return true;
  if (row['結果'] !== SEND_RESULT.PROCESSING) return false;
  // 実行中断等で「処理中」のまま残った行（同じ X-Line-Retry-Key で再送するため二重送信にならない）。
  // ただし X-Line-Retry-Key の有効期間（24時間）を過ぎた行は重複の恐れがあるため自動再送しない。
  var t = parseEventTime_(row['送信日時']);
  if (!t) return false;
  var age = Date.now() - t.getTime();
  return age > STALE_PROCESSING_MS && age < RETRY_KEY_SAFE_MS;
}

function stopCommonDeliveryRetries_(candidate) {
  if (!COMMON_RETRY_STOP_REASONS[commonDeliveryRetryState_(candidate, Date.now())]) return null;
  return withLock_(function () {
    var sendId = String(candidate['送信ID']);
    var row = findRow_(SHEETS.SEND_LOG, '送信ID', sendId);
    if (!row) return null;
    var state = commonDeliveryRetryState_(row, Date.now());
    var reason = COMMON_RETRY_STOP_REASONS[state];
    if (!reason) return null;
    ensureColumns_(SHEETS.SEND_LOG, [NEXT_DELIVERY_ATTEMPT_COLUMN]);
    var detail = row['エラー内容'];
    var error = reason + '。LINEの受付結果を確認してください' + (detail ? ' / ' + detail : '');
    updateRow_(SHEETS.SEND_LOG, row.__row, {
      'エラー内容': error.substring(0, 500), '次回試行日時': '', '結果': SEND_RESULT.CONFIRMATION_PENDING
    });
    SpreadsheetApp.flush();
    deletePendingPayload_(sendId);
    return state;
  });
}

/** 自動再送を停止し、期限切れと確認待ちへ移した件数を返す。 */
function failExpiredProcessing_() {
  var totals = { expired: 0, legacyExpired: 0, confirmationPending: 0 };
  readRows_(SHEETS.SEND_LOG).forEach(function (row) {
    if (isCommonDelivery_(row['冪等キー'])) {
      var state = stopCommonDeliveryRetries_(row);
      if (state) totals.confirmationPending++;
      if (state === 'expired') totals.expired++;
      return;
    }
    if (row['結果'] !== SEND_RESULT.PROCESSING) return;
    var t = parseEventTime_(row['送信日時']);
    if (t && Date.now() - t.getTime() >= RETRY_KEY_SAFE_MS) {
      updateRow_(SHEETS.SEND_LOG, row.__row, { '結果': SEND_RESULT.FAILED,
        'エラー内容': '処理中のまま24時間近く経過したため自動再送を停止（重複送信防止）。利用者への到達を確認してください' });
      totals.expired++;
      totals.legacyExpired++;
    }
  });
  return totals;
}

/** 「失敗(再試行待ち)」と放置された「処理中」の通知を再送する（10分おきトリガー想定） */
function retryFailedSends_() {
  var started = Date.now();
  var summary = Object.assign({ targets: 0, processed: 0, results: {} }, failExpiredProcessing_());
  var targets = readRows_(SHEETS.SEND_LOG).filter(isRetryTarget_);
  summary.targets = targets.length;
  targets.forEach(function (t) {
    if (Date.now() - started > 4 * 60 * 1000) return; // 実行時間制限（6分）対策
    var sendId = String(t['送信ID']);
    var row = claimForDelivery_(sendId, isRetryTarget_, true);
    if (!row) return;
    var n = loadDeliveryPayload_(row);
    var result;
    var common = isCommonDelivery_(row['冪等キー']);
    if (!n) {
      updateRow_(SHEETS.SEND_LOG, row.__row, { '結果': SEND_RESULT.FAILED,
        'エラー内容': common ? '再送データなし、または台帳と不一致' : '再送データなし' });
      if (common) {
        SpreadsheetApp.flush();
        deletePendingPayload_(sendId);
      }
      result = SEND_RESULT.FAILED;
    } else {
      var firstAttempt = common ? parseEventTime_(row[FIRST_DELIVERY_ATTEMPT_COLUMN]) : null;
      result = deliver_(sendId, row.__row, n, row['再試行回数'], firstAttempt).result;
    }
    summary.processed++;
    summary.results[result] = (summary.results[result] || 0) + 1;
  });
  return summary;
}

/** 再送対象の件数（管理メニューの確認ダイアログ用） */
function countRetryTargets_() {
  return readRows_(SHEETS.SEND_LOG).filter(isRetryTarget_).length;
}

/* ---------- 承認 ---------- */

/** 送信IDを指定して承認・送信 */
function approvePendingNotification_(sendId, approver) {
  var current = findRow_(SHEETS.SEND_LOG, '送信ID', sendId);
  if (!current) throw new Error('送信IDが見つかりません: ' + sendId);
  if (current['結果'] !== SEND_RESULT.PENDING_APPROVAL) throw new Error('承認待ちではありません（現在: ' + current['結果'] + '）');
  var n = loadDeliveryPayload_(current);
  if (!n) throw new Error('送信データが見つかりません: ' + sendId);
  var row = claimForDelivery_(sendId, function (r) { return r['結果'] === SEND_RESULT.PENDING_APPROVAL; });
  if (!row) throw new Error('承認待ちではありません（現在: ' + current['結果'] + '）');
  logInfo_('notify.approved', { sendId: sendId, approver: approver ? 'set' : 'unknown' });
  return deliver_(sendId, row.__row, n, 0);
}

/** 承認却下 */
function rejectPendingNotification_(sendId) {
  withLock_(function () {
    var row = findRow_(SHEETS.SEND_LOG, '送信ID', sendId);
    if (!row || row['結果'] !== SEND_RESULT.PENDING_APPROVAL) throw new Error('承認待ちの送信IDではありません: ' + sendId);
    updateRow_(SHEETS.SEND_LOG, row.__row, { '結果': SEND_RESULT.REJECTED });
    deletePendingPayload_(sendId);
  });
}

/* ---------- 搭乗前日リマインド（時間主導トリガー） ---------- */

/**
 * 翌日搭乗かつ「予約確定」の予約へ FLIGHT_REMINDER を送る（1日1回トリガー想定）。
 * 冪等キー: 予約ID:FLIGHT_REMINDER:搭乗日 → 複数回実行しても1回のみ送信。
 * ※ 運航確定の保証ではない旨はテンプレート側で表現する。
 */
function sendFlightReminders_() {
  var started = Date.now();
  var tomorrow = Utilities.formatDate(new Date(Date.now() + 24 * 3600 * 1000), APP.TIMEZONE, 'yyyy-MM-dd');
  var sent = 0;
  readRows_(SHEETS.RESERVATIONS).map(reservationFromRow_).forEach(function (r) {
    if (Date.now() - started > 4 * 60 * 1000) return;
    if (r.flightDate !== tomorrow) return;
    if (r.status !== STATUS_LABELS.confirmed && r.status !== 'confirmed') return;
    if (!r.lineUserId) return;
    var res = queueAndSend_({
      userId: r.lineUserId, templateId: 'FLIGHT_REMINDER', type: 'FLIGHT_REMINDER', reservationId: r.reservationId,
      eventId: 'reminder-' + tomorrow, idempotencyKey: r.reservationId + ':FLIGHT_REMINDER:' + tomorrow,
      vars: reservationVars_(r), requireApproval: false
    });
    if (res.result === SEND_RESULT.SUCCESS && !res.duplicate) sent++;
  });
  logInfo_('reminder.done', { date: tomorrow, sent: sent });
  return sent;
}

/* ---------- 共通通知イベントキー（GAS/BACK 二重通知防止・設計検証用） ---------- */

/**
 * Phase 7.1 の GAS 単独試作。V2 予約イベントは BACK が採番した
 * NotificationEvent.eventKey を受け取り、この関数で再採番しない。
 * 名前空間 'notification-event/v1' は GAS の既存冪等キー（予約ID:種別:ID）とは
 * 別物であることを明示するためのもの。
 */
var COMMON_NOTIFICATION_EVENT_NAMESPACE = 'notification-event/v1';

function commonNotificationEventKey_(reservationId, eventType, origin, eventId) {
  [reservationId, eventType, origin, eventId].forEach(function (v) {
    if (typeof v !== 'string' || v.length === 0) throw new Error('commonNotificationEventKey_: missing field');
  });
  return JSON.stringify([COMMON_NOTIFICATION_EVENT_NAMESPACE, reservationId, eventType, origin, eventId]);
}

function isValidCommonNotificationEventKey_(key) {
  var parsed;
  try { parsed = JSON.parse(key); } catch (e) { return false; }
  return Array.isArray(parsed) && parsed.length === 5 && parsed[0] === COMMON_NOTIFICATION_EVENT_NAMESPACE &&
    parsed.slice(1).every(function (v) { return typeof v === 'string' && v.length > 0; });
}

/* ---------- Phase 7.3 の隔離テスト用 V2 通知 ---------- */

/**
 * BACK のコミット済みアウトボックスと配信台帳を、同一テストプロセス内で模擬する。
 * 宛先解決・本文生成・通信はテストから注入する。既存 Webhook、送信ログ、トリガーとは接続しない。
 */
function createV2NotificationMock_(options) {
  function text(value) { return typeof value === 'string'; }
  function yen(value) { return text(value) && /^\d+$/.test(value); }
  var snapshotFields = {
    RESERVATION_CHANGED: {
      plan: text, flightAt: text,
      passengers: function (value) { return Number.isInteger(value) && value >= 0; },
      total: yen
    },
    ADDITIONAL_PAYMENT_COMPLETED: { total: yen }, // 独立通知の検証専用。BACK の種別には未登録。
    RESERVATION_CANCELLED: {},
    REFUND_COMPLETED: { refund: yen, refundType: text, cancelled: function (value) { return typeof value === 'boolean'; } }
  };
  var events = new Set();
  var deliveries = new Map();
  var retryDelays = COMMON_DELIVERY_RETRY_DELAYS_MS;

  function enqueueCommitted(event, recipients) {
    if (!event || event.payloadVersion !== 1 || !Object.prototype.hasOwnProperty.call(snapshotFields, event.type) ||
        typeof event.eventKey !== 'string' || !event.eventKey.trim() ||
        typeof event.reservationId !== 'string' || !V2_RESERVATION_INTERNAL_ID_PATTERN.test(event.reservationId) ||
        typeof event.occurredAt !== 'string' || !/T.*(?:Z|[+-]\d{2}:\d{2})$/.test(event.occurredAt) ||
        !parseEventTime_(event.occurredAt)) return 'INVALID_EVENT';
    if (events.has(event.eventKey)) return 'DUPLICATE';

    var raw = event.safeSnapshot;
    if (!raw || typeof raw.number !== 'string' || !raw.number.trim()) return 'HELD';
    var snapshot = { number: raw.number };
    var fields = snapshotFields[event.type];
    var validSnapshot = Object.keys(fields).every(function (field) {
      var value = raw[field];
      if (value === undefined) return true;
      if (value !== null && !fields[field](value)) return false;
      snapshot[field] = value;
      return true;
    });
    if (!validSnapshot) return 'INVALID_EVENT';
    var deliveriesToAdd = new Map();
    recipients.forEach(function (recipient) {
      var audience = recipient.audience;
      var recipientKey = recipient.recipientKey;
      if ((audience !== 'CUSTOMER' && audience !== 'OPERATIONS') ||
          typeof recipientKey !== 'string' || !recipientKey.trim()) throw new Error('Invalid mock recipient');
      var key = JSON.stringify([event.eventKey, 'LINE', audience, recipientKey]);
      if (deliveriesToAdd.has(key)) return;
      deliveriesToAdd.set(key, {
        key: key, eventKey: event.eventKey, reservationId: event.reservationId, occurredAt: event.occurredAt, type: event.type,
        audience: audience, recipientKey: recipientKey, snapshot: snapshot, retryKey: Utilities.getUuid(),
        status: 'PENDING', firstAttemptAt: null, nextAttemptAt: null, attempts: [], request: null
      });
    });
    deliveriesToAdd.forEach(function (row, key) { deliveries.set(key, row); });
    events.add(event.eventKey);
    return 'QUEUED';
  }

  // 合成の旧イベントを、確定済み V2 操作と同じ論理イベントとして隔離台帳に渡す。
  function enqueueLegacyCommitted(event, recipients) {
    if (!event || typeof event.operationKey !== 'string' || !event.operationKey.trim()) return 'INVALID_EVENT';
    var canonicalId = resolveCanonicalReservation_(event.legacyReservationId, options.mappingRows);
    if (!canonicalId) return 'HELD';
    return enqueueCommitted(Object.assign({}, event, {
      reservationId: canonicalId,
      eventKey: [canonicalId, event.type, event.operationKey].join(':')
    }), recipients);
  }

  function attemptDelivery(row) {
    var now = options.now();
    if (row.firstAttemptAt !== null && now - row.firstAttemptAt >= RETRY_KEY_SAFE_MS) {
      row.status = 'UNKNOWN';
      row.nextAttemptAt = null;
      return false;
    }
    // 再入時に同じ配信行が処理されないよう、テスト用の依存関数を呼ぶ前に確保する。
    row.status = 'SENDING';
    row.nextAttemptAt = null;
    var attempt;
    try {
      var address = options.resolveAddress(row.reservationId, row.audience, row.recipientKey, row.occurredAt);
      if (typeof address !== 'string' || !/^mock:[a-zA-Z0-9_-]+$/.test(address) ||
          (row.request && row.request.address !== address)) {
        row.status = row.attempts.length ? 'UNKNOWN' : 'SKIPPED';
        return false;
      }
      if (!row.request) {
        var body = options.render(row.type, Object.assign({}, row.snapshot), row.audience);
        if (typeof body !== 'string' || !body.trim()) throw new Error('Invalid mock body');
        row.request = Object.freeze({ address: address, body: body, retryKey: row.retryKey });
      }
      now = options.now();
      if (row.firstAttemptAt !== null && now - row.firstAttemptAt >= RETRY_KEY_SAFE_MS) {
        row.status = 'UNKNOWN';
        return false;
      }
      if (row.firstAttemptAt === null) row.firstAttemptAt = now;
      attempt = { number: row.attempts.length + 1, startedAt: now, outcome: 'RETRY' };
      row.attempts.push(attempt);
      var response = options.send(row.request);
      var code = response.status;
      var acceptedId = response.acceptedRequestId;
      var confirmedConflict = code === 409 && typeof acceptedId === 'string' && /^[a-zA-Z0-9-]{1,80}$/.test(acceptedId);
      if ((code >= 200 && code < 300) || confirmedConflict) {
        attempt.outcome = 'ACCEPTED';
        if (confirmedConflict) attempt.acceptedRequestId = acceptedId;
      } else if (code === 409) {
        attempt.outcome = 'UNKNOWN';
      } else if (code >= 400 && code < 500 && code !== 429) {
        attempt.outcome = 'FAILED';
      }
      attempt.httpStatus = code;
    } catch (e) {
      if (!attempt) {
        row.status = row.attempts.length ? 'UNKNOWN' : 'FAILED';
        return false;
      }
      // タイムアウトや通信例外は、受付結果が確認できるまで同じリクエストを再試行する。
    }
    if (attempt.outcome === 'RETRY') {
      var providerDelay = response && Number.isFinite(response.delayMs) ? response.delayMs : 0;
      var next = options.now() + Math.max(retryDelays[attempt.number - 1] || 0, providerDelay);
      if (attempt.number <= retryDelays.length && next < row.firstAttemptAt + RETRY_KEY_SAFE_MS) {
        row.nextAttemptAt = next;
        row.status = 'RETRY_WAIT';
      } else {
        row.status = 'UNKNOWN';
      }
    } else {
      var priorUncertain = row.attempts.some(function (prior) { return prior.outcome === 'RETRY' && prior.httpStatus !== 429; });
      row.status = priorUncertain && attempt.outcome === 'FAILED' ? 'UNKNOWN' : attempt.outcome;
    }
    return true;
  }

  return {
    enqueueCommitted: enqueueCommitted,
    enqueueLegacyCommitted: enqueueLegacyCommitted,
    runDue: function () {
      var attempted = 0;
      Array.from(deliveries.values()).forEach(function (row) {
        if (row.status === 'PENDING' || (row.status === 'RETRY_WAIT' && row.nextAttemptAt <= options.now())) {
          if (attemptDelivery(row)) attempted++;
        }
      });
      return attempted;
    },
    ledger: function () {
      return JSON.parse(JSON.stringify(Array.from(deliveries.values())));
    }
  };
}
