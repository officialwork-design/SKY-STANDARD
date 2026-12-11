/**
 * BACK が確保した運営向け配信を LINE に中継する。
 * 実配信の状態・試行履歴は BACK が保存する。GAS の送信ログは合成テストだけに使う。
 */
var GROUP_NOTIFICATION_TYPES = {
  REQUEST_RECEIVED: ['新規予約受付', '承認待ち'],
  REQUEST_APPROVED: ['予約確定', '予約確定'],
  REQUEST_REJECTED: ['予約否認', '否認確定'],
  REQUEST_EXPIRED: ['予約申請失効', '受付期限切れ'],
  RESERVATION_CHANGE_REQUESTED: ['予約変更申請', '変更申請確認待ち'],
  RESERVATION_CHANGED: ['予約変更確定', '変更確定'],
  ADDITIONAL_PAYMENT_REQUESTED: ['追加決済依頼', '追加決済待ち'],
  ADDITIONAL_PAYMENT_COMPLETED: ['追加決済完了', '追加決済完了'],
  RESERVATION_CANCEL_REQUESTED: ['キャンセル申請', 'キャンセル申請確認待ち'],
  RESERVATION_CANCELLED: ['キャンセル確定', 'キャンセル確定'],
  REFUND_COMPLETED: ['返金完了', '返金完了'],
  PAYMENT_FAILED: ['決済失敗', '決済失敗'],
  PAYMENT_REVIEW_REQUIRED: ['決済状態不明', '決済の照合が必要'],
  FLIGHT_REMINDER: ['搭乗前日', '搭乗予定'],
  FLIGHT_CANCELLED: ['天候・運航中止', '運航中止確定']
};
var GROUP_LINE_ID_PATTERN = /^C[a-fA-F0-9]{32}$/;
var GROUP_ROUTE_KEY_PATTERN = /^[a-zA-Z0-9_-]{1,100}$/;
var GROUP_UUID_V4_PATTERN = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
var GROUP_CUID_PATTERN = /^c[a-z0-9]{24}$/;
var GROUP_RENDER_VERSION = 'group-notification-v2';
var GROUP_STAFF_LIVE_POLICY = 7;
var GROUP_STAFF_LIVE_RECIPIENT = 'staff-live-line';
// SS オペレーターの通常運営ルートに固定する。
var GROUP_STAFF_LIVE_OPERATIONS_KEY = 'cmx30fzvt0001s601z0d14aew';
var GROUP_STAFF_LIVE_RETRY_NAMESPACE = 'group-notification-staff-live-v1';
var GROUP_STAFF_LIVE_MAX_WINDOW_MS = 3 * 60 * 60 * 1000;
var GROUP_STAFF_LIVE_MAX_AGE_MS = 23 * 60 * 60 * 1000;

function groupRecord_(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function groupUtcTime_(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) return NaN;
  var time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value ? time : NaN;
}

function validGroupNotification_(p, occurredAt) {
  if (!groupRecord_(p) || p.payloadVersion !== 1 || p.channel !== 'LINE' || p.audience !== 'OPERATIONS' ||
      typeof p.type !== 'string' || !Object.prototype.hasOwnProperty.call(GROUP_NOTIFICATION_TYPES, p.type) ||
      typeof p.eventId !== 'string' || !(GROUP_CUID_PATTERN.test(p.eventId) ||
        (p.type === 'FLIGHT_REMINDER' && GROUP_UUID_V4_PATTERN.test(p.eventId))) ||
      typeof p.reservationId !== 'string' || !GROUP_CUID_PATTERN.test(p.reservationId) ||
      !Number.isFinite(occurredAt) || typeof p.eventKey !== 'string' ||
      typeof p.recipientKey !== 'string' || !GROUP_ROUTE_KEY_PATTERN.test(p.recipientKey) ||
      typeof p.routeVersion !== 'string' || !GROUP_UUID_V4_PATTERN.test(p.routeVersion) ||
      typeof p.retryKey !== 'string' || !GROUP_UUID_V4_PATTERN.test(p.retryKey)) return false;
  var baseKey = p.reservationId + ':' + p.type;
  if (p.eventKey !== baseKey &&
      !(p.eventKey.indexOf(baseKey + ':') === 0 && /^[a-zA-Z0-9:_-]{1,160}$/.test(p.eventKey.slice(baseKey.length + 1)))) {
    return false;
  }
  var s = p.safeSnapshot;
  return groupRecord_(s) && typeof s.number === 'string' && /^(SKY|TEST|SS)-[a-z0-9-]{1,60}$/i.test(s.number) &&
    Number.isFinite(groupUtcTime_(s.flightAt)) && Number.isInteger(s.passengers) && s.passengers > 0 && groupAmount_(s.total);
}

