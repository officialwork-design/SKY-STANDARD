/**
 * 12_Operator.gs
 * 有人オペレーター対応と、顧客ごとの自動返信の有効／停止（「問い合わせ管理」の「自動返信有効」列）。
 *
 * ■ 自動返信有効（TRUE / FALSE）
 *   TRUE  : Bot の自動返信を行う
 *   FALSE : その顧客への Bot の自動返信をすべて停止する（担当者は LINE Official Account Manager のチャットから返信）
 *   空欄  : 指定なし（判定に使わない）。既存の問い合わせ行は空欄のまま変更しない
 *   新しく作る問い合わせ行は、すべて有人対応への引き継ぎ（handoffToOperator_）のため FALSE を書き込む。
 *
 * ■ 同じ顧客に複数の問い合わせがある場合の優先順位
 *   その顧客（LINEユーザーID）の行のうち、自動返信有効が TRUE / FALSE の行だけを対象に、
 *     1. 受付日時が新しい行
 *     2. 受付日時が同じ・読めない場合は、シート上で下にある行
 *   を優先し、最も優先される1行（＝判定行）の値で決める。対象の行がなければ TRUE（既定）。
 *   TRUE / FALSE 以外の値（入力ミス）の行は判定に使わず、管理メニューの状況確認で【要確認】として表示する。
 *   → 再開するときは判定行（通常は最新の「オペレーター相談」の行）を TRUE にする。
 *     古い行だけを FALSE にしても、より新しい行に TRUE があれば停止しない（状況確認で表示する）。
 *
 * ■ スクリプトプロパティとの整合
 *   正本はシート。スクリプトプロパティ OPERATOR_MODE:<LINEユーザーID> は「停止中」であることの内部記録
 *   （判定行の受付ID・開始時刻・停止した件数）で、シートから導く。イベントを受信するたびに判定し、
 *     シート FALSE ／ プロパティなし → プロパティを作成（シートで手動停止した場合）
 *     シート TRUE  ／ プロパティあり → プロパティを削除（シートで手動再開した場合）
 *     シート FALSE ／ 判定行が変わった → プロパティの受付IDを更新
 *   のようにプロパティをシートに合わせる。管理メニュー「自動返信の状態を同期」で全顧客をまとめて合わせることもできる。
 *   例外：シートを読めない場合のみプロパティで判断する（プロパティあり＝停止。安全側）。
 *   旧版（対応状況「対応完了」で再開していた版）で作られたプロパティは、自動返信有効が空欄なら
 *   対応状況から TRUE / FALSE を一度だけ書き込んで移行する。
 *
 * ■ 安全性（GAS単体受信＝署名未検証の前提）
 *   - 停止の開始（オペレーターに相談）：先に応答し、LINE が応答を受理した（本物の応答トークン）場合のみ。
 *   - 再開：Webhook からは不可。シートを TRUE にするか、管理メニュー（ADMIN_USERS 確認あり）のみ。
 *   - 停止中のイベントは返信しないため真偽を確認できない。本文の保存・通知はせず、件数と最終受信時刻のみ記録する。
 */

var OPERATOR = {
  PROP_PREFIX: 'OPERATOR_MODE:',
  CATEGORY_LABEL: 'オペレーター相談',
  /** 管理画面（有人対応状態 API）から有人対応に切り替えたときの「種別」 */
  WEB_CATEGORY_LABEL: '有人対応（管理画面）',
  /** 対応状況の選択肢（記録用。自動返信の有効／停止は「自動返信有効」列だけで決まる） */
  STATUSES: ['未対応', '対応中', 'お客様回答待ち', '見積・社内確認中', '完了', 'キャンセル・取下げ'],
  /** 旧版の移行で「対応済み」とみなす値（旧版は「対応完了」を使っていた） */
  DONE_VALUES: ['完了', '対応完了'],
  COL: '自動返信有効',
  FLAG_VALUES: ['TRUE', 'FALSE'],
  NOTE_ACTIVE: 'オペレーター対応（自動返信有効=FALSE）'
};

/**
 * 「オペレーターに相談」を選んだときの案内（相談内容の入力を促す）。
 * 通知テンプレート OPERATOR_START が ON ならその本文を使う（OFF・未登録のときはこの予備の文面）。
 * 受付IDは相談内容を受け付けたとき（受付完了の返信）に発行する。
 */
var DEFAULT_OPERATOR_PROMPT_TEXT = '💬 担当スタッフへおつなぎいたします。\n' +
  'ご相談内容を、このトークに1通のメッセージでお送りくださいませ。';

function operatorPromptText_(reservationId) {
  var body = getTemplate_('OPERATOR_START') || DEFAULT_OPERATOR_PROMPT_TEXT;
  body = renderTemplate_(body.replace(/\n*.*\{\{\s*受付ID\s*\}\}.*/g, ''), {}); // 受付IDは受付完了の返信で案内する
  return reservationId ? body + '\n🔖 対象の予約ID：' + reservationId : body;
}

/* ---------- 自動返信有効（シート）の判定 ---------- */

/**
 * セル値 → true / false / null（空欄） / undefined（TRUE・FALSE 以外＝入力ミス）
 * チェックボックス・TRUE/FALSE の自動変換（boolean）と文字列の両方を受け付ける。
 */
function parseAutoReplyFlag_(v) {
  if (v === true || v === false) return v;
  var s = v == null ? '' : String(v).trim().toUpperCase();
  if (s === '') return null;
  if (s === 'TRUE') return true;
  if (s === 'FALSE') return false;
  return undefined;
}

