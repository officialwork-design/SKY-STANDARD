/**
 * 05_Inquiry.gs
 * お問い合わせ（4カテゴリ）と、問い合わせ内容の受付。
 *
 * 「お問い合わせ」（リッチメニュー postback a=inq_start／「お問い合わせ」と送信）→ 4項目のボタン:
 *   チャーター見積         a=inq_cat&c=4 → 必要事項の案内 → 内容を受信 → 受付・保存 → 有人対応へ（自動返信停止）
 *   フライト予約について   a=inq_cat&c=1 → 予約サイト（未公開なら準備中）を案内。解決しなければ「オペレーターに相談」
 *   その他のお問い合わせ   a=inq_cat&c=5 → 自由入力の案内 → 内容を受信 → 受付・保存 → 有人対応へ
 *   オペレーターに相談     a=inq_operator → 相談内容の案内 → 内容を受信 → 受付・保存 → 有人対応へ
 * 予約の確認・変更はリッチメニュー「予約確認」（06_Reservation.gs）、天候・運航などの一般的な質問は
 * 公式サイトの FAQ に集約するため、このメニューには出さない。
 * 旧メニューの c=2（予約内容の確認・変更）・c=3（天候・運航）のボタンが押された場合は、それぞれ
 * 予約確認・FAQ の案内に振り替える（古いトーク画面のボタン対策）。
 *
 * 受付・保存・自動返信の停止は 12_Operator.gs の共通処理 handoffToOperator_ で行う。
 * チャーター料金は GAS では算出・確約しない（担当者が運航条件と料金を確認して案内する）。
 * 対応期限（○時間以内など）は営業時間が確定するまで約束しない。
 */

/** 種別選択に表示する有人対応の項目 */
var OPERATOR_MENU_LABEL = 'オペレーターに相談';

/** 問い合わせ種別（キーは postback の c。既存の番号を維持） */
var INQUIRY_CATEGORIES = {
  '4': { label: 'チャーター見積', important: true, input: true },
  '1': { label: 'フライト予約について', important: false, input: false },
  '5': { label: 'その他のお問い合わせ', important: false, input: true }
};
/** 種別選択のボタンの並び（オペレーターに相談は最後に付ける） */
var INQUIRY_MENU_ORDER = ['4', '1', '5'];
/** 「オペレーターに相談」の内容入力（種別キー） */
var OPERATOR_CATEGORY_KEY = 'op';

/** お問い合わせ開始（種別選択）の本文。選択肢はクイックリプライのボタンで表示する */
var MSG_INQUIRY_MENU = '🚁 お問い合わせありがとうございます。\nご希望の内容を下記よりお選びくださいませ。';

/** 種別を選んだ後の案内 */
var INQUIRY_GUIDE_TEXT = {
  '4': '📩【チャーター見積】\n下記をご記入のうえ、1通のメッセージでお送りくださいませ。未定の項目は「未定」で構いません。\n\n' +
    '・希望日時\n・出発地\n・目的地\n・搭乗人数\n・利用目的\n・その他のご要望',
  '5': '📩【その他のお問い合わせ】\nお問い合わせ内容を、1通のメッセージでお送りくださいませ。'
};
var FLIGHT_GUIDE_TEXT = '🚁 フライトのご予約は、公式サイトにて地域・プラン・コースをお選びいただき、日時と人数をご入力のうえお申し込みいただけます。\n' +
  '解決しない場合は、下記よりオペレーターにご相談くださいませ。';
var FLIGHT_GUIDE_PENDING_TEXT = '🚁 オンラインでのご予約受付は、現在準備中でございます。\n' +
  'ご予約のご相談は、下記よりオペレーターが承ります。';

/** 種別選択メッセージ（本文は短い案内のみ。選択肢はボタン） */
function buildInquiryCategoryMessage_() {
  var items = INQUIRY_MENU_ORDER.map(function (k) {
    var label = INQUIRY_CATEGORIES[k].label;
    return postbackAction_(label, 'a=inq_cat&c=' + k, label);
  });
  items.push(postbackAction_(OPERATOR_MENU_LABEL, 'a=inq_operator', OPERATOR_MENU_LABEL));
  return withQuickReply_(MSG_INQUIRY_MENU, items);
}

function getInquiryDraft_(prefix, userId) {
  if (!userId) return null;
  var props = PropertiesService.getScriptProperties();
  var key = prefix + userId;
  var raw = props.getProperty(key);
  if (!raw) return null;
  var draft = JSON.parse(raw);
  return draft.until > Date.now() ? draft.value : null;
}