function groupAmount_(value) {
  return typeof value === 'string' && /^\d{1,18}$/.test(value);
}

/** 設定に誤りがあれば配信を止める。同一グループには1つの宛先キーを割り当てる。 */
function groupNotificationRoutes_(testGroupId, test) {
  var raw = getProp_('GROUP_NOTIFICATION_ROUTES');
  var routes;
  try {
    routes = raw ? JSON.parse(raw) : {};
  } catch (e) {
    return null;
  }
  if (!groupRecord_(routes)) return null;
  var keys = Object.keys(routes);
  // テスト GAS も本番ルートで宛先を照合する。
  if (test && !keys.length) return null;
  // 隔離試験用のグループが設定されていれば、運営ルートから除外する。
  if ((test || testGroupId) && !GROUP_LINE_ID_PATTERN.test(testGroupId)) return null;
  var testGroup = testGroupId.toLowerCase();
  var seen = Object.create(null);
  var valid = keys.every(function (key) {
    var r = routes[key];
    if (key === GROUP_STAFF_LIVE_RECIPIENT || !GROUP_ROUTE_KEY_PATTERN.test(key) || !groupRecord_(r) || typeof r.groupId !== 'string' ||
        !GROUP_LINE_ID_PATTERN.test(r.groupId) || !Array.isArray(r.events) || !Array.isArray(r.scopes) ||
        typeof r.enabled !== 'boolean') return false;
    var groupId = r.groupId.toLowerCase();
    if (seen[groupId] || groupId === testGroup) return false;
    seen[groupId] = true;
    return r.events.every(function (type) {
      return typeof type === 'string' && Object.prototype.hasOwnProperty.call(GROUP_NOTIFICATION_TYPES, type);
    }) && r.scopes.every(function (scope) {
      return groupRecord_(scope) && Object.keys(scope).every(function (field) {
        return (field === 'regionId' || field === 'operatorId') &&
          typeof scope[field] === 'string' && GROUP_ROUTE_KEY_PATTERN.test(scope[field]);
      });
    });
  });
  return valid ? routes : null;
}

function groupNotificationAdminBase_() {
  var url = getProp_('GROUP_NOTIFICATION_ADMIN_BASE_URL');
  return /^https:\/\/[a-z0-9.-]+\/admin\/(?:reservations|payjp-test\/reservation)$/.test(url) ? url : '';
}

function groupNotificationRouteVersion_(groupId, adminBase) {
  return deterministicUuid_(JSON.stringify([GROUP_RENDER_VERSION, groupId, adminBase]));
}

function groupDisplayText_(value) {
  return typeof value === 'string' ? value.replace(/[\p{Cc}\p{Cf}]/gu, ' ').trim().slice(0, 100) : '';
}

function groupFlightDisplay_(date) {
  var d = new Date(date);
  return {
    date: Utilities.formatDate(d, 'Asia/Tokyo', 'yyyy年MM月dd日'),
    time: Utilities.formatDate(d, 'Asia/Tokyo', 'HH:mm')
  };
}

