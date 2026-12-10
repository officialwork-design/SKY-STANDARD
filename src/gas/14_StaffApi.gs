/** WEB サーバーからの署名付き問い合わせ API。権限とスタッフの有効性は WEB が確認する。 */
function handleStaffApi_(req) {
  var chat = req.kind === 'chat_api';
  var base = { kind: req.kind, v: 1, requestId: null };
  var secret = getProp_(chat ? PROP_KEYS.CHAT_API_SECRET : PROP_KEYS.GAS_OPERATOR_API_SECRET);
  if (!secret) return Object.assign(base, staffError_('not_configured'));
  if (typeof req.body !== 'string' || req.body.length > (chat ? 16384 : 8192)) {
    return Object.assign(base, staffError_('bad_request'));
  }
  if (typeof req.ts !== 'number' || !Number.isSafeInteger(req.ts) || !isFreshTimestamp_(req.ts) ||
      typeof req.sig !== 'string' || !safeEqual_(hmacBase64_(req.ts + '.' + req.body, secret), req.sig)) {
    return Object.assign(base, staffError_('unauthorized'));
  }
  var args;
  try { args = JSON.parse(req.body); } catch (e) { return Object.assign(base, staffError_('bad_request')); }
  if (!args || args.v !== 1 || args.kind !== req.kind || typeof args.requestId !== 'string' ||
      !/^req_[0-9a-f]{32}$/i.test(args.requestId) || typeof args.op !== 'string' || args.op.length > 32) {
    return Object.assign(base, staffError_('bad_request'));
  }
  base.requestId = args.requestId;
  base.op = args.op;
  var list = chat && (args.op === 'list_conversations' || args.op === 'list_inquiries');
  if ((chat && !staffActorId_(args.actor)) || ((!list || args.lineUserId !== undefined) && !staffUserId_(args.lineUserId))) {
    return Object.assign(base, staffError_('bad_request'));
  }
  try {
    var result = chat ? staffChatApi_(args) : withStaffLock_(function () { return staffOperatorApi_(args); });
    return Object.assign(base, result);
  } catch (e) {
    // 署名・本文・宛先・外部サービスの応答をログに含めない。
    logWarn_('staff_api.operation_failed', { kind: req.kind });
    return Object.assign(base, staffError_('internal_error', true));
  }
}

function staffError_(code, retryable) {
  return { ok: false, error: code, retryable: retryable === true };
}

function staffActorId_(id) {
  return typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,64}$/.test(id);
}

function staffUserId_(id) {
  return typeof id === 'string' && /^U[0-9a-f]{32}$/i.test(id);
}

function staffLineMessageId_(message) {
  var id = message && message.id;
  return typeof id === 'string' && /^\d{1,32}$/.test(id) ? id : '';
}

function staffIso_(value) {
  var date = typeof value === 'number' && isFinite(value) ? new Date(value) : parseEventTime_(value);
  return date && !isNaN(date.getTime()) ? date.toISOString() : null;
}

function staffToken_(data) {
  return 'st_' + deterministicUuid_(JSON.stringify(data)).replace(/-/g, '').slice(0, 18);
}

// Flush Sheets before releasing the lock so the next execution sees the committed change.
function withStaffLock_(fn) {
  return withLock_(function () {
    try { return fn(); } finally { SpreadsheetApp.flush(); }
  }, 5000);
}

/** シート優先。旧形式の停止と保存失敗時の停止も既存の判定と同じ扱いにする。 */
function staffOperatorSnapshot_(userId, rows, degraded) {
  var property = getOperatorState_(userId);
  var st = property || {};
  var decision = decideAutoReply_(rows);
  var row = decision.row;
  var legacyRow = !row && st.id && rows.find(function (item) { return item['受付ID'] === st.id; });
  var fallback = degraded || (!row && st.id && !legacyRow);
  var enabled = decision.enabled;
  if (fallback) enabled = !property;
  else if (legacyRow && parseAutoReplyFlag_(legacyRow[OPERATOR.COL]) === null) {
    row = legacyRow;
    enabled = OPERATOR.DONE_VALUES.indexOf(String(row['対応状況'] || '').trim()) !== -1;
  }
  var state = {
    lineUserId: userId, mode: enabled ? 'auto' : 'operator', autoReplyEnabled: enabled,
    source: fallback ? 'property_fallback' : row ? 'sheet' : 'default', degraded: !!fallback,
    inquiryId: row ? String(row['受付ID']) : (fallback && st.id || null),
    since: enabled ? null : staffIso_(st.since),
    suppressedCount: enabled ? 0 : Math.max(0, Math.floor(Number(st.n) || 0)),
    lastSuppressedAt: enabled ? null : staffIso_(st.last),
    invalidFlagRows: decision.invalid.length
  };
  var revision = rows.length ? rows.slice().sort(inquiryRowOrder_)[0]['自動返信版'] : null;
  state.stateToken = staffToken_([userId, state.mode, state.source, state.inquiryId, revision || null,
    rows.map(function (item) { return [item['受付ID'], item['受付日時'], item[OPERATOR.COL]]; })]);
  return state;
}

function staffOperatorApi_(args) {
  if (args.op !== 'get' && (args.op !== 'set' || !staffActorId_(args.actor) ||
      ['auto', 'operator'].indexOf(args.mode) < 0 || typeof args.ifStateToken !== 'string' ||
      !/^st_[a-f0-9]{18}$/.test(args.ifStateToken) ||
      (args.reason !== undefined && (typeof args.reason !== 'string' || args.reason.length > 200)))) {
    return staffError_('bad_request');
  }
  var rows;
  try { rows = inquiryRowsOfUser_(args.lineUserId); }
  catch (e) {
    var fallback = staffOperatorSnapshot_(args.lineUserId, [], true);
    if (args.op === 'get') return { ok: true, result: 'ok', state: fallback };
    return Object.assign(staffError_('state_unavailable', true), { state: fallback });
  }
  var state = staffOperatorSnapshot_(args.lineUserId, rows);
  if (args.op === 'get') return { ok: true, result: 'ok', state: state };
  if (args.ifStateToken !== state.stateToken) return Object.assign(staffError_('conflict'), { state: state });
  if (args.mode === state.mode) return { ok: true, result: 'unchanged', state: state };
  if (staffActiveSend_(readStaffEvents_(), args.lineUserId)) {
    return Object.assign(staffError_('conflict'), { state: state });
  }
  var row = rows.slice().sort(inquiryRowOrder_)[0];
  if (!row && args.mode === 'operator') return staffError_('conversation_not_found');
  if (row) {
    var patch = { '自動返信版': Utilities.getUuid() };
    patch[OPERATOR.COL] = args.mode === 'auto';
    updateRow_(SHEETS.INQUIRIES, row.__row, patch);
    SpreadsheetApp.flush();
    row[OPERATOR.COL] = patch[OPERATOR.COL];
    row['自動返信版'] = patch['自動返信版'];
    try { syncOperatorState_(args.lineUserId, decideAutoReply_(rows), getOperatorState_(args.lineUserId)); }
    catch (e) { logWarn_('operator.state_save_failed', {}); }
  } else {
    releaseOperatorMode_(args.lineUserId, 'staff_api');
  }
  return { ok: true, result: 'changed', state: staffOperatorSnapshot_(args.lineUserId, rows) };
}
