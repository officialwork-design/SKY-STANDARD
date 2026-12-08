/**
 * LINE トークでの予約確認（リッチメニュー「予約確認」）のモックテスト。
 * 予約サイト API・LINE API はすべてモック。実際の予約サイト・LINE とは通信しない。
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { createGasEnv } = require('./helpers/gas-env');

const BOT = 'U' + 'f'.repeat(32);
const USER = 'U' + 'a'.repeat(32);
const OTHER = 'U' + 'b'.repeat(32);
const RID = 'SKY-20261201-A1B2C3';
const SS = 'SS-20261201-AB2CD9';
const V2_HOST = 'booking.example.test';
const V2_URL = 'https://' + V2_HOST + '/reservation/confirmation';
const API = 'https://api.sky.example';
const GOOD = new Set();

function tok(valid = true) { const t = crypto.randomBytes(16).toString('hex'); if (valid) GOOD.add(t); return t; }
function ulid() { return crypto.randomBytes(13).toString('hex').toUpperCase().slice(0, 26); }

/** 予約サイトの予約（API が返す形。docs/reservation-api.md） */
const SITE_RESV = {
  reservationId: RID, lineUserId: '', planName: '東京夜景フライト', courseName: '15分コース', flightDate: '2026-12-01',
  timeSlot: '18:00', passengers: 2, status: 'CONFIRMED', statusLabel: '予約確定', amount: 99000,
  changeable: true, cancellable: true, cancellationPolicy: '前日 50%／当日 100%', cancellationFee: '49,500円',
  changeUrl: API + '/reservations/' + RID + '/change', cancelUrl: API + '/reservations/' + RID + '/cancel'
};

/**
 * @param {{api?:boolean, linked?:Object<string,string>, apiDown?:boolean, contact?:string, resv?:Object,
 *   requestedId?:string, list?:Object[], mode?:string}} o
 */
function env(o = {}) {
  const state = { linked: Object.assign({}, o.linked || {}), apiCalls: [] };
  const resv = Object.assign({}, SITE_RESV, o.resv || {});
  const requestedId = o.requestedId || RID;
  const e = createGasEnv({
    props: { LINE_CHANNEL_ACCESS_TOKEN: 'tok', SPREADSHEET_ID: '1pzu1_-X8-Y7AhAq4ctwgfliYnImkPe6sa4d_TBth1Es',
      RESERVATION_API_KEY: 'api-key-SECRET', RESERVATION_API_ALLOWED_HOST: 'api.sky.example' },
    fetch: (url, params) => {
      if (url.indexOf('/v2/bot/message/reply') !== -1) {
        const t = JSON.parse(params.payload).replyToken;
        if (!GOOD.has(t)) return { code: 400, body: { message: 'Invalid reply token' } };
        GOOD.delete(t);
        return { code: 200, body: {} };
      }
      if (url.indexOf(API) === 0) {
        state.apiCalls.push({ url, method: params.method, body: params.payload ? JSON.parse(params.payload) : null, auth: params.headers.Authorization });
        if (o.apiDown) return { code: 503, body: {} };
        if (url.indexOf('/line/reservations?lineUserId=') !== -1) {
          const uid = decodeURIComponent(url.split('lineUserId=')[1]);
          const reservations = o.list || (state.linked[requestedId] === uid ? [Object.assign({}, resv, { lineUserId: uid })] : []);
          return { code: 200, body: { reservations } };
        }
        if (url.indexOf('/line/link') !== -1) {
          const b = JSON.parse(params.payload);
            if (b.reservationId === requestedId && b.contact === (o.contact || '09012345678')) {
            state.linked[requestedId] = b.lineUserId;
            return { code: 200, body: { linked: true, reservation: Object.assign({}, resv, { lineUserId: b.lineUserId }) } };
          }
          return { code: 404, body: { linked: false } };
        }
      }
      return { code: 200, body: {} };
    }
  });
  if (o.api) e.setSetting('RESERVATION_API_BASE_URL', API);
  // 本人確認方式（既定は OFF＝表示しない）。テストでは LINE アカウント紐づけ照合を有効にする
  if (o.mode !== 'OFF') e.setSetting('RESERVATION_CHECK_MODE', o.mode || 'LINE_LINKED');
  e.state = state;
  return e;
}
function ev(type, fields = {}, valid = true) {
  const base = { type, webhookEventId: ulid(), timestamp: Date.now(), mode: 'active', replyToken: tok(valid),
    source: { type: 'user', userId: fields.userId || USER }, deliveryContext: { isRedelivery: false } };
  delete fields.userId;
  return Object.assign(base, fields);
}
const text = (t, o = {}, v = true) => ev('message', Object.assign({ message: { type: 'text', id: '1', text: t } }, o), v);
const postback = (d, o = {}, v = true) => ev('postback', Object.assign({ postback: { data: d } }, o), v);
const post = (e, events) => e.doPost({ destination: BOT, events: [].concat(events) });
const replies = (e) => e.linePosts('/v2/bot/message/reply');
const last = (e) => replies(e).pop().json.messages;
const lastText = (e) => last(e).map((m) => m.text || (m.template && m.template.text) || '').join('\n');
const qr = (m) => (m.quickReply ? m.quickReply.items.map((i) => i.action) : []);
/** 「予約管理」シートに LINE ユーザーID付きの予約を置く（予約サイト API 未設定時の照会先） */
function sheetResv(e, uid, status = '予約確定', rid = RID) {
  e.sheets['予約管理'].data.push([rid, uid, 'P1', '東京夜景フライト', '2026-12-01', '18:00', 2, 99000, status, '決済完了', '', '']);
}