function groupReservationFields_(snapshot) {
  var flightAt = groupUtcTime_(snapshot.flightAt);
  var flight = Number.isFinite(flightAt) ? groupFlightDisplay_(flightAt) : {};
  var options = Array.isArray(snapshot.options) ? snapshot.options.map(function (option) {
    var name = groupDisplayText_(groupRecord_(option) ? option.name : option);
    return name && groupRecord_(option) && Number.isSafeInteger(option.quantity) && option.quantity > 1
      ? name + ' × ' + option.quantity : name;
  }).filter(Boolean).join('、') : '';
  if (options.length > 900) options = options.slice(0, 900) + '…';
  return [
    ['地域', groupDisplayText_(snapshot.region)],
    ['プラン', groupDisplayText_(snapshot.plan)],
    ['搭乗日', flight.date],
    ['搭乗時間', flight.time],
    ['人数', Number.isInteger(snapshot.passengers) && snapshot.passengers > 0 ? snapshot.passengers + '名' : ''],
    ['オプション', options],
    ['合計金額', groupAmount_(snapshot.total) ? snapshot.total.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + '円' : '']
  ].filter(function (field) { return field[1]; }).map(function (field) { return field.join('：'); });
}

function renderGroupNotification_(p, adminBase, test, staffLive) {
  var labels = GROUP_NOTIFICATION_TYPES[p.type];
  var s = p.safeSnapshot;
  if (p.type === 'PAYMENT_FAILED' && (s.errorCode === 'REFUND_FAILED' || s.errorCode === 'CHANGE_REFUND_FAILED')) {
    labels = ['返金手続き失敗', '返金未完了（支払い確定済み）'];
  } else if (p.type === 'PAYMENT_REVIEW_REQUIRED' && (s.errorCode === 'REFUND_RESULT_UNKNOWN' || s.errorCode === 'CHANGE_REFUND_UNKNOWN')) {
    labels = ['返金状態不明', '返金結果の照合が必要'];
  }
  var prefix = staffLive ? '【テスト予約】' : test ? '【テスト】' : '';
  var lines = [prefix + '【' + labels[0] + '】', '', '予約番号：' + s.number];
  if (staffLive) lines.push('予約ID：' + p.reservationId);
  lines = lines.concat(groupReservationFields_(s));
  if (p.type === 'RESERVATION_CHANGE_REQUESTED' || p.type === 'RESERVATION_CHANGED') {
    ['before', 'after'].forEach(function (key) {
      if (!groupRecord_(s[key])) return;
      var fields = groupReservationFields_(s[key]);
      if (fields.length) lines = lines.concat(['', key === 'before' ? '変更前' : '変更後'], fields);
    });
    if (groupAmount_(s.paymentAmount) && /[1-9]/.test(s.paymentAmount)) {
      var paymentLabel = p.type === 'RESERVATION_CHANGE_REQUESTED' ? '追加決済依頼' : '追加決済完了';
      lines.push(paymentLabel + '：' + s.paymentAmount.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + '円');
    }
  }
  if ((p.type === 'ADDITIONAL_PAYMENT_REQUESTED' || p.type === 'ADDITIONAL_PAYMENT_COMPLETED') && groupAmount_(s.paymentAmount)) {
    lines.push('追加決済額：' + s.paymentAmount.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + '円');
  }
  if ((p.type === 'REFUND_COMPLETED' || p.type === 'RESERVATION_CANCELLED' || p.type === 'FLIGHT_CANCELLED') && groupAmount_(s.refund)) {
    var refundType = s.refundType === '全額' || s.refundType === '一部' ? s.refundType : '';
    lines.push(refundType + '返金額：' + s.refund.replace(/\B(?=(\d{3})+(?!\d))/g, ',') + '円');
  }
  if (p.type === 'REFUND_COMPLETED' && s.cancelled === true) lines.push('予約もキャンセルされました。');
  lines.push('状態：' + labels[1]);
  if (test && p.type === 'REQUEST_RECEIVED') lines.push('管理者の承認後に予約が確定します。');
  if (adminBase) lines.push('', '管理画面から予約内容をご確認ください。', adminBase + '/' + p.reservationId);
  return lines.join('\n');
}