function setInquiryDraft_(prefix, userId, value, ttlMs) {
  var props = PropertiesService.getScriptProperties();
  props.setProperty(prefix + userId, JSON.stringify({
    until: Date.now() + (ttlMs || APP.INQUIRY_STATE_TTL_SEC * 1000), value: value
  }));
}

/** 期限を過ぎた入力待ち・本文候補を既存の定期処理で削除する。 */
function pruneInquiryDrafts_() {
  withLock_(function () {
    var props = PropertiesService.getScriptProperties();
    var snapshot = props.getProperties();
    var now = Date.now();
    Object.keys(snapshot).forEach(function (key) {
      if (!/^INQUIRY_(INPUT|SOURCE|BOT_EVENT):/.test(key)) return;
      if (JSON.parse(snapshot[key]).until <= now) props.deleteProperty(key);
    });
  }, 5000);
}

function getInquiryState_(userId) {
  return getInquiryDraft_('INQUIRY_INPUT:', userId);
}

/** 問い合わせ内容の入力待ちにする（予約確認の入力待ちは取り消す） */
function setInquiryState_(userId, state) {
  setInquiryDraft_('INQUIRY_INPUT:', userId, state);
  clearReservationState_(userId);
}

function clearInquiryState_(userId) {
  if (userId) PropertiesService.getScriptProperties().deleteProperty('INQUIRY_INPUT:' + userId);
}

/** 署名検証済みの操作では入力待ちを保存してから案内する。 */
function replyThenSetInquiryState_(ev, userId, message, state) {
  if (userId && isVerifiedEvent_()) {
    withStaffLock_(function () { setInquiryState_(userId, state); });
    return replyMessage_(ev.replyToken, message);
  }
  if (!userId) return replyMessage_(ev.replyToken, message);
  return withStaffLock_(function () {
    var result = replyMessage_(ev.replyToken, message);
    if (__replySent) setInquiryState_(userId, state);
    return result;
  });
}

/** 種別を選んだとき（postback a=inq_cat&c=N） */
function startInquiry_(ev, userId, categoryKey) {
  var k = String(categoryKey || '');
  traceStage_('問い合わせ項目：' + (INQUIRY_CATEGORIES[k] ? INQUIRY_CATEGORIES[k].label : 'c=' + k.replace(/[^0-9A-Za-z]/g, '').substring(0, 4)), OPLOG.RESULT.STARTED, '');
  if (k === '2') return startReservationCheck_(ev, userId); // 旧メニュー：予約内容の確認・変更
  if (k === '1' || k === '3') {
    // 案内だけで入力は受けないため、前の入力待ちは中断する（旧メニュー：天候・運航 → FAQ）
    var verified = isVerifiedEvent_();
    if (userId && verified) withStaffLock_(function () { clearConversationStates_(userId); });
    var r = replyMessage_(ev.replyToken, k === '1' ? buildFlightGuideMessage_() : buildFaqPageMessage_());
    if (userId && !verified && __replySent) withStaffLock_(function () { clearConversationStates_(userId); });
    return r;
  }
  var cat = INQUIRY_CATEGORIES[k];
  if (!cat || !userId) return replyMessage_(ev.replyToken, buildInquiryCategoryMessage_());
  return replyThenSetInquiryState_(ev, userId,
    withQuickReply_(INQUIRY_GUIDE_TEXT[k], [postbackAction_('入力をやめる', 'a=inq_cancel', '入力をやめる')]), { c: k });
}

/** フライト予約について：予約サイトを案内し、解決しなければオペレーターへ */
function buildFlightGuideMessage_() {
  var op = [postbackAction_(OPERATOR_MENU_LABEL, 'a=inq_operator', OPERATOR_MENU_LABEL)];
  var url = getUrlSetting_(SETTING_KEYS.BOOKING_URL);
  if (!url) return withQuickReply_(FLIGHT_GUIDE_PENDING_TEXT, op);
  var msgs = buildLinkMessage_(FLIGHT_GUIDE_TEXT, 'ご予約はこちら', url);
  var last = msgs[msgs.length - 1];
  withQuickReply_(last, op);
  return msgs;
}