/* ---------- 3. 予約ID入力の開始 ---------- */

test('予約確認 → 予約IDの入力を案内し、入力待ちにする（10分）。入力をやめるボタン付き', () => {
  const e = env();
  post(e, postback('a=rsv_start'));
  const m = last(e)[0];
  assert.equal(m.text, '🔖 ご予約の確認ですね。\n予約IDを入力してくださいませ。\n（例：SKY-20261101-A1B2C3、SS-20261101-AB2CD3）');
  assert.deepEqual(qr(m).map((a) => a.data), ['a=rsv_cancel']);
  assert.deepEqual(JSON.parse(e.cache.get('rsv:' + USER)), { step: 'id', n: 0 });
  post(e, postback('a=rsv_cancel'));
  assert.match(lastText(e), /ご予約の確認を終了いたしました/);
  assert.equal(e.cache.get('rsv:' + USER) || null, null);
});

/* ---------- 4. 正しい予約IDの照会 ---------- */

test('LINEアカウントに紐づく予約（予約管理シート）は、予約IDの入力で内容を表示（最小限の項目）＋3ボタン', () => {
  const e = env();
  sheetResv(e, USER);
  post(e, postback('a=rsv_start'));
  post(e, text('ｓｋｙ－２０２６１２０１－ａ１ｂ２ｃ３')); // 全角・小文字でも受け付ける
  const m = last(e)[0];
  assert.equal(m.text, '🔖 ご予約内容\n予約ID：SKY-20261201-A1B2C3\n📅 予約日：2026-12-01\n予約時間：18:00\nプラン名：東京夜景フライト\n人数：2名\n予約ステータス：予約確定\n\nご希望のお手続きを下記よりお選びくださいませ。');
  assert.doesNotMatch(m.text, /99000|決済|LINEユーザーID|U[0-9a-f]{32}/, '金額・決済・ID は表示しない');
  assert.deepEqual(qr(m).map((a) => [a.label, a.data]), [['予約変更', 'a=rsv_change&rid=' + RID], ['キャンセル', 'a=rsv_cancel_req&rid=' + RID],
    ['オペレーターに相談', 'a=inq_operator&rid=' + RID]]);
  assert.equal(e.cache.get('rsv:' + USER) || null, null, '表示後は入力待ちを終了');
});

test('予約サイト API：紐づく予約はコース名・予約状況（statusLabel）を表示。API キーは Authorization ヘッダーのみ', () => {
  const e = env({ api: true, linked: { [RID]: USER } });
  post(e, [postback('a=rsv_start'), text(RID)]);
  assert.match(lastText(e), /📅 予約日：2026-12-01\n予約時間：18:00\nプラン名：東京夜景フライト\nコース：15分コース\n人数：2名\n予約ステータス：予約確定/);
  const call = e.state.apiCalls[0];
  assert.equal(call.url, API + '/line/reservations?lineUserId=' + USER);
  assert.equal(call.auth, 'Bearer api-key-SECRET');
  assert.ok(!e.logs.some((l) => /api-key-SECRET|東京夜景/.test(l)), 'API キー・予約内容をログに出さない');
});

/* ---------- 5. 不正な予約ID ---------- */