function hasStaffLiveIdentifier_(p) {
  return p && (p.staffLive !== undefined || (p.safeSnapshot && p.safeSnapshot.staffLive !== undefined) ||
    p.routingPolicyVersion === GROUP_STAFF_LIVE_POLICY || p.recipientKey === GROUP_STAFF_LIVE_RECIPIENT);
}

/** 有効なスタッフ通知窓（UTC ミリ秒）。無効なら null。 */
function staffLiveNotificationWindow_() {
  if (getProp_('GROUP_NOTIFICATION_LIVE') !== 'ON' || getProp_('GROUP_NOTIFICATION_TEST') === 'ON') return null;
  // 日時は空白も含めて保存値を検証する。
  var props = PropertiesService.getScriptProperties();
  var from = groupUtcTime_(props.getProperty('GROUP_NOTIFICATION_STAFF_LIVE_FROM'));
  var until = groupUtcTime_(props.getProperty('GROUP_NOTIFICATION_STAFF_LIVE_UNTIL'));
  return from < until && until - from <= GROUP_STAFF_LIVE_MAX_WINDOW_MS ? { from: from, until: until } : null;
}

/** 時刻が有効なスタッフ通知窓の中か（FROM <= 時刻 <= UNTIL）。 */
function staffLiveWindowContains_(time) {
  var w = staffLiveNotificationWindow_();
  return !!w && Number.isFinite(time) && w.from <= time && time <= w.until;
}

/** 発生時刻を含む、有効なスタッフ通知窓の UTC 期限。 */
function staffLiveNotificationDeadline_(occurredAt) {
  var w = staffLiveNotificationWindow_();
  return w && w.from <= occurredAt && occurredAt <= w.until ? w.until : NaN;
}