/**
 * 「オペレーターに相談」（postback a=inq_operator、予約確認からは rid=予約ID 付き）。
 * 相談内容の入力を案内し、内容を受け取ったら受付・有人対応に切り替える。
 */
function startOperatorRequest_(ev, userId, reservationId) {
  if (!userId) return replyMessage_(ev.replyToken, buildInquiryCategoryMessage_());
  var rid = normalizeReservationId_(reservationId);
  var state = { c: OPERATOR_CATEGORY_KEY };
  if (rid) state.rid = rid;
  return replyThenSetInquiryState_(ev, userId,
    withQuickReply_(operatorPromptText_(rid), [postbackAction_('入力をやめる', 'a=inq_cancel', '入力をやめる')]), state);
}

/** 問い合わせ内容を受け取ったとき（入力待ち中のテキスト） */
function handleInquiryInput_(ev, userId, text) {
  var state = getInquiryState_(userId) || {};
  var key = String(state.c || '');
  var label, important = false, note = '';
  if (key === OPERATOR_CATEGORY_KEY) {
    label = OPERATOR.CATEGORY_LABEL;
  } else if (INQUIRY_CATEGORIES[key] && INQUIRY_CATEGORIES[key].input) {
    label = INQUIRY_CATEGORIES[key].label;
    important = INQUIRY_CATEGORIES[key].important;
  } else {
    // 旧版の入力待ち（c=1〜3）が残っていた場合は「その他」として受け付ける
    label = INQUIRY_CATEGORIES['5'].label;
  }
  var content = String(text || '');
  if (state.rid) {
    // postback の予約IDは信用しない。受付時にその LINE アカウントの予約か確認して、確認できた場合だけ「本人確認済み」と記す
    var own = null;
    try { own = findOwnReservation_(userId, state.rid); } catch (e) { own = null; }
    content = '【予約ID：' + state.rid + (own ? '（本人確認済み）' : '（お客様申告・本人未確認）') + '】\n' + content;
    note = '予約確認から';
  }
  return handoffToOperator_(ev, userId, { category: label, content: content, important: important, note: note,
    ack: key === OPERATOR_CATEGORY_KEY ? 'operator' : key === '4' ? 'charter' : 'inquiry' });
}

/** 「担当者に送る」はボタンを表示した本文を参照する。旧ボタンは直前の候補を使う。 */
function handoffLastMessage_(ev, userId, eventId) {
  var source = getInquiryDraft_('INQUIRY_SOURCE:', userId);
  if (!source || (eventId && eventId !== source.eventId)) {
    return replyMessage_(ev.replyToken, buildInquiryCategoryMessage_());
  }
  return handoffToOperator_(ev, userId, { category: INQUIRY_CATEGORIES['5'].label, content: source.text,
    note: '自動応答で未一致→担当者に送る', ack: 'inquiry', source: source });
}

/** LINE トークンの確認用応答には、まだ確定していない受付情報を含めない。 */
function inquiryReceivedText_(id, kind) {
  if (!id) return '📩 メッセージを受信しました。';
  if (kind === 'charter') {
    return '✅ チャーターのお見積りのご依頼を承りました。\n🔖 受付ID：' + id +
      '\n\n担当者が運航条件と料金を確認のうえ、このトークでご案内いたします。ご案内まで、自動返信を一時停止いたします。';
  }
  if (kind === 'operator') {
    return '💬 ご相談内容を承りました。\n🔖 受付ID：' + id +
      '\n\n担当スタッフがこのトークで順次ご返信いたします。対応中は、自動返信を一時停止いたします。';
  }
  return '✅ お問い合わせを承りました。\n🔖 受付ID：' + id +
    '\n\n担当者が内容を確認のうえ、このトークで順次ご返信いたします。それまで、自動返信を一時停止いたします。';
}

/** 運営通知（既存の通知先：ADMIN_NOTIFY_TARGET の LINE／ADMIN_EMAIL。重要カテゴリは件名に【重要】） */
function notifyInquiry_(id, cat, text) {
  var head = (cat.important ? '【重要】' : '') + '新しいお問い合わせ';
  var body = head + '\n受付ID：' + id + '\n種別：' + cat.label + '\n内容：' + String(text || '').substring(0, 300) +
    '\n\nこの利用者への自動返信は停止しています。LINE Official Account Manager のチャットから返信し、' +
    '対応が終わったら「問い合わせ管理」の自動返信有効を TRUE にしてください。';
  return notifyAdmin_(head + ' ' + id, body);
}