/** 行の新しさ（受付日時 → シート上の位置） */
function inquiryRowOrder_(a, b) {
  var ta = parseEventTime_(a['受付日時']), tb = parseEventTime_(b['受付日時']);
  var va = ta ? ta.getTime() : 0, vb = tb ? tb.getTime() : 0;
  if (va !== vb) return vb - va;
  return (b.__row || 0) - (a.__row || 0);
}

/**
 * 顧客ごとの自動返信設定を判定する。
 * @param {Object[]} rows その顧客の問い合わせ行（readRows_ の結果を LINEユーザーID で絞ったもの）
 * @return {{enabled:boolean, row:Object|null, overridden:Object[], invalid:Object[]}}
 *   row=判定行（null なら既定 TRUE）、overridden=判定行より古く値が異なる行、invalid=TRUE/FALSE 以外の行
 */
function decideAutoReply_(rows) {
  var sorted = rows.slice().sort(inquiryRowOrder_);
  var decided = null, overridden = [], invalid = [];
  sorted.forEach(function (r) {
    var f = parseAutoReplyFlag_(r[OPERATOR.COL]);
    if (f === undefined) { invalid.push(r); return; }
    if (f === null) return;
    if (!decided) decided = { row: r, enabled: f };
    else if (f !== decided.enabled) overridden.push(r);
  });
  return { enabled: decided ? decided.enabled : true, row: decided ? decided.row : null, overridden: overridden, invalid: invalid };
}

/** 問い合わせ管理を顧客ごとにまとめる { userId: rows[] } */
function inquiryRowsByUser_() {
  var map = {};
  readRows_(SHEETS.INQUIRIES).forEach(function (r) {
    var u = String(r['LINEユーザーID'] || '').trim();
    if (!u) return;
    (map[u] = map[u] || []).push(r);
  });
  return map;
}

function inquiryRowsOfUser_(userId) {
  return readRows_(SHEETS.INQUIRIES).filter(function (r) { return String(r['LINEユーザーID'] || '').trim() === userId; });
}

/* ---------- スクリプトプロパティ（停止中の内部記録） ---------- */

function operatorPropKey_(userId) {
  return OPERATOR.PROP_PREFIX + userId;
}

function getOperatorState_(userId) {
  if (!userId) return null;
  var raw = PropertiesService.getScriptProperties().getProperty(operatorPropKey_(userId));
  if (!raw) return null;
  try {
    var s = JSON.parse(raw);
    return s && typeof s === 'object' ? s : { id: '' };
  } catch (e) {
    return { id: '' }; // 壊れた値でも停止中として扱う（安全側）
  }
}

function setOperatorState_(userId, state) {
  PropertiesService.getScriptProperties().setProperty(operatorPropKey_(userId), JSON.stringify(state));
}

/** 停止中として記録されている全顧客 [{userId, state}] */
function listOperatorStates_() {
  var all = PropertiesService.getScriptProperties().getProperties() || {};
  return Object.keys(all).filter(function (k) { return k.indexOf(OPERATOR.PROP_PREFIX) === 0; }).map(function (k) {
    var st;
    try { st = JSON.parse(all[k]) || {}; } catch (e) { st = {}; }
    return { userId: k.substring(OPERATOR.PROP_PREFIX.length), state: st };
  });
}

function releaseOperatorMode_(userId, reason) {
  PropertiesService.getScriptProperties().deleteProperty(operatorPropKey_(userId));
  logInfo_('operator.released', { userId: userId, reason: reason });
}

/**
 * 旧版のプロパティの移行：自動返信有効が空欄なら、対応状況から値を書き込む（対応完了→TRUE、それ以外→FALSE）。
 * @return {boolean} 書き込んだか
 */
function migrateLegacyOperatorRow_(rows, st) {
  if (!st || !st.id) return false;
  var row = rows.filter(function (r) { return String(r['受付ID']) === String(st.id); })[0];
  if (!row || parseAutoReplyFlag_(row[OPERATOR.COL]) !== null) return false;
  var done = OPERATOR.DONE_VALUES.indexOf(String(row['対応状況'] || '').trim()) !== -1;
  updateRow_(SHEETS.INQUIRIES, row.__row, (function (p) { p[OPERATOR.COL] = done; return p; })({}));
  row[OPERATOR.COL] = done;
  logInfo_('operator.legacy_migrated', { id: st.id, enabled: done });
  return true;
}

/**
 * シートの判定結果にプロパティを合わせる。
 * @return {string} 実施内容（'' / 'created' / 'updated' / 'released'）
 */
function syncOperatorState_(userId, decision, st) {
  if (!decision.enabled) {
    var id = String(decision.row && decision.row['受付ID'] || '');
    if (!st) {
      setOperatorState_(userId, { id: id, since: Date.now(), n: 0, by: 'sheet' });
      logInfo_('operator.stopped_by_sheet', { id: id, userId: userId });
      return 'created';
    }
    if (String(st.id || '') !== id) {
      st.id = id;
      setOperatorState_(userId, st);
      return 'updated';
    }
    return '';
  }
  if (st) {
    releaseOperatorMode_(userId, decision.row ? 'sheet_true' : 'sheet_no_setting');
    return 'released';
  }
  return '';
}

/**
 * 自動返信を止める顧客か（true=自動返信しない）。シートを正本として判定し、プロパティを合わせる。
 * シートを読めない場合はプロパティで判断する（プロパティあり＝停止）。
 */