/** BACK のワーカーは JSON の outcome を読み取り、同じ配信・試行行に反映する。 */
function handleGroupNotification_(req, receivedAt) {
  var live = getProp_('GROUP_NOTIFICATION_LIVE') === 'ON';
  var test = getProp_('GROUP_NOTIFICATION_TEST') === 'ON';
  var testBuild = typeof groupNotificationTestRoute_ === 'function';
  if (live && (test || testBuild)) return { outcome: 'FAILED', error: 'GROUP_CONFIGURATION_INVALID' };
  var enabled = live || (test && testBuild);
  var disabled = { outcome: 'FAILED', error: 'GROUP_DELIVERY_DISABLED' };
  if (!Number.isSafeInteger(req.ts) || !isFreshTimestamp_(req.ts) ||
      typeof req.payload !== 'string' || req.payload.length > 16000) {
    return enabled ? { outcome: 'FAILED', error: 'GROUP_REQUEST_UNAUTHORIZED' } : disabled;
  }
  var p;
  try { p = JSON.parse(req.payload); } catch (e) {
    return enabled ? { outcome: 'FAILED', error: 'GROUP_EVENT_INVALID' } : disabled;
  }

  var staffLive = hasStaffLiveIdentifier_(p);
  var s = p && p.safeSnapshot;
  var occurredAt = groupUtcTime_(p && p.occurredAt);
  if (!staffLive) {
    if (!enabled) return disabled;
    if (!validGroupNotification_(p, occurredAt) || p.test !== undefined ||
        (p.routingPolicyVersion !== undefined &&
          (!Number.isSafeInteger(p.routingPolicyVersion) || p.routingPolicyVersion < 0))) {
      return { outcome: 'FAILED', error: 'GROUP_EVENT_INVALID' };
    }
    if ((s.test !== undefined && typeof s.test !== 'boolean') || (live && s.test === true) ||
        (p.routingPolicyVersion !== undefined && p.routingPolicyVersion !== (live ? 2 : 5))) {
      return { outcome: 'FAILED', error: 'GROUP_ROUTE_UNAVAILABLE' };
    }
  }
  var secret = getProp_(PROP_KEYS.RESERVATION_WEBHOOK_SECRET);
  if (!secret || !safeEqual_(hmacHex_('group_notification.v1.' + req.ts + '.' + req.payload, secret), req.sig)) {
    return { outcome: 'FAILED', error: 'GROUP_REQUEST_UNAUTHORIZED' };
  }

  var staffNotPermitted = { outcome: 'FAILED', error: 'STAFF_LIVE_NOT_PERMITTED' };
  var staffDeadline;
  if (staffLive) {
    if (!live || testBuild || p.test !== undefined || p.staffLive !== undefined ||
        !s || s.staffLive !== true || s.test !== true ||
        p.routingPolicyVersion !== GROUP_STAFF_LIVE_POLICY || p.recipientKey !== GROUP_STAFF_LIVE_RECIPIENT ||
        (p.type !== 'REQUEST_RECEIVED' && p.type !== 'REQUEST_APPROVED')) return staffNotPermitted;
    if (!Number.isFinite(occurredAt)) return staffNotPermitted;
    staffDeadline = staffLiveNotificationDeadline_(occurredAt);
    if (!(receivedAt <= staffDeadline) || !staffLiveWindowContains_(receivedAt) ||
        receivedAt - occurredAt >= GROUP_STAFF_LIVE_MAX_AGE_MS) return staffNotPermitted;
    if (!validGroupNotification_(p, occurredAt) || occurredAt - receivedAt > APP.MAX_CLOCK_SKEW_MS) {
      return { outcome: 'FAILED', error: 'GROUP_EVENT_INVALID' };
    }
    if (!RESERVATION_ID_V2_PATTERN.test(s.number)) return staffNotPermitted;
  }

  var testGroupId = getProp_('GROUP_NOTIFICATION_TEST_GROUP_ID');
  var routes = groupNotificationRoutes_(testGroupId, test);
  var adminBase = groupNotificationAdminBase_();
  var token = getProp_(PROP_KEYS.CHANNEL_ACCESS_TOKEN);
  if (!routes || !adminBase || !token) return { outcome: 'FAILED', error: 'GROUP_CONFIGURATION_INVALID' };
  var routeKey = staffLive ? GROUP_STAFF_LIVE_OPERATIONS_KEY : p.recipientKey;
  var route = test ? groupNotificationTestRoute_(p, adminBase, testGroupId) :
    Object.prototype.hasOwnProperty.call(routes, routeKey) ? routes[routeKey] : null;
  if (!route || !route.enabled || route.events.indexOf(p.type) === -1 ||
      (staffLive && !adminBase.endsWith('/admin/reservations')) ||
      p.routeVersion !== groupNotificationRouteVersion_(route.groupId, adminBase) ||
      !route.scopes.some(function (scope) {
        return Object.keys(scope).every(function (field) { return scope[field] === s[field]; });
      })) return { outcome: 'FAILED', error: 'GROUP_ROUTE_UNAVAILABLE' };

  var canSend = function () {
    // 処理開始時の期限と、LINE の retry key 保持期間も超えない。
    var now = Date.now();
    var currentDeadline = staffLiveNotificationDeadline_(occurredAt);
    return now <= Math.min(staffDeadline, currentDeadline) && staffLiveWindowContains_(now) &&
      now - occurredAt < GROUP_STAFF_LIVE_MAX_AGE_MS;
  };

  try {
    if (test && !groupNotificationTestChannelReady_(token, false)) {
      return { outcome: 'FAILED', error: 'GROUP_CONFIGURATION_INVALID' };
    }
    var retryKey = staffLive
      ? deterministicUuid_(JSON.stringify([GROUP_STAFF_LIVE_RETRY_NAMESPACE, p.eventId, p.reservationId, p.type]))
      : p.retryKey;
    var message = renderGroupNotification_(p, adminBase, test, staffLive);
    var send = function () {
      var sent = pushMessage_(route.groupId, message, retryKey, true, token, staffLive ? canSend : undefined);
      if (sent === null) return staffNotPermitted;
      return { outcome: 'ACCEPTED', httpStatus: sent.status, requestId: sent.requestId, acceptedId: sent.acceptedId };
    };
    return staffLive ? withLock_(send) : send();
  } catch (e) {
    if (!(e instanceof LineApiError)) {
      if (staffLive && !canSend()) return staffNotPermitted;
      return { outcome: 'RETRY', error: 'GROUP_TRANSPORT_ERROR' };
    }
    var meta = { requestId: e.requestId || null };
    if (e.status) meta.httpStatus = e.status;
    if (e.status === 409) return Object.assign(meta, { outcome: 'UNKNOWN', error: 'LINE_CONFLICT_UNVERIFIED' });
    if (groupLineQuotaExceeded_(e)) {
      return Object.assign(meta, { outcome: 'FAILED', error: 'LINE_QUOTA' });
    }
    Object.assign(meta, {
      outcome: e.retryable ? 'RETRY' : 'FAILED',
      error: e.network ? 'LINE_NETWORK_ERROR' : e.status === 429 ? 'LINE_RATE_LIMIT' : 'LINE_HTTP_' + e.status
    });
    if (e.retryAfterMs != null) meta.delayMs = e.retryAfterMs;
    return meta;
  }
}