test('形式が違う予約IDは再入力を案内し、3回で入力待ちを終了（オペレーター導線）', () => {
  const e = env();
  post(e, postback('a=rsv_start'));
  post(e, text('12345'));
  assert.equal(lastText(e), '🔖 予約IDの形式が正しくないようでございます。\n「SKY-」または「SS-」から始まる予約IDを、もう一度ご入力くださいませ。');
  assert.equal(JSON.parse(e.cache.get('rsv:' + USER)).n, 1);
  post(e, text('SKY-2026'));
  post(e, text('ABC'));
  assert.match(lastText(e), /予約IDを確認できませんでした/);
  assert.deepEqual(qr(last(e)[0]).map((a) => a.data), ['a=inq_operator']);
  assert.equal(e.cache.get('rsv:' + USER) || null, null);
});

/* ---------- 6. 本人確認 ---------- */

test('予約番号の形式：SKY・TEST・SS を受理し、全角・小文字・空白・異体ハイフンを正規化する', () => {
  const e = env();
  for (const [input, expected] of [
    [RID, RID], ['TEST-20261201-A1B2C3', 'TEST-20261201-A1B2C3'], [SS, SS],
    ['　ｓｓ－２０２６１２０１−ａｂ２ ｃｄ９　', SS], ['ss-20261201-ab2cd9', SS],
    ['SS-20261201-ABCDEF', 'SS-20261201-ABCDEF']
  ]) assert.equal(e.ctx.normalizeReservationId_(input), expected);
});

test('予約番号の形式：SS の除外文字・桁数違い・旧型の混在や対象外の接頭辞を拒否する', () => {
  const e = env();
  for (const input of [
    'SS-20261201-IB2CD9', 'SS-20261201-OB2CD9', 'SS-20261201-0B2CD9', 'SS-20261201-1B2CD9',
    'SS-20261201-A1B2C3', 'SS-20261201-AB2CD', 'SS-20261201-AB2CD99', 'SS-2026121-AB2CD9',
    'SX-20261201-AB2CD9', 'SKY-20261201-AB2Z99', 'TEST-20261201-GBCDEF'
  ]) assert.equal(e.ctx.normalizeReservationId_(input), '', input);
});

test('SS は所有者・不存在・照会モードに関係なく同じ案内を返し、予約管理を読まない', () => {
  const missing = env();
  post(missing, [postback('a=rsv_start'), text(SS)]);
  const absent = last(missing);
  assert.match(absent[0].text, /V2 予約確認画面へのご案内/);
  assert.deepEqual(qr(absent[0]).map((action) => action.data), ['a=inq_operator']);
  for (const [uid, mode] of [[USER, 'LINE_LINKED'], [OTHER, 'LINE_LINKED'], [USER, 'OFF']]) {
    const e = env({ mode });
    sheetResv(e, uid, '予約確定', SS);
    const before = JSON.stringify(e.sheets['予約管理'].data);
    const readRows = e.ctx.readRows_;
    e.ctx.readRows_ = (sheet) => {
      assert.notEqual(sheet, '予約管理');
      return readRows(sheet);
    };
    post(e, [postback('a=rsv_start'), text('ｓｓ－２０２６１２０１－ａｂ２ｃｄ９')]);
    assert.deepEqual(last(e), absent);
    assert.equal(e.cache.get('rsv:' + USER) || null, null);
    assert.equal(JSON.stringify(e.sheets['予約管理'].data), before);
    assert.equal(e.linePosts('/v2/bot/message/push').length, 0);
  }
});

test('SS は HTTPS と許可ホストがそろった V2 確認 URL を返信し、API を呼ばない', () => {
  const e = env({ api: true, list: [{ ...SITE_RESV, reservationId: SS, lineUserId: USER }] });
  e.setSetting('V2_RESERVATION_CONFIRM_URL', V2_URL);
  e.props.V2_RESERVATION_CONFIRM_ALLOWED_HOST = V2_HOST.toUpperCase();
  post(e, [postback('a=rsv_start'), text(SS)]);
  const [message] = last(e);
  assert.match(message.template.text, /V2 予約確認画面/);
  assert.equal(message.template.actions[0].uri, V2_URL);
  assert.doesNotMatch(JSON.stringify(message), /東京夜景|ご予約内容|SS-20261201/);
  assert.deepEqual(e.state.apiCalls, []);
  assert.equal(e.cache.get('rsv:' + USER) || null, null);
});