function isOperatorMode_(userId) {
  var st = getOperatorState_(userId);
  var rows;
  try {
    rows = inquiryRowsOfUser_(userId);
  } catch (e) {
    logError_('operator.status_check_failed', e, { id: st && st.id });
    return !!st;
  }
  var decision = decideAutoReply_(rows);
  if (!decision.row && st) {
    try {
      if (migrateLegacyOperatorRow_(rows, st)) decision = decideAutoReply_(rows);
    } catch (e) { logError_('operator.migrate_failed', e, { id: st.id }); }
    if (!decision.row && st.id && !rows.some(function (r) { return String(r['受付ID']) === String(st.id); })) {
      // 受付返信後に行の保存に失敗した等で、停止の根拠となる行がない。自動では再開しない（管理メニューで解除）
      logWarn_('operator.inquiry_row_missing', { id: st.id, userId: userId });
      return true;
    }
  }
  try { syncOperatorState_(userId, decision, st); } catch (e) { logError_('operator.state_save_failed', e, { id: st && st.id }); }
  return !decision.enabled;
}

/**
 * 自動返信停止中のイベント。返信は一切しない。
 * 記録は件数・最終受信時刻・ログのみ（本文は担当者が LINE のチャット画面で確認する）。
 */
function handleOperatorModeEvent_(ev, userId) {
  var st = getOperatorState_(userId) || {};
  if (ev.type === 'message' || ev.type === 'postback') {
    st.n = (Number(st.n) || 0) + 1;
    st.last = Date.now();
    try { setOperatorState_(userId, st); } catch (e) { logError_('operator.state_save_failed', e, { id: st.id }); }
  }
  if (ev.type === 'follow') {
    // ブロック解除・再追加。返信しないため、未検証イベントはプロフィール API で友だちであることを確認してから反映
    if (isVerifiedEvent_() || checkFriendship_(userId) === 'friend') {
      try { registerCustomer_(userId); } catch (e) { logError_('customer.register_failed', e); }
    }
  }
  logInfo_('operator.auto_reply_suppressed', { type: ev.type, id: st.id, userId: userId, verified: isVerifiedEvent_() });
  // 設定（自動返信有効=FALSE）による意図的な停止。障害ではないため CONFIG_WARNING として記録する
  // （LINE操作ログには毎回、エラーログには同じ顧客・同じ受付IDにつき6時間に1件）
  traceStage_('自動返信の停止中（自動返信有効=FALSE）', OPLOG.RESULT.STOPPED, CAUSE.AUTO_REPLY_DISABLED);
  if (ev.type === 'message' || ev.type === 'postback') {
    logIncident_(LOG_LEVEL.CONFIG_WARNING, 'operator.auto_reply_suppressed',
      '「問い合わせ管理」の自動返信有効が FALSE のため、この顧客には自動返信していません' + (st.id ? '（判定行の受付ID ' + st.id + '）' : '') +
      '。有人対応が終わったら、その行の自動返信有効を TRUE に戻してください。',
      { cause: CAUSE.AUTO_REPLY_DISABLED, settingKeys: ['問い合わせ管理:' + OPERATOR.COL], result: '設定により停止',
        dedupKey: hashForLog_(userId) + '|' + String(st.id || ''), detail: { id: st.id || '' }, functionName: 'handleOperatorModeEvent_' });
  }
}

/* ---------- 共通：問い合わせの受付と有人対応への引き継ぎ ---------- */

/**
 * すべての有人対応（チャーター見積・その他のお問い合わせ・オペレーターに相談・担当者に送る）の共通処理。
 *   1. 同じ Webhook イベントで受付済みなら、同じ受付IDを案内して終了（受付IDを重複発行しない）
 *   2. 受付IDを発行
 *   3. 受付完了を1回だけ返信（未検証イベントは返信が LINE に受理された場合のみ次へ進む）
 *   4.「問い合わせ管理」に保存（対応状況=未対応、自動返信有効=FALSE、LINEイベントID）
 *   5. 入力待ちを終了し、自動返信の停止を記録（スクリプトプロパティ）
 *   6. 運営に通知（既存の通知先。新しい通知の仕組みは追加しない）
 * 以降は担当者が LINE Official Account Manager のチャットで返信し、完了時に自動返信有効を TRUE に戻す。
 * @param {{category:string, content:string, important?:boolean, note?:string, ack:string}} o
 * @return {string|null} 受付ID
 */