function groupLineQuotaExceeded_(error) {
  return error instanceof LineApiError && error.status === 429 && /monthly|quota|target limit|message limit/i.test(error.body);
}

/** テスト専用 GAS のエディタから、管理者が合成予約を専用グループに送る。 */
function runGroupNotificationTest_(token) {
  var groupId = getProp_('GROUP_NOTIFICATION_TEST_GROUP_ID');
  var runId = getProp_('GROUP_NOTIFICATION_TEST_RUN_ID');
  var type = getProp_('GROUP_NOTIFICATION_TEST_EVENT_TYPE') || 'REQUEST_RECEIVED';
  var tokenVersion = groupTestTokenVersion_(token);
  if (!groupTestTargetAllowed_(groupId, tokenVersion, token) || !GROUP_ROUTE_KEY_PATTERN.test(runId)) {
    throw new Error('テスト専用 GAS のグループと実行 ID を確認してください。');
  }
  var event = {
    type: type,
    reservationId: 'ctest00000000000000000000',
    safeSnapshot: { number: 'TEST-000001', plan: 'テスト周遊', region: '東京',
      flightAt: '2030-01-01T09:00:00.000Z', passengers: 2, total: '98000', options: ['テストオプション'] }
  };
  var eventKey = 'group-notification-test:' + runId;
  var eventId = eventKey;
  switch (type) {
    case 'REQUEST_RECEIVED':
    case 'REQUEST_APPROVED':
      break;
    case 'FLIGHT_REMINDER':
      eventId = deterministicUuid_(eventKey);
      break;
    case 'RESERVATION_CHANGE_REQUESTED':
      event.safeSnapshot.paymentAmount = '13000';
      break;
    case 'RESERVATION_CANCELLED':
    case 'FLIGHT_CANCELLED':
      event.safeSnapshot.refund = type === 'RESERVATION_CANCELLED' ? '98000' : '40000';
      event.safeSnapshot.refundType = type === 'RESERVATION_CANCELLED' ? '全額' : '一部';
      break;
    default:
      throw new Error('テスト通知のイベント種別を確認してください。');
  }
  var result = queueAndSend_({
    eventKey: eventKey,
    eventId: eventId,
    type: event.type,
    reservationId: event.reservationId,
    userId: groupId,
    groupTest: tokenVersion,
    messages: [{ type: 'text', text: renderGroupNotification_(event, '', true) }]
  });
  console.log(JSON.stringify(result));
  return result;
}

function groupTestTokenVersion_(token) {
  return token ? deterministicUuid_('group-notification-test-token:' + token) : '';
}

function groupTestTargetAllowed_(groupId, tokenVersion, token) {
  return getProp_('GROUP_NOTIFICATION_TEST') === 'ON' && getProp_('GROUP_NOTIFICATION_LIVE') !== 'ON' &&
    !!token && GROUP_LINE_ID_PATTERN.test(groupId) &&
    getProp_('GROUP_NOTIFICATION_TEST_GROUP_ID') === groupId && !!groupNotificationRoutes_(groupId, true) &&
    tokenVersion === groupTestTokenVersion_(token);
}