test('SS は URL や許可ホストの未設定・不正時にリンクなしでオペレーターへ案内する', () => {
  for (const [url, host] of [
    ['', V2_HOST], [V2_URL, ''], [V2_URL, 'wrong.example.test'],
    ['http://' + V2_HOST, V2_HOST], ['https://' + V2_HOST + '.evil.example.test', V2_HOST],
    ['https://' + V2_HOST + '@evil.example.test', V2_HOST], ['https://evil.example.test@' + V2_HOST, V2_HOST],
    ['https://' + V2_HOST + '\\@evil.example.test', V2_HOST], ['https://' + V2_HOST + ':8443/', V2_HOST]
  ]) {
    const e = env({ api: true });
    if (url) e.setSetting('V2_RESERVATION_CONFIRM_URL', url);
    if (host) e.props.V2_RESERVATION_CONFIRM_ALLOWED_HOST = host;
    post(e, [postback('a=rsv_start'), text(SS)]);
    const [message] = last(e);
    assert.match(message.text, /オペレーターにご相談/);
    assert.doesNotMatch(JSON.stringify(message), /https?:\/\/|"uri"/);
    assert.deepEqual(e.state.apiCalls, []);
  }
});

test('既存の SS 変更・キャンセルボタンと旧連絡先入力待ちは案内に置き換え、照会・紐付けしない', () => {
  for (const mode of ['OFF', 'LINE_LINKED']) {
    const e = env({ api: true, mode, requestedId: SS, resv: { reservationId: SS } });
    for (const action of ['rsv_change', 'rsv_cancel_req']) {
      post(e, postback('a=' + action + '&rid=' + SS));
      assert.match(lastText(e), /V2 予約確認画面へのご案内/);
    }
    e.cache.set('rsv:' + USER, JSON.stringify({ step: 'contact', rid: SS }));
    post(e, text('guest@example.test'));
    assert.match(lastText(e), /V2 予約確認画面へのご案内/);
    assert.deepEqual(e.state.apiCalls, []);
    assert.equal(e.cache.get('rsv:' + USER) || null, null);
    assert.equal(e.sheets['予約管理'].data.length, 1);
  }
});

test('SS は旧 LIFF の紐付け・一覧からも予約詳細を開示しない', () => {
  const exact = { ...SITE_RESV, reservationId: SS, lineUserId: USER };
  const e = env({ api: true, list: [exact, { ...SITE_RESV, lineUserId: USER }] });
  assert.equal(e.ctx.linkReservation_(USER, SS, 'guest@example.test').error, 'v2_guidance');
  assert.deepEqual(e.state.apiCalls, []);
  assert.deepEqual(Array.from(e.ctx.listReservationsForUser_(USER), (r) => r.reservationId), [RID]);
  assert.equal(e.sheets['予約管理'].data.length, 1);
  const sheet = env();
  sheetResv(sheet, USER, '予約確定', SS);
  sheetResv(sheet, USER);
  assert.deepEqual(Array.from(sheet.ctx.listReservationsForUser_(USER), (r) => r.reservationId), [RID]);
});

test('別予約や他人の LINE からは番号の日付と末尾が一致しても予約を開示しない', () => {
  const e = env();
  const ownLegacy = 'SKY-20261201-ABCDEF';
  const otherLegacy = 'TEST-20261201-ABCDEF';
  const ownV2 = 'SS-20261201-ABCDEF';
  sheetResv(e, USER, '予約確定', ownLegacy);
  sheetResv(e, OTHER, '予約確定', otherLegacy);
  sheetResv(e, USER, '予約確定', ownV2);
  post(e, [postback('a=rsv_start'), text(ownLegacy)]);
  assert.match(lastText(e), /ご予約内容/);
  post(e, [postback('a=rsv_start'), text(otherLegacy)]);
  assert.doesNotMatch(lastText(e), /ご予約内容|東京夜景/);
  post(e, [postback('a=rsv_start', { userId: OTHER }), text(ownLegacy, { userId: OTHER })]);
  assert.doesNotMatch(lastText(e), /ご予約内容|東京夜景/);
  post(e, [postback('a=rsv_start', { userId: OTHER }), text(ownV2, { userId: OTHER })]);
  assert.match(lastText(e), /V2 予約確認画面へのご案内/);
  assert.doesNotMatch(lastText(e), /ご予約内容|東京夜景/);
});

test('TEST 番号は既存の本人確認と時間あたりの照合回数制限を維持する', () => {
  const testId = 'TEST-20261201-A1B2C3';
  const e = env({ api: true, requestedId: testId, resv: { reservationId: testId } });
  const limit = e.ctx.APP.LINK_ATTEMPT_LIMIT_PER_HOUR;
  for (let i = 0; i < limit; i++) {
    post(e, [postback('a=rsv_start'), text(testId), text('09099999999')]);
    assert.match(lastText(e), /ご本人様を確認できませんでした/);
  }
  post(e, [postback('a=rsv_start'), text(testId), text('09012345678')]);
  assert.match(lastText(e), /確認の回数が上限に達しました/);
  assert.doesNotMatch(lastText(e), /東京夜景|ご予約内容/);
  assert.equal(e.state.apiCalls.filter((call) => call.method === 'post').length, limit);
});