function handoffToOperator_(ev, userId, o) {
  if (!userId) return replyMessage_(ev.replyToken, buildInquiryCategoryMessage_());
  var eventId = String(ev.webhookEventId || '');
  var reserved = reserveInquiryIdForEvent_(eventId);
  var id = reserved.id;
  if (reserved.dup) {
    // 同じイベントは受付済み：同じ受付IDを案内するだけ（保存・停止・通知はしない）
    logInfo_('operator.duplicate_event', { id: id });
    replyMessage_(ev.replyToken, inquiryReceivedText_(id, o.ack));
    return id;
  }
  traceStage_('問い合わせの受付（' + String(o.category || '').substring(0, 20) + '）', OPLOG.RESULT.STARTED, '');
  var text = inquiryReceivedText_(id, o.ack);
  var replyError = null;
  try {
    replyMessage_(ev.replyToken, text);
  } catch (e) {
    if (!isVerifiedEvent_()) throw e; // 未検証：応答が拒否された＝偽装の可能性。何も記録しない
    replyError = e;
  }
  if (!__replySent && !isVerifiedEvent_()) {
    logWarn_('operator.unverified_no_reply', {});
    return null;
  }
  clearConversationStates_(userId);

  var profile = getProfile_(userId) || {};
  var name = profile.displayName ? String(profile.displayName).substring(0, 50) : '';
  var saved = true, already = false;
  try {
    withLock_(function () {
      if (eventId && findInquiryByEventId_(eventId)) { already = true; return; } // 同時実行で先に保存された
      var row = {
        '受付ID': id, 'LINEユーザーID': userId, '受付日時': nowString_(), '種別': o.category,
        '内容': String(o.content || '').substring(0, 5000), '対応状況': '未対応', '担当者': '', '回答日時': '',
        '備考': [OPERATOR.NOTE_ACTIVE, o.important ? '重要' : '', o.note || '', name ? 'LINE表示名：' + name : '',
          isVerifiedEvent_() ? '' : 'GAS単体受信（応答トークン確認済み・署名未検証）'].filter(String).join(' / '),
        'LINEイベントID': eventId
      };
      row[OPERATOR.COL] = false;
      appendRow_(SHEETS.INQUIRIES, row);
    });
  } catch (e) {
    saved = false;
    logError_('operator.save_failed', e, { id: id }, { cause: CAUSE.INQUIRY_FAILED, result: '保存失敗（受付は返信済み）' });
    traceStage_('問い合わせ管理への保存', OPLOG.RESULT.ERROR, CAUSE.INQUIRY_FAILED);
  }
  if (already) return id;
  // 保存に失敗しても停止は記録する（利用者には受付完了を返信済みのため）。
  // シートに行がない間は自動では再開しない。管理メニューから解除できる。
  setOperatorState_(userId, { id: id, since: Date.now(), n: 0, by: 'handoff' });
  logInfo_('operator.started', { id: id, category: o.category, userId: userId, verified: isVerifiedEvent_() });

  var sent = notifyInquiry_(id, { label: o.category, important: !!o.important },
    o.content + (saved ? '' : '\n\n【要対応】問い合わせ管理への保存に失敗しました。手動で行を追加するか、管理メニューから自動返信を再開してください。'));
  if (!sent) {
    logError_('operator.notify_failed', new Error('問い合わせを運営に通知できませんでした（ADMIN_NOTIFY_TARGET / ADMIN_EMAIL を確認）'), { id: id },
      { cause: CAUSE.NOTIFY_FAILED, settingKeys: ['ADMIN_NOTIFY_TARGET', 'ADMIN_EMAIL'], result: '通知なし（受付・保存は完了）' });
    traceStage_('運営への通知', OPLOG.RESULT.ERROR, CAUSE.NOTIFY_FAILED);
  }
  if (replyError) {
    // 署名検証済みイベントで応答に失敗した場合はプッシュで知らせる（受付済みのため再処理させない）
    logError_('operator.reply_failed', replyError, { id: id });
    __replySent = true;
    try { pushMessage_(userId, text, deterministicUuid_('op-ack:' + id)); }
    catch (e2) { logError_('operator.ack_push_failed', e2, { id: id }); }
  }
  return id;
}

/** 同じ Webhook イベントで受け付けた問い合わせの受付ID（なければ null） */
function findInquiryByEventId_(eventId) {
  if (!eventId) return null;
  var row = findRow_(SHEETS.INQUIRIES, 'LINEイベントID', eventId);
  return row ? String(row['受付ID']) : null;
}

/* ---------- 管理（adminRun から呼ぶ。ADMIN_USERS 確認済み） ---------- */

function formatElapsed_(ms) {
  var h = Math.floor(ms / 3600000);
  return h >= 24 ? Math.floor(h / 24) + '日' + (h % 24) + '時間' : h + '時間' + Math.floor((ms % 3600000) / 60000) + '分';
}

/**
 * 全顧客の判定結果とプロパティを突き合わせる。
 * @return {{stopped:Object[], mismatch:Object[], orphan:Object[], invalid:Object[], overridden:Object[]}}
 */
function collectAutoReplyReport_() {
  var byUser = inquiryRowsByUser_();
  var states = {};
  listOperatorStates_().forEach(function (x) { states[x.userId] = x.state; });
  var rep = { stopped: [], mismatch: [], orphan: [], invalid: [], overridden: [] };
  Object.keys(byUser).forEach(function (u) {
    var d = decideAutoReply_(byUser[u]);
    var st = states[u] || null;
    d.invalid.forEach(function (r) { rep.invalid.push(r); });
    if (d.row) d.overridden.forEach(function (r) { rep.overridden.push({ row: r, by: d.row }); });
    if (!d.row && st) {
      var hasRow = byUser[u].some(function (r) { return String(r['受付ID']) === String(st.id); });
      if (hasRow) rep.mismatch.push({ userId: u, decision: d, state: st, legacy: true });
      else rep.orphan.push({ userId: u, state: st });
      delete states[u];
      return;
    }
    if (!d.enabled) rep.stopped.push({ userId: u, decision: d, state: st });
    var inSync = d.enabled ? !st : (st && String(st.id || '') === String(d.row['受付ID']));
    if (!inSync) rep.mismatch.push({ userId: u, decision: d, state: st });
    delete states[u];
  });
  Object.keys(states).forEach(function (u) { rep.orphan.push({ userId: u, state: states[u] }); });
  return rep;
}