test('他人の予約ID（シートで別の LINE アカウントに紐づく）は表示せず、存在の有無も答えない', () => {
  const e = env();
  sheetResv(e, OTHER);
  post(e, [postback('a=rsv_start'), text(RID)]);
  const t = lastText(e);
  assert.match(t, /このLINEアカウントでは、該当するご予約を確認できませんでした/);
  assert.doesNotMatch(t, /東京夜景|2026-12-01|予約確定/);
  // 存在しない予約IDでも同じ文面（存在の有無を推測させない）
  const e2 = env();
  post(e2, [postback('a=rsv_start'), text('SKY-20991231-FFFFFF')]);
  assert.equal(lastText(e2), t);
});

test('予約サイト API：未紐づけの予約は電話番号・メールで追加の本人確認 → 一致すれば紐づけて表示', () => {
  const e = env({ api: true });
  post(e, [postback('a=rsv_start'), text(RID)]);
  assert.match(lastText(e), /ご本人様確認のため、ご予約時にご登録の電話番号またはメールアドレスをお送りくださいませ/);
  assert.doesNotMatch(lastText(e), /東京夜景/, '予約IDだけでは表示しない');
  assert.deepEqual(JSON.parse(e.cache.get('rsv:' + USER)), { step: 'contact', rid: RID });
  post(e, text('090-1234-5678'));
  assert.match(lastText(e), /プラン名：東京夜景フライト/);
  const link = e.state.apiCalls.find((c) => /\/line\/link$/.test(c.url));
  assert.deepEqual(link.body, { lineUserId: USER, reservationId: RID, contact: '09012345678' });
  assert.ok(!e.logs.some((l) => /09012345678|090-1234-5678/.test(l)), '電話番号をログに出さない');
  // 次回からは紐づけ済みのため追加確認なしで表示
  post(e, [postback('a=rsv_start'), text(RID)]);
  assert.match(lastText(e), /プラン名：東京夜景フライト/);
});

test('本人確認に失敗したら予約情報を表示しない。照合は1回ごとに予約IDの入力からやり直し、回数制限あり', () => {
  const e = env({ api: true });
  post(e, [postback('a=rsv_start'), text(RID), text('09099999999')]);
  assert.match(lastText(e), /ご本人様を確認できませんでした/);
  assert.doesNotMatch(lastText(e), /東京夜景|2026-12-01/);
  assert.equal(e.cache.get('rsv:' + USER) || null, null);
  for (let i = 0; i < 4; i++) post(e, [postback('a=rsv_start'), text(RID), text('09099999999')]);
  post(e, [postback('a=rsv_start'), text(RID), text('09012345678')]); // 6回目は正しくても制限
  assert.match(lastText(e), /確認の回数が上限に達しました/);
  assert.doesNotMatch(lastText(e), /東京夜景/);
});

test('偽装イベント（応答トークンが LINE に拒否）では予約内容を受け取れない（プッシュでも送らない）', () => {
  const e = env();
  sheetResv(e, OTHER);
  post(e, [postback('a=rsv_start', { userId: OTHER }, false), text(RID, { userId: OTHER }, false)]);
  assert.equal(e.cache.get('rsv:' + OTHER) || null, null, '偽装イベントで入力待ちにならない');
  e.ctx.setReservationState_(OTHER, { step: 'id', n: 0 });
  post(e, text(RID, { userId: OTHER }, false));
  assert.equal(e.linePosts('/v2/bot/message/push').length, 0);
  assert.ok(e.cache.get('rsv:' + OTHER), '応答が拒否されたら状態も変えない');
});

/* ---------- 7・8. 予約変更・キャンセル ---------- */

test('予約変更：予約サイトの変更画面（予約サイトのホストのみ）へ案内。GAS では変更しない', () => {
  const e = env({ api: true, linked: { [RID]: USER } });
  post(e, postback('a=rsv_change&rid=' + RID));
  const msgs = last(e);
  assert.match(msgs[0].text || msgs[0].template.text, /ご予約の変更は、下記の予約サイトにて承ります/);
  const btn = msgs.find((m) => m.type === 'template');
  assert.equal(btn.template.actions[0].uri, API + '/reservations/' + RID + '/change');
  assert.deepEqual(qr(msgs[msgs.length - 1]).map((a) => a.data), ['a=inq_operator&rid=' + RID]);
  assert.ok(e.state.apiCalls.every((c) => (c.method || 'get') === 'get'), '変更 API は呼ばない');
  // 予約サイト以外のホストの URL は使わない（担当者が承る）
  const e2 = env({ api: true, linked: { [RID]: USER }, resv: { changeUrl: 'https://evil.example/x' } });
  post(e2, postback('a=rsv_change&rid=' + RID));
  assert.match(lastText(e2), /担当者が変更条件と差額を確認のうえ承ります/);
  assert.ok(!last(e2).some((m) => m.type === 'template'));
});