/** 自動返信の状況（読み取りのみ。プロパティは変更しない）。LINEユーザーIDは表示しない */
function adminOperatorStatus_() {
  var rep = collectAutoReplyReport_();
  var now = Date.now();
  var lines = [];
  lines.push('自動返信を停止中（自動返信有効=FALSE）：' + rep.stopped.length + ' 名');
  rep.stopped.forEach(function (x) {
    var r = x.decision.row, st = x.state || {};
    lines.push('・' + r['受付ID'] + '（' + (r['種別'] || '-') + '）／対応状況：' + (String(r['対応状況'] || '').trim() || '（空欄）') +
      '／担当者：' + (r['担当者'] || '未設定') +
      '\n    ' + (st.since ? '停止から ' + formatElapsed_(now - Number(st.since)) : '停止時刻：未記録（次の受信時に記録）') +
      '／停止した自動返信 ' + (Number(st.n) || 0) + ' 件' +
      (st.last ? '（最終受信 ' + Utilities.formatDate(new Date(Number(st.last)), APP.TIMEZONE, 'MM/dd HH:mm') + '）' : ''));
  });
  var warn = rep.orphan.length + rep.invalid.length > 0;
  if (rep.orphan.length) {
    lines.push('\n【要確認】停止中の記録があるのに、問い合わせ管理に行がない：' + rep.orphan.length + ' 件');
    rep.orphan.forEach(function (x) { lines.push('・' + (x.state.id || '受付ID不明')); });
    lines.push('  受付返信後にシート保存が失敗した等が考えられます。この顧客の自動返信は停止したままです。' +
      '\n  問い合わせ管理にこの受付IDの行を追加し、「自動返信有効」に TRUE（再開）または FALSE（停止継続）を入力してください。入力後はシートに従います。');
  }
  if (rep.invalid.length) {
    lines.push('\n【要確認】自動返信有効が TRUE / FALSE 以外（判定に使っていません）：');
    rep.invalid.forEach(function (r) { lines.push('・' + r['受付ID'] + '：「' + String(r[OPERATOR.COL]).substring(0, 20) + '」'); });
  }
  if (rep.overridden.length) {
    lines.push('\n【情報】より新しい行の値が優先されている行：');
    rep.overridden.forEach(function (x) {
      lines.push('・' + x.row['受付ID'] + '（' + flagText_(x.row[OPERATOR.COL]) + '）→ ' + x.by['受付ID'] + '（' + flagText_(x.by[OPERATOR.COL]) + '）が優先');
    });
  }
  if (rep.mismatch.length) {
    lines.push('\n【情報】シートと内部記録（スクリプトプロパティ）の差：' + rep.mismatch.length + ' 件。' +
      'その顧客から次にメッセージが届いた時点で自動的にシートに合わせます（「自動返信の状態を同期」ですぐに合わせることもできます）。');
  }
  lines.push('\n優先順位：同じ顧客の行のうち、自動返信有効が TRUE / FALSE の行で受付日時が最も新しい行（同じならシートの下の行）の値で決まります。空欄の行は判定に使いません。');
  return { ok: !warn, title: '自動返信の状況（オペレーター対応）', message: lines.join('\n') };
}

function flagText_(v) {
  var f = parseAutoReplyFlag_(v);
  return f === true ? 'TRUE' : f === false ? 'FALSE' : '空欄';
}

/** シートの判定に合わせてスクリプトプロパティを修正（旧版の移行を含む）。シートの値は旧版の移行以外変更しない */
function adminOperatorSync_() {
  var rep = collectAutoReplyReport_();
  var n = { created: 0, updated: 0, released: 0, migrated: 0 };
  withLock_(function () {
    var byUser = null;
    rep.mismatch.forEach(function (x) {
      if (x.legacy) {
        byUser = byUser || inquiryRowsByUser_();
        if (migrateLegacyOperatorRow_(byUser[x.userId] || [], x.state)) n.migrated++;
        var d = decideAutoReply_(byUser[x.userId] || []);
        var r = syncOperatorState_(x.userId, d, x.state);
        if (r) n[r]++;
        return;
      }
      var res = syncOperatorState_(x.userId, x.decision, x.state);
      if (res) n[res]++;
    });
  });
  return { ok: rep.orphan.length === 0, title: '自動返信の状態を同期',
    message: 'シート（自動返信有効）に合わせて内部記録を修正しました。\n' +
      '・停止の記録を作成：' + n.created + ' 件\n・判定行の受付IDを更新：' + n.updated + ' 件\n・停止の記録を削除（再開）：' + n.released + ' 件' +
      (n.migrated ? '\n・旧版の停止記録をシートに移行（自動返信有効を書き込み）：' + n.migrated + ' 件' : '') +
      (rep.orphan.length ? '\n\n【要確認】問い合わせ管理に行がない停止記録が ' + rep.orphan.length + ' 件あります（自動では解除しません）。「自動返信の状況」で確認してください。' : '') +
      '\n\n利用者へのメッセージ送信は行っていません。' };
}

/**
 * 選択した問い合わせの顧客の自動返信を再開する。
 * その顧客の「自動返信有効」が FALSE の行をすべて TRUE にし（他の列・対応状況は変更しない）、内部記録を削除する。
 * 行がない停止記録（保存失敗など）は受付IDで解除する。
 */