test('予約変更・キャンセル不可：理由と問い合わせ導線を表示', () => {
  const e = env({ api: true, linked: { [RID]: USER }, resv: { changeable: false, changeBlockedReason: '搭乗3日前を過ぎています',
    cancellable: false, cancelBlockedReason: '搭乗済みです' } });
  post(e, postback('a=rsv_change&rid=' + RID));
  assert.match(lastText(e), /現在LINEから変更のお手続きをお受けできません。\n理由：搭乗3日前を過ぎています/);
  assert.deepEqual(qr(last(e)[0]).map((a) => a.data), ['a=inq_operator&rid=' + RID]);
  post(e, postback('a=rsv_cancel_req&rid=' + RID));
  assert.match(lastText(e), /現在LINEからキャンセルのお手続きをお受けできません。\n理由：搭乗済みです/);
  // 予約サイトが可否を返さない（シート）場合は状態で判断：キャンセル済みは不可
  const e2 = env();
  sheetResv(e2, USER, 'キャンセル');
  post(e2, postback('a=rsv_change&rid=' + RID));
  assert.match(lastText(e2), /変更のお手続きをお受けできません/);
});

test('キャンセル：規定・料金を表示して予約サイトの手続き（最終確認）へ案内。ボタンだけでは取り消さない', () => {
  const e = env({ api: true, linked: { [RID]: USER } });
  const before = JSON.stringify(e.sheets['予約管理'].data);
  post(e, postback('a=rsv_cancel_req&rid=' + RID));
  const t = lastText(e);
  assert.match(t, /📋 キャンセルについてのご案内\n前日 50%／当日 100%\nキャンセル料（目安）：49,500円/);
  assert.match(t, /この時点では、ご予約はキャンセルされておりません/);
  assert.equal(last(e).find((m) => m.type === 'template').template.actions[0].uri, API + '/reservations/' + RID + '/cancel');
  assert.equal(JSON.stringify(e.sheets['予約管理'].data), before, '予約データを変更しない');
  assert.ok(e.state.apiCalls.every((c) => (c.method || 'get') === 'get'), '取消 API は呼ばない');
  // 手続き画面がなければ担当者へ
  const e2 = env();
  sheetResv(e2, USER);
  post(e2, postback('a=rsv_cancel_req&rid=' + RID));
  assert.match(lastText(e2), /キャンセル規定・料金は、ご予約のプランにより異なります。[\s\S]*担当者が規定を確認のうえ承ります/);
});

test('予約変更・キャンセルの postback の予約IDは信用しない（他人の予約は表示も案内もしない）', () => {
  const e = env();
  sheetResv(e, OTHER);
  post(e, postback('a=rsv_cancel_req&rid=' + RID));
  assert.match(lastText(e), /ご予約を確認できませんでした/);
  assert.doesNotMatch(lastText(e), /キャンセル料|東京夜景/);
  post(e, postback('a=rsv_change&rid=' + encodeURIComponent('<script>')));
  assert.match(lastText(e), /ご予約を確認できませんでした/);
});

/* ---------- 9. オペレーターに相談（予約から） ---------- */

test('予約内容からオペレーターに相談：予約IDを添えて受付し、有人対応へ（自動返信停止）', () => {
  const e = env();
  sheetResv(e, USER);
  post(e, postback('a=inq_operator&rid=' + RID));
  assert.match(lastText(e), /🔖 対象の予約ID：SKY-20261201-A1B2C3/);
  post(e, text('日程を1週間後ろにずらせますか'));
  const row = e.rows('問い合わせ管理')[0];
  assert.equal(row['内容'], '【予約ID：' + RID + '（本人確認済み）】\n日程を1週間後ろにずらせますか');
  assert.equal(row['自動返信有効'], false);
  assert.match(row['備考'], /予約確認から/);
  const n0 = replies(e).length;
  post(e, [postback('a=rsv_start'), text(RID)]);
  assert.equal(replies(e).length, n0, '有人対応中は予約ID入力も割り込まない');
});

/* ---------- 例外・中断・重複 ---------- */

test('予約サイト API の障害時は安全なエラー案内（予約情報・内部エラーを出さない）、エラーログに記録', () => {
  const e = env({ api: true, apiDown: true });
  post(e, [postback('a=rsv_start'), text(RID)]);
  const t = lastText(e);
  assert.match(t, /ただいまご予約情報を確認できません/);
  assert.doesNotMatch(t, /503|reservation_api|Error/);
  assert.ok(e.rows('エラーログ').some((r) => /reservation_check\.lookup_failed/.test(r['エラー詳細・スタックトレース'])));
  assert.equal(e.cache.get('rsv:' + USER) || null, null);
});

test('予約ID入力中にリッチメニュー（お問い合わせ）や定型語を操作したら入力を中断', () => {
  const e = env();
  post(e, [postback('a=rsv_start'), postback('a=inq_start')]);
  assert.equal(e.cache.get('rsv:' + USER) || null, null);
  post(e, [postback('a=rsv_start'), text('FAQ')]);
  assert.equal(e.cache.get('rsv:' + USER) || null, null);
  assert.match(lastText(e), /よくあるご質問/);
  post(e, [postback('a=inq_cat&c=5'), postback('a=rsv_start')]);
  assert.equal(e.cache.get('inq:' + USER) || null, null, '予約確認を始めると問い合わせ入力を中断');
});

test('同じ Webhook イベントの重複受信は1回だけ処理（予約IDの入力を二重に処理しない）', () => {
  const e = env();
  sheetResv(e, USER);
  post(e, postback('a=rsv_start'));
  const evt = text(RID);
  post(e, evt);
  const n = replies(e).length;
  post(e, Object.assign({}, evt, { deliveryContext: { isRedelivery: true } }));
  assert.equal(replies(e).length, n);
});

test('予約サイト API の URL がキー送信先と一致しなければキーを送らない（設定エラーとして安全に案内）', () => {
  const e = env({ api: true });
  e.setSetting('RESERVATION_API_BASE_URL', 'https://evil.example');
  post(e, [postback('a=rsv_start'), text(RID)]);
  assert.match(lastText(e), /ただいまご予約情報を確認できません/);
  assert.equal(e.state.apiCalls.length, 0);
  assert.ok(!e.fetchCalls.some((c) => /evil\.example/.test(c.url)));
});

test('予約IDが本人の予約と確認できない場合は「お客様申告・本人未確認」と記録する（postback の予約IDを信用しない）', () => {
  const e = env();
  sheetResv(e, OTHER);
  post(e, [postback('a=inq_operator&rid=' + RID), text('この予約について')]);
  assert.match(e.rows('問い合わせ管理')[0]['内容'], /^【予約ID：SKY-20261201-A1B2C3（お客様申告・本人未確認）】/);
});

test('グループ・トークルームでは予約確認・問い合わせ受付を行わない（予約内容をグループに出さない）', () => {
  const e = env();
  sheetResv(e, USER);
  const group = (x) => Object.assign(x, { source: { type: 'group', groupId: 'C' + 'd'.repeat(32), userId: USER } });
  post(e, group(postback('a=rsv_start')));
  assert.match(lastText(e), /1対1/);
  assert.equal(e.cache.get('rsv:' + USER) || null, null);
  post(e, group(text('予約確認')));
  assert.match(lastText(e), /1対1/);
  e.ctx.setReservationState_(USER, { step: 'id', n: 0 }); // 1対1で入力待ちのまま、グループで発言
  post(e, group(text(RID)));
  assert.doesNotMatch(lastText(e), /東京夜景|2026-12-01/);
  post(e, group(postback('a=inq_cat&c=5')));
  assert.match(lastText(e), /1対1/);
  assert.equal(e.rows('問い合わせ管理').length, 0);
});

test('本人確認：+81 の電話番号は国内表記にそろえ、確認後の表示にもコース名・予約状況を含める', () => {
  const e = env({ api: true });
  post(e, [postback('a=rsv_start'), text(RID), text('+81 90-1234-5678')]);
  const link = e.state.apiCalls.find((c) => /\/line\/link$/.test(c.url));
  assert.equal(link.body.contact, '09012345678');
  assert.match(lastText(e), /コース：15分コース[\s\S]*予約ステータス：予約確定/);
});

/* ---------- 2026-11-06：本人確認方式・シート連携の追加確認 ---------- */

const errorRows = (e) => (e.sheets['エラーログ'] ? e.rows('エラーログ') : []);