function adminOperatorRelease_(inquiryId) {
  inquiryId = String(inquiryId || '').trim();
  var title = '自動返信の再開';
  if (!/^INQ-\d{8}-\d{4,}$/.test(inquiryId)) return { ok: false, title: title, message: '受付ID（例 INQ-20261021-0001）を指定してください。' };
  var changed = [];
  var userId = '';
  withLock_(function () {
    var row = findRow_(SHEETS.INQUIRIES, '受付ID', inquiryId);
    if (!row) return;
    userId = String(row['LINEユーザーID'] || '').trim();
    if (!userId) return;
    inquiryRowsOfUser_(userId).forEach(function (r) {
      if (parseAutoReplyFlag_(r[OPERATOR.COL]) === false) {
        var p = {}; p[OPERATOR.COL] = true;
        updateRow_(SHEETS.INQUIRIES, r.__row, p);
        changed.push(String(r['受付ID']));
      }
    });
  });
  var released = 0;
  listOperatorStates_().forEach(function (x) {
    if ((userId && x.userId === userId) || String(x.state.id) === inquiryId) { releaseOperatorMode_(x.userId, 'admin'); released++; }
  });
  if (!userId && !released) return { ok: false, title: title, message: inquiryId + ' は問い合わせ管理に見つかりません。' };
  return { ok: true, title: title,
    message: (changed.length || released ? inquiryId + ' の顧客の自動返信を再開しました。' : inquiryId + ' の顧客は自動返信中です（変更なし）。') +
      (changed.length ? '\n「自動返信有効」を TRUE にした行：' + changed.join('、') : '') +
      '\n（対応状況・担当者は変更していません。利用者へのメッセージ送信は行っていません）' };
}

/**
 * 問い合わせ管理の選択肢：「対応状況」（未対応〜キャンセル・取下げの6種）と「自動返信有効」（TRUE／FALSE）。
 * 既存の値は変更しない（選択肢以外の値も警告のみで残す）。
 * 「自動返信有効」はチェックボックスにしない（空欄が FALSE と表示・解釈され、既存の行がすべて停止扱いになるのを防ぐ）。
 */
function ensureInquiryStatusValidation_() {
  var sh = getSheet_(SHEETS.INQUIRIES);
  var headers = getHeaders_(sh);
  var set = function (colName, list) {
    var col = headers.indexOf(colName) + 1;
    if (col <= 0) return false;
    var l = columnLetter_(col);
    sh.getRange(l + '2:' + l).setDataValidation(
      SpreadsheetApp.newDataValidation().requireValueInList(list, true).setAllowInvalid(true).build());
    return true;
  };
  var a = set('対応状況', OPERATOR.STATUSES);
  var b = set(OPERATOR.COL, OPERATOR.FLAG_VALUES);
  return a && b;
}

/* ---------- 有人対応状態 API（SKY STANDARD 管理画面との連携） ---------- */

/**
 * ■ 役割分担
 *   正本は GAS（この「問い合わせ管理」の自動返信有効列）。管理画面（Cloud Run）は状態を持たず、
 *   この API で照会し、担当者が明示的に操作したときだけ切り替える。LINE のメッセージ受信では状態を変えない。
 *
 * ■ 要求（doPost に JSON で送る。HTTP ステータスは常に 200 なので、結果は JSON の ok / result / error で判定する）
 *   { kind:'operator_state', ts:<epoch ms>, body:'<JSON 文字列>', sig: base64(HMAC_SHA256(OPERATOR_API_SECRET, ts + "." + body)) }
 *   body:
 *     照会 { v:1, kind:'operator_state', op:'get', requestId, lineUserId | lineUserIds:[…最大100] }
 *     切替 { v:1, kind:'operator_state', op:'set', requestId, lineUserId, mode:'operator'|'auto', actor, reason?, ifStateToken? }
 *
 * ■ 安全側の動作
 *   - 状態はシートから判定する。シートを読めない場合は内部記録（スクリプトプロパティ）で判定し degraded:true を返す。
 *     この場合、切替は行わない（error:'state_unavailable'、再試行可）。
 *   - 切替は「目標の状態にする」操作（トグルではない）。同じ要求の再送・リプレイで状態が変わり続けることはない。
 *   - ifStateToken を付けると、照会時から状態が変わっていた場合に result:'conflict' で何もしない（同時操作対策）。
 */

/**
 * 顧客1人の有人対応状態（読み取りのみ。シート・プロパティは変更しない）。
 * @return {{lineUserId:string, mode:string, autoReplyEnabled:boolean, source:string, degraded:boolean,
 *   inquiryId:string|null, since:string|null, suppressedCount:number, lastSuppressedAt:string|null,
 *   invalidFlagRows:number, stateToken:string}}
 *   mode: 'operator'（自動返信停止・担当者が返信）/ 'auto'（Bot が自動返信）
 *   source: 'sheet'（自動返信有効の判定行）/ 'default'（判定行なし＝既定の自動返信）/ 'property_fallback'（シートを読めず内部記録で判定）
 */
function getOperatorStateFor_(userId) {
  var st = getOperatorState_(userId);
  var out = { lineUserId: userId, degraded: false, invalidFlagRows: 0, inquiryId: null, since: null,
    suppressedCount: Number(st && st.n) || 0, lastSuppressedAt: st && st.last ? new Date(Number(st.last)).toISOString() : null };
  var rows;
  try {
    rows = inquiryRowsOfUser_(userId);
  } catch (e) {
    logError_('operator.status_check_failed', e, { id: st && st.id }, { cause: CAUSE.INQUIRY_FAILED, result: '状態を内部記録で判定' });
    out.degraded = true;
    out.source = 'property_fallback';
    out.autoReplyEnabled = !st;
    out.mode = st ? 'operator' : 'auto';
    out.inquiryId = st && st.id ? String(st.id) : null;
    out.since = st && st.since ? new Date(Number(st.since)).toISOString() : null;
    out.stateToken = operatorStateToken_(out.mode, out.inquiryId, 'fallback');
    return out;
  }
  var d = decideAutoReply_(rows);
  out.invalidFlagRows = d.invalid.length;
  out.autoReplyEnabled = d.enabled;
  out.mode = d.enabled ? 'auto' : 'operator';
  out.source = d.row ? 'sheet' : 'default';
  out.inquiryId = d.row ? String(d.row['受付ID'] || '') || null : null;
  if (!d.enabled) {
    var t = st && st.since ? new Date(Number(st.since)) : parseEventTime_(d.row && d.row['受付日時']);
    out.since = t ? t.toISOString() : null;
  }
  // 受付ID だけでは同じ行の TRUE↔FALSE の往復を区別できないため、行番号と値も含める
  out.stateToken = operatorStateToken_(out.mode, out.inquiryId, d.row ? d.row.__row + ':' + String(d.row[OPERATOR.COL]) : 'none');
  return out;
}

/** 状態の識別子（ifStateToken 用）。中身に意味はなく、状態が変われば変わる */
function operatorStateToken_(mode, inquiryId, extra) {
  var d = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, 'opstate|' + mode + '|' + (inquiryId || '') + '|' + extra, Utilities.Charset.UTF_8);
  return 'st_' + d.slice(0, 9).map(function (b) { return ('0' + ((b + 256) % 256).toString(16)).slice(-2); }).join('');
}

/**
 * 顧客の有人対応状態を切り替える（目標の状態にする。冪等）。ロック内で 判定 → 変更 → 再判定 を行う。
 *   operator：「問い合わせ管理」に 自動返信有効=FALSE の行を追加（種別「有人対応（管理画面）」、受付IDを発行）し、内部記録を作成。
 *             利用者への LINE 送信・運営通知はしない。
 *   auto    ：その顧客の 自動返信有効=FALSE の行をすべて TRUE にし、内部記録を削除（管理メニュー「自動返信の再開」と同じ処理）。
 * @param {{actor:string, reason?:string, requestId:string, ifStateToken?:string}} o
 * @return {{result:string, before:Object, state:Object, inquiryId?:string, changedRows?:string[]}}
 *   result: 'changed' / 'unchanged' / 'conflict' / 'state_unavailable'
 */
function setOperatorModeFor_(userId, mode, o) {
  return withLock_(function () {
    var before = getOperatorStateFor_(userId);
    if (before.degraded) return { result: 'state_unavailable', before: before, state: before };
    if (o.ifStateToken && o.ifStateToken !== before.stateToken) return { result: 'conflict', before: before, state: before };
    if (before.mode === mode) return { result: 'unchanged', before: before, state: before };
    var out = { result: 'changed', before: before };
    if (mode === 'operator') {
      var id = reserveInquiryIdLocked_();
      var row = { '受付ID': id, 'LINEユーザーID': userId, '受付日時': nowString_(), '種別': OPERATOR.WEB_CATEGORY_LABEL,
        '内容': '', '対応状況': '対応中', '担当者': o.actor, '回答日時': '',
        '備考': [OPERATOR.NOTE_ACTIVE, '管理画面から切替（requestId ' + o.requestId + '）', o.reason ? '理由：' + o.reason : ''].filter(String).join(' / ') };
      row[OPERATOR.COL] = false;
      appendRow_(SHEETS.INQUIRIES, row);
      setOperatorState_(userId, { id: id, since: Date.now(), n: 0, by: 'web' });
      out.inquiryId = id;
    } else {
      var changed = [];
      inquiryRowsOfUser_(userId).forEach(function (r) {
        if (parseAutoReplyFlag_(r[OPERATOR.COL]) === false) {
          var p = {}; p[OPERATOR.COL] = true;
          updateRow_(SHEETS.INQUIRIES, r.__row, p);
          changed.push(String(r['受付ID']));
        }
      });
      releaseOperatorMode_(userId, 'web');
      out.changedRows = changed;
    }
    out.state = getOperatorStateFor_(userId);
    return out;
  }, 10000);
}

/**
 * 有人対応状態 API の入口（doPost の kind:'operator_state'）。常に JSON オブジェクトを返す（例外を投げない）。
 * 結果は ok / result / error で判定する（GAS Web アプリは HTTP ステータスを選べないため）。
 */
function handleOperatorStateRequest_(req) {
  var started = Date.now();
  var res;
  try {
    res = operatorStateRequest_(req, started);
  } catch (e) {
    logError_('operator_api.failed', e, {}, { cause: CAUSE.INTERNAL_ERROR, result: '失敗（状態は変更していない可能性あり）' });
    res = operatorApiError_('internal_error', true, '');
  }
  res.kind = 'operator_state';
  res.v = OPERATOR_API.VERSION;
  res.build = APP.BUILD;
  res.serverTime = new Date().toISOString();
  return res;
}

function operatorApiError_(code, retryable, requestId) {
  return { ok: false, error: code, retryable: !!retryable, requestId: requestId || null };
}