test('本人確認方式が未設定（既定 OFF）なら、本人の予約でも内容を表示せずオペレーターへ案内（予約IDは添える）', () => {
  for (const mode of ['OFF', 'off', 'invalid']) {
    const e = mode === 'OFF' ? env({ mode: 'OFF' }) : env({ mode });
    sheetResv(e, USER);
    post(e, postback('a=rsv_start'));
    post(e, text(RID));
    const m = last(e)[0];
    assert.doesNotMatch(m.text, /東京夜景フライト|予約ステータス|2026-12-01/, mode);
    assert.match(m.text, /準備中/);
    assert.deepEqual(qr(m).map((a) => a.data), ['a=inq_operator&rid=' + RID]);
    assert.equal(e.cache.get('rsv:' + USER) || null, null);
    // 予約変更・キャンセルの postback でも表示しない
    post(e, postback('a=rsv_change&rid=' + RID));
    assert.match(lastText(e), /準備中/);
    post(e, postback('a=rsv_cancel_req&rid=' + RID));
    assert.match(lastText(e), /準備中/);
  }
  // 設定確認で「未設定」と表示する
  const e2 = env({ mode: 'OFF' });
  assert.ok(JSON.stringify(e2.ctx.checkConfig_().missing).includes('RESERVATION_CHECK_MODE'));
});

test('予約IDが重複している（同じ予約IDの行が複数）場合は、どの行も表示せずエラーログに記録', () => {
  const e = env();
  sheetResv(e, USER, '予約確定');
  sheetResv(e, USER, 'キャンセル');
  post(e, postback('a=rsv_start'));
  post(e, text(RID));
  assert.doesNotMatch(lastText(e), /東京夜景フライト|予約ステータス/);
  assert.match(lastText(e), /確認できませんでした/);
  assert.ok(errorRows(e).some((r) => /同じ予約IDの行が 2 行/.test(JSON.stringify(r))));
  // 別の LINE アカウントの行と重複していても表示しない
  const e2 = env();
  sheetResv(e2, USER);
  sheetResv(e2, OTHER);
  post(e2, postback('a=rsv_start'));
  post(e2, text(RID));
  assert.doesNotMatch(lastText(e2), /東京夜景フライト/);
});

test('予約管理の LINEユーザーID が空欄の予約は表示しない（予約IDだけでは開示しない）', () => {
  const e = env();
  sheetResv(e, '');
  post(e, postback('a=rsv_start'));
  post(e, text(RID));
  assert.doesNotMatch(lastText(e), /東京夜景フライト/);
  assert.match(lastText(e), /確認できませんでした/);
});

test('予約管理シートがない・必要な列がない場合は「確認できません」と案内し、エラーログに記録（予約情報は出さない）', () => {
  const e = env();
  delete e.sheets['予約管理'];
  post(e, postback('a=rsv_start'));
  post(e, text(RID));
  assert.match(lastText(e), /ただいまご予約情報を確認できません/);
  assert.ok(errorRows(e).length >= 1);
  const e2 = env();
  e2.sheets['予約管理'].data[0] = ['予約ID', 'プラン名'];
  e2.sheets['予約管理'].data.push([RID, '東京夜景フライト']);
  post(e2, postback('a=rsv_start'));
  post(e2, text(RID));
  assert.match(lastText(e2), /ただいまご予約情報を確認できません/);
  assert.ok(errorRows(e2).some((r) => /LINEユーザーID/.test(JSON.stringify(r))), '不足列をエラーログに記録');
});

test('同じ応答トークンには2回返信しない', () => {
  const e = env();
  const t = tok();
  e.ctx.replyMessage_(t, 'a');
  e.ctx.replyMessage_(t, 'b');
  assert.equal(e.linePosts('/v2/bot/message/reply').filter((c) => c.json.replyToken === t).length, 1);
});

test('問い合わせの入力待ちと予約確認の入力待ちは混在しない（後から開始した方だけ有効）', () => {
  const e = env();
  sheetResv(e, USER);
  post(e, postback('a=inq_cat&c=5')); // その他のお問い合わせ（入力待ち）
  post(e, postback('a=rsv_start'));   // 予約確認に切り替え
  assert.equal(e.cache.get('inq:' + USER) || null, null);
  post(e, text(RID));
  assert.match(lastText(e), /予約ID：SKY-20261201-A1B2C3/);
  assert.equal(e.rows('問い合わせ管理').length, 0, '予約IDを問い合わせとして受け付けない');
  post(e, postback('a=rsv_start'));
  post(e, postback('a=inq_cat&c=5')); // 問い合わせに切り替え
  assert.equal(e.cache.get('rsv:' + USER) || null, null);
  post(e, text(RID));
  assert.equal(e.rows('問い合わせ管理').length, 1, '問い合わせとして受付');
  assert.doesNotMatch(lastText(e), /予約ステータス/);
});