function operatorStateRequest_(req, started) {
  var secret = getProp_(PROP_KEYS.OPERATOR_API_SECRET);
  if (!secret) {
    logIncident_(LOG_LEVEL.CONFIG_WARNING, 'operator_api.not_configured', '有人対応状態 API の要求を受けましたが、スクリプトプロパティ OPERATOR_API_SECRET が未設定のため処理していません。',
      { cause: CAUSE.CONFIG_MISSING, settingKeys: ['OPERATOR_API_SECRET'], result: '拒否' });
    return operatorApiError_('not_configured', false, '');
  }
  var body = req.body;
  if (typeof body !== 'string' || !body || body.length > OPERATOR_API.MAX_BODY_CHARS) return operatorApiError_('bad_request', false, '');
  if (!isFreshTimestamp_(req.ts)) {
    logWarn_('operator_api.stale', {});
    return operatorApiError_('stale', false, '');
  }
  if (!safeEqual_(hmacBase64_(String(req.ts) + '.' + body, secret), String(req.sig || ''))) {
    logIncident_(LOG_LEVEL.WARNING, 'operator_api.unauthorized', '有人対応状態 API の署名が一致しない要求を拒否しました（共有シークレットの不一致、または不正な要求）。',
      { cause: CAUSE.API_UNAUTHORIZED, settingKeys: ['OPERATOR_API_SECRET'], result: '拒否' });
    return operatorApiError_('unauthorized', false, '');
  }
  var p;
  try { p = JSON.parse(body); } catch (e) { return operatorApiError_('bad_request', false, ''); }
  if (!p || typeof p !== 'object' || p.kind !== 'operator_state' || Number(p.v) !== OPERATOR_API.VERSION) return operatorApiError_('bad_request', false, '');
  var requestId = String(p.requestId || '');
  if (!OPERATOR_API.REQUEST_ID_PATTERN.test(requestId)) return operatorApiError_('bad_request', false, '');

  // 再送・リプレイ：同じ requestId には（本文が同じなら）前回と同じ結果を返し、処理をやり直さない
  var cache = CacheService.getScriptCache();
  var key = 'opapi:' + requestId;
  var bodyHash = hashForLog_(body);
  var prev = cache.get(key);
  if (prev) {
    var saved = JSON.parse(prev);
    if (saved.h !== bodyHash) return operatorApiError_('request_id_reused', false, requestId);
    saved.r.replayed = true;
    return saved.r;
  }

  var res;
  if (p.op === 'get') res = operatorApiGet_(p, requestId);
  else if (p.op === 'set') res = operatorApiSet_(p, requestId, started);
  else return operatorApiError_('bad_request', false, requestId);
  // 再試行してよい失敗（ロック待ち・シート読み取り不可）は覚えない（次の再送で処理する）
  if (res.ok || !res.retryable) {
    try { cache.put(key, JSON.stringify({ h: bodyHash, r: res }), OPERATOR_API.REQUEST_TTL_SEC); } catch (e) { /* 結果が大きすぎる等。冪等な操作のため致命的ではない */ }
  }
  return res;
}

function isLineUserId_(s) {
  return /^U[0-9a-f]{32}$/.test(String(s || ''));
}

function operatorApiGet_(p, requestId) {
  var ids = Array.isArray(p.lineUserIds) ? p.lineUserIds : (p.lineUserId ? [p.lineUserId] : []);
  if (!ids.length || ids.length > OPERATOR_API.MAX_USER_IDS || !ids.every(isLineUserId_)) return operatorApiError_('bad_request', false, requestId);
  var seen = {};
  var states = ids.filter(function (u) { if (seen[u]) return false; seen[u] = true; return true; }).map(getOperatorStateFor_);
  logInfo_('operator_api.get', { count: states.length, degraded: states.filter(function (s) { return s.degraded; }).length });
  var res = { ok: true, op: 'get', requestId: requestId, result: 'ok' };
  if (Array.isArray(p.lineUserIds)) res.states = states; else res.state = states[0];
  return res;
}

function operatorApiSet_(p, requestId, started) {
  var userId = String(p.lineUserId || '');
  var mode = String(p.mode || '');
  var actor = String(p.actor || '');
  var reason = String(p.reason || '').replace(/[\r\n\t]+/g, ' ').substring(0, OPERATOR_API.REASON_MAX_CHARS);
  if (!isLineUserId_(userId) || (mode !== 'operator' && mode !== 'auto') || !OPERATOR_API.ACTOR_PATTERN.test(actor)) {
    return operatorApiError_('bad_request', false, requestId);
  }
  if (p.ifStateToken != null && !/^st_[0-9a-f]{18}$/.test(String(p.ifStateToken))) return operatorApiError_('bad_request', false, requestId);
  var r;
  try {
    r = setOperatorModeFor_(userId, mode, { actor: actor, reason: reason, requestId: requestId, ifStateToken: p.ifStateToken ? String(p.ifStateToken) : '' });
  } catch (e) {
    if (/ロックを取得できませんでした/.test(String(e && e.message))) return operatorApiError_('busy', true, requestId);
    throw e;
  }
  auditOperatorStateChange_({ requestId: requestId, userId: userId, actor: actor, from: r.before.mode, to: mode, result: r.result,
    inquiryId: r.inquiryId || (r.changedRows || []).join(','), ms: Date.now() - started });
  if (r.result === 'state_unavailable') {
    var e1 = operatorApiError_('state_unavailable', true, requestId);
    e1.state = r.state;
    return e1;
  }
  var res = { ok: r.result !== 'conflict', op: 'set', requestId: requestId, result: r.result, previousMode: r.before.mode, state: r.state };
  if (r.result === 'conflict') { res.error = 'conflict'; res.retryable = false; }
  if (r.inquiryId) res.inquiryId = r.inquiryId;
  if (r.changedRows) res.releasedInquiryIds = r.changedRows;
  return res;
}
