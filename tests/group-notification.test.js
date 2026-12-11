'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { createGasEnv, reservationEnvelope } = require('./helpers/gas-env');

const group = 'C' + '1'.repeat(32);
const testGroup = 'C' + 'a'.repeat(32);
const id = 'c' + 'a'.repeat(24);
const eventId = 'c' + 'b'.repeat(24);
const adminBase = 'https://admin.example.com/admin/reservations';
const key = crypto.randomUUID();
const secret = 'mock-secret';
const operationsKey = 'cmx30fzvt0001s601z0d14aew';
const staffDenied = { outcome: 'FAILED', error: 'STAFF_LIVE_NOT_PERMITTED' };
const hour = 60 * 60 * 1000;

function setup(types = ['REQUEST_RECEIVED'], options = {}) {
  const route = { groupId: group, enabled: true, events: types, scopes: [{ regionId: 'tokyo', operatorId: 'operator-a' }] };
  const env = createGasEnv({
    extraFiles: options.testBuild ? [path.join(__dirname, '../src/test-env/TestEnv.gs')] : [],
    scriptId: options.scriptId || 'mock-test-project',
    props: {
      LINE_CHANNEL_ACCESS_TOKEN: 'mock-token', RESERVATION_WEBHOOK_SECRET: secret,
      ADMIN_USERS: 'owner@example.com', SPREADSHEET_ID: 'mock-sheet',
      GROUP_NOTIFICATION_TEST_GROUP_ID: testGroup,
      GROUP_NOTIFICATION_ROUTES: JSON.stringify({ 'tokyo-a': route }),
      GROUP_NOTIFICATION_ADMIN_BASE_URL: adminBase
    }
  });
  env.ctx.SpreadsheetApp.flush = () => {};
  const routeVersion = routeUuid(['group-notification-v2', group, adminBase]);
  const payload = {
    payloadVersion: 1, channel: 'LINE', audience: 'OPERATIONS', type: 'REQUEST_RECEIVED',
    reservationId: id, eventId, eventKey: id + ':REQUEST_RECEIVED', occurredAt: new Date().toISOString(),
    recipientKey: 'tokyo-a', routeVersion, retryKey: key,
    safeSnapshot: { number: 'SS-20300101-AB2CD3', flightAt: '2030-01-01T09:00:00.000Z', passengers: 2, total: '98000',
      regionId: 'tokyo', region: '東京', operatorId: 'operator-a', plan: '東京夜景周遊', options: [{ name: '花束', quantity: 2 }],
      customer: { name: 'PRIVATE NAME', email: 'private@example.com' }, managementReason: 'PRIVATE REASON' }
  };
  function request(data = payload, signingSecret = secret, ts = Date.now()) {
    const raw = JSON.stringify(data);
    const sig = crypto.createHmac('sha256', signingSecret).update('group_notification.v1.' + ts + '.' + raw).digest('hex');
    return { kind: 'group_notification', ts, payload: raw, sig };
  }
  return { env, payload, request, route };
}

test('operations deployment guide names the version reported by the GAS web app', () => {
  const { env } = setup();
  const health = JSON.parse(env.ctx.doGet().getContent());
  const guide = fs.readFileSync(path.join(__dirname, '../docs/deployment-group-notification-20261210.md'), 'utf8');
  const expectedBuild = guide.match(/Web アプリ版表示で `([^`]+)` を確認する/);
  assert.ok(expectedBuild, 'deployment guide must record the expected web app build');
  assert.equal(expectedBuild[1], health.build);
});

test('staff LIVE deployment guide names the version reported by the GAS web app', () => {
  const { env } = setup();
  const { build } = JSON.parse(env.ctx.doGet().getContent());
  const guide = fs.readFileSync(path.join(__dirname, '../docs/deployment-staff-live-notification-20261210.md'), 'utf8');
  assert.equal(guide.match(/メイン GAS の `\/exec` の build `([^`]+)` を確認する/)?.[1], build);
});

test('LIFF deployment guide matches the GAS build and both static asset versions', () => {
  const { env } = setup();
  const { build } = JSON.parse(env.ctx.doGet().getContent());
  const guide = fs.readFileSync(path.join(__dirname, '../docs/deployment.md'), 'utf8');
  const html = fs.readFileSync(path.join(__dirname, '../src/web/booking/index.html'), 'utf8');
  assert.equal(guide.match(/GAS のビルド ID は `([^`]+)`/)?.[1], build);
  const staticVersion = guide.match(/LIFF の静的ファイル版は `([^`]+)`/)?.[1];
  assert.ok(staticVersion, 'deployment guide must record the LIFF static asset version');
  for (const file of ['app.js', 'style.css']) {
    assert.ok(html.includes(`"${file}?v=${staticVersion}"`), `${file} must use the documented static asset version`);
  }
});

test('group webhook is disabled by default and permits only signed, scoped operations delivery', () => {
  const { env, payload, request, route } = setup();
  assert.equal(env.doPost(request()).error, 'GROUP_DELIVERY_DISABLED');
  env.props.GROUP_NOTIFICATION_LIVE = 'ON';
  assert.equal(env.doPost({ ...request(), sig: 'bad' }).error, 'GROUP_REQUEST_UNAUTHORIZED');
  assert.equal(env.doPost(request({ ...payload, audience: 'CUSTOMER' })).error, 'GROUP_EVENT_INVALID');
  assert.equal(env.doPost(request({ ...payload, type: 'constructor' })).error, 'GROUP_EVENT_INVALID');
  assert.equal(env.doPost(request({ ...payload, reservationId: payload.safeSnapshot.number })).error, 'GROUP_EVENT_INVALID');
  assert.equal(env.doPost(request({ ...payload, eventKey: 'wrong:' + payload.type })).error, 'GROUP_EVENT_INVALID');
  assert.equal(env.doPost(request({ ...payload, eventId: undefined })).error, 'GROUP_EVENT_INVALID');
  assert.equal(env.doPost(request({ ...payload, eventId: crypto.randomUUID() })).error, 'GROUP_EVENT_INVALID');
  assert.equal(env.doPost(request({ ...payload, routeVersion: crypto.randomUUID() })).error, 'GROUP_ROUTE_UNAVAILABLE');
  assert.equal(env.doPost(request({ ...payload, recipientKey: 'tokyo-b' })).error, 'GROUP_ROUTE_UNAVAILABLE');
  assert.equal(env.doPost(request({ ...payload, type: 'REQUEST_APPROVED', eventKey: id + ':REQUEST_APPROVED' })).error, 'GROUP_ROUTE_UNAVAILABLE');
  assert.equal(env.doPost(request({ ...payload, safeSnapshot: { ...payload.safeSnapshot, operatorId: 'operator-b' } })).error, 'GROUP_ROUTE_UNAVAILABLE');
  env.props.GROUP_NOTIFICATION_ROUTES = JSON.stringify({ 'tokyo-a': { ...route, groupId: 'C' + '2'.repeat(32) } });
  assert.equal(env.doPost(request()).error, 'GROUP_ROUTE_UNAVAILABLE');
  env.props.GROUP_NOTIFICATION_ROUTES = JSON.stringify({ 'tokyo-a': route, duplicate: route });
  assert.equal(env.doPost(request()).error, 'GROUP_CONFIGURATION_INVALID');
  assert.equal(env.linePosts('/message/push').length, 0);
});

test('production allows no dedicated test group and validates an optional exclusion', () => {
  const { env, payload, request, route } = setup();
  assert.equal(env.props.GROUP_NOTIFICATION_TEST, undefined);
  env.props.GROUP_NOTIFICATION_LIVE = 'ON';
  env.props.GROUP_NOTIFICATION_TEST_GROUP_ID = 'invalid-group-id';
  assert.equal(env.doPost(request()).error, 'GROUP_CONFIGURATION_INVALID');
  env.props.GROUP_NOTIFICATION_TEST_GROUP_ID = testGroup;
  const groupId = testGroup.toUpperCase();
  env.props.GROUP_NOTIFICATION_ROUTES = JSON.stringify({ [payload.recipientKey]: { ...route, groupId } });
  assert.equal(env.doPost(request({ ...payload, routeVersion: env.ctx.groupNotificationRouteVersion_(groupId, adminBase) })).error,
    'GROUP_CONFIGURATION_INVALID');
  assert.equal(env.linePosts('/message/push').length, 0);
  delete env.props.GROUP_NOTIFICATION_TEST_GROUP_ID;
  env.props.GROUP_NOTIFICATION_ROUTES = JSON.stringify({ [payload.recipientKey]: route });
  assert.equal(env.doPost(request()).outcome, 'ACCEPTED');
});

test('BACK retry preserves the group, payload and retry UUID; only 409 with acceptance ID confirms delivery', () => {
  const { env, payload, request } = setup();
  env.props.GROUP_NOTIFICATION_LIVE = 'ON';
  const accepted = new Set();
  env.setFetch((_, params) => {
    if (!accepted.size) return { code: 503, body: '{}', headers: { 'rEtRy-AfTeR': '90' } };
    if (accepted.has(params.headers['X-Line-Retry-Key'])) {
      return { code: 409, body: '{}', headers: { 'X-Line-Accepted-Request-Id': 'request-accepted' } };
    }
    return { code: 409, body: '{}' };
  });

  const failed = env.doPost(request());
  assert.equal(failed.outcome, 'RETRY');
  assert.equal(failed.delayMs, 90000);
  accepted.add(key); // LINE already accepted this UUID while the caller was awaiting a response.
  const repeated = env.doPost(request());
  assert.equal(repeated.outcome, 'ACCEPTED');
  assert.equal(repeated.httpStatus, 409);
  assert.equal(repeated.acceptedId, 'request-accepted');
  const unverified = env.doPost(request({ ...payload, retryKey: crypto.randomUUID() }));
  assert.equal(unverified.outcome, 'UNKNOWN');
  assert.equal(unverified.httpStatus, 409);

  const [first, retry] = env.linePosts('/message/push');
  assert.deepEqual(first.json, retry.json);
  assert.equal(first.json.to, group);
  assert.equal(first.params.headers['X-Line-Retry-Key'], key);
  assert.equal(retry.params.headers['X-Line-Retry-Key'], key);
  const body = first.json.messages[0].text;
  for (const line of ['【新規予約受付】', payload.safeSnapshot.number, '地域：東京', '搭乗日：2030年01月01日',
    '搭乗時間：18:00', '人数：2名', '合計金額：98,000円', 'オプション：花束 × 2', '状態：承認待ち', adminBase + '/' + id]) {
    assert.ok(body.includes(line), line);
  }
  assert.doesNotMatch(body, /PRIVATE|private@example/);
  assert.equal(env.rows('送信ログ').length, 0);
});

const testAdminBase = 'https://test.example.com/admin/payjp-test/reservation';
const testRecipientKey = 'staff-test';

function staffBooking({ env, payload }) {
  Object.assign(env.props, {
    GROUP_NOTIFICATION_LIVE: 'OFF',
    GROUP_NOTIFICATION_TEST: 'ON',
    GROUP_NOTIFICATION_TEST_RECIPIENT_KEY: testRecipientKey,
    GROUP_NOTIFICATION_ADMIN_BASE_URL: testAdminBase
  });
  return { ...payload, recipientKey: testRecipientKey,
    safeSnapshot: { ...payload.safeSnapshot, test: true },
    routeVersion: env.ctx.groupNotificationRouteVersion_(testGroup, testAdminBase) };
}

test('test build rejects signed staff notifications without a boolean true marker', () => {
  const fixture = setup(undefined, { testBuild: true });
  const { env, request } = fixture;
  const receipt = staffBooking(fixture);
  env.setFetch(() => ({ code: 200, body: { basicId: '@test' } }));
  for (const marker of [false, undefined, 'true']) {
    const event = { ...receipt, safeSnapshot: { ...receipt.safeSnapshot, test: marker } };
    assert.deepEqual(env.doPost(request(event)), { outcome: 'FAILED', error: 'GROUP_ROUTE_UNAVAILABLE' });
  }
  assert.equal(env.linePosts('/v2/bot/').length, 0);
});

test('LIVE rejects a signed test event with a valid production route', () => {
  const { env, payload, request } = setup();
  env.props.GROUP_NOTIFICATION_LIVE = 'ON';
  const event = { ...payload, safeSnapshot: { ...payload.safeSnapshot, test: true } };
  assert.deepEqual(env.doPost(request(event)), { outcome: 'FAILED', error: 'GROUP_ROUTE_UNAVAILABLE' });
  assert.equal(env.linePosts('/v2/bot/').length, 0);

  for (const marker of [false, undefined]) {
    const liveEvent = { ...payload, safeSnapshot: { ...payload.safeSnapshot, test: marker } };
    assert.equal(env.doPost(request(liveEvent)).outcome, 'ACCEPTED');
  }
  assert.deepEqual(env.linePosts('/message/push').map((push) => push.json.to), [group, group]);
});

test('signed staff receipt and approval share one SS number and are retried only on the test group', () => {
  const fixture = setup(undefined, { testBuild: true });
  const { env, request } = fixture;
  const receipt = staffBooking(fixture);
  const approval = { ...receipt, type: 'REQUEST_APPROVED', eventKey: id + ':REQUEST_APPROVED',
    eventId: 'c' + 'd'.repeat(24), retryKey: crypto.randomUUID() };
  const accepted = new Set();
  let temporaryFailure = true;
  env.setFetch((url, params) => {
    if (url.endsWith('/bot/info')) return { code: 200, body: { basicId: '@test' } };
    const retryKey = params.headers['X-Line-Retry-Key'];
    if (temporaryFailure) {
      temporaryFailure = false;
      return { code: 503, body: '{}' };
    }
    if (accepted.has(retryKey)) {
      return { code: 409, body: '{}', headers: { 'X-Line-Accepted-Request-Id': 'staff-accepted' } };
    }
    accepted.add(retryKey);
    return { code: 200, body: '{}' };
  });

  assert.equal(env.doPost(request(receipt)).outcome, 'RETRY');
  assert.equal(env.doPost(request(receipt)).outcome, 'ACCEPTED');
  assert.equal(env.doPost(request(receipt)).acceptedId, 'staff-accepted');
  assert.equal(env.doPost(request(approval)).outcome, 'ACCEPTED');
  assert.equal(env.doPost(request(approval)).acceptedId, 'staff-accepted');
  const [failed, sentReceipt, repeatedReceipt, sentApproval, repeatedApproval] = env.linePosts('/message/push');
  assert.deepEqual(failed.json, sentReceipt.json);
  assert.deepEqual(sentReceipt.json, repeatedReceipt.json);
  assert.deepEqual(sentApproval.json, repeatedApproval.json);
  for (const call of [failed, sentReceipt, repeatedReceipt, sentApproval, repeatedApproval]) {
    assert.equal(call.json.to, testGroup);
    assert.match(call.json.messages[0].text, /予約番号：SS-20300101-AB2CD3/);
    assert.ok(call.json.messages[0].text.includes(testAdminBase + '/' + id));
    assert.doesNotMatch(call.json.messages[0].text, /PRIVATE|private@example/);
  }
  for (const call of [failed, sentReceipt, repeatedReceipt]) {
    assert.equal(call.params.headers['X-Line-Retry-Key'], receipt.retryKey);
    assert.match(call.json.messages[0].text, /^【テスト】【新規予約受付】[\s\S]*状態：承認待ち\n管理者の承認後に予約が確定します。/);
  }
  for (const call of [sentApproval, repeatedApproval]) {
    assert.equal(call.params.headers['X-Line-Retry-Key'], approval.retryKey);
    assert.match(call.json.messages[0].text, /^【テスト】【予約確定】[\s\S]*状態：予約確定/);
  }
  assert.equal(accepted.size, 2);
  assert.equal(env.rows('送信ログ').length, 0);
});

test('signed staff route refuses the production build, routes, channel and conflicting modes', () => {
  const fixture = setup(undefined, { testBuild: true });
  const { env, payload, request } = fixture;
  const receipt = staffBooking(fixture);
  const productionBuild = setup();
  staffBooking(productionBuild);
  assert.equal(productionBuild.env.doPost(request(receipt)).error, 'GROUP_DELIVERY_DISABLED');
  assert.equal(env.doPost({ ...request(receipt), sig: 'bad' }).error, 'GROUP_REQUEST_UNAUTHORIZED');
  for (const invalid of [
    { ...payload, safeSnapshot: receipt.safeSnapshot },
    { ...receipt, recipientKey: payload.recipientKey },
    { ...receipt, routeVersion: env.ctx.groupNotificationRouteVersion_(group, testAdminBase) },
    { ...receipt, safeSnapshot: { ...receipt.safeSnapshot, number: 'SS-invalid' } },
    { ...receipt, type: 'REQUEST_REJECTED', eventKey: id + ':REQUEST_REJECTED' }
  ]) {
    assert.equal(env.doPost(request(invalid)).error, 'GROUP_ROUTE_UNAVAILABLE');
  }
  env.setFetch(() => ({ code: 200, body: { basicId: env.ctx.TEST_ENV.PROD_BASIC_ID } }));
  assert.equal(env.doPost(request(receipt)).error, 'GROUP_CONFIGURATION_INVALID');
  env.props.GROUP_NOTIFICATION_LIVE = 'ON';
  assert.equal(env.doPost(request(receipt)).error, 'GROUP_CONFIGURATION_INVALID');
  env.props.GROUP_NOTIFICATION_TEST = 'OFF';
  env.props.GROUP_NOTIFICATION_ADMIN_BASE_URL = adminBase;
  assert.equal(env.doPost(request(payload)).error, 'GROUP_CONFIGURATION_INVALID');
  assert.equal(env.linePosts('/message/push').length, 0);
  assert.equal(productionBuild.env.linePosts('/message/push').length, 0);
});

test('signed staff route blocks a matching WEB and GAS destination in the production routes', () => {
  const fixture = setup(undefined, { testBuild: true });
  const { env, request, route } = fixture;
  const receipt = staffBooking(fixture);
  env.props.GROUP_NOTIFICATION_TEST_GROUP_ID = group;
  env.props.GROUP_NOTIFICATION_TEST_RUN_ID = 'operations-destination';
  receipt.routeVersion = env.ctx.groupNotificationRouteVersion_(group, testAdminBase);
  env.setFetch((url) => url.endsWith('/bot/info')
    ? { code: 200, body: { basicId: '@test' } }
    : { code: 200, body: {} });

  for (const routes of ['', '{}', '{', JSON.stringify({ operations: { ...route, enabled: false } })]) {
    env.props.GROUP_NOTIFICATION_ROUTES = routes;
    assert.deepEqual(env.doPost(request(receipt)), { outcome: 'FAILED', error: 'GROUP_CONFIGURATION_INVALID' });
  }
  env.props.GROUP_NOTIFICATION_TEST_GROUP_ID = 'C' + 'A'.repeat(32);
  receipt.routeVersion = env.ctx.groupNotificationRouteVersion_(env.props.GROUP_NOTIFICATION_TEST_GROUP_ID, testAdminBase);
  env.props.GROUP_NOTIFICATION_ROUTES = JSON.stringify({ operations: { ...route, groupId: testGroup } });
  assert.deepEqual(env.doPost(request(receipt)), { outcome: 'FAILED', error: 'GROUP_CONFIGURATION_INVALID' });
  assert.equal(env.linePosts('/v2/bot/').length, 0);
  assert.throws(() => env.ctx.runGroupNotificationTest(), /テスト専用 GAS のグループ/);
  assert.equal(env.linePosts('/message/push').length, 0);
});

test('a token change during channel verification cannot send a test push with the new token', () => {
  for (const synthetic of [false, true]) {
    const fixture = setup(undefined, { testBuild: true });
    const { env } = fixture;
    const receipt = staffBooking(fixture);
    env.props.GROUP_NOTIFICATION_TEST_RUN_ID = 'test-run-rotated-during-check';
    env.setFetch((url, params) => {
      if (url.endsWith('/bot/info')) {
        assert.equal(params.headers.Authorization, 'Bearer mock-token');
        env.props.LINE_CHANNEL_ACCESS_TOKEN = 'unverified-token';
        return { code: 200, body: { basicId: '@test' } };
      }
      return { code: 200, body: {} };
    });

    if (synthetic) {
      assert.equal(env.ctx.runGroupNotificationTest().result, '対象なし');
      assert.equal(env.linePosts('/message/push').length, 0);
    } else {
      assert.equal(env.doPost(fixture.request(receipt)).outcome, 'ACCEPTED');
      assert.deepEqual(env.linePosts('/message/push').map(call => call.params.headers.Authorization), ['Bearer mock-token']);
    }
  }
});

test('one unscoped route sends every BACK operations event without geographic identifiers', () => {
  const types = ['REQUEST_RECEIVED', 'REQUEST_APPROVED', 'REQUEST_REJECTED', 'REQUEST_EXPIRED', 'RESERVATION_CHANGE_REQUESTED',
    'RESERVATION_CHANGED', 'ADDITIONAL_PAYMENT_REQUESTED', 'ADDITIONAL_PAYMENT_COMPLETED',
    'RESERVATION_CANCEL_REQUESTED', 'RESERVATION_CANCELLED', 'REFUND_COMPLETED',
    'PAYMENT_FAILED', 'PAYMENT_REVIEW_REQUIRED', 'FLIGHT_REMINDER', 'FLIGHT_CANCELLED'];
  const titles = ['新規予約受付', '予約確定', '予約否認', '予約申請失効', '予約変更申請', '予約変更確定',
    '追加決済依頼', '追加決済完了', 'キャンセル申請', 'キャンセル確定', '返金完了', '決済失敗',
    '決済状態不明', '搭乗前日', '天候・運航中止'];
  const { env, payload, request, route } = setup(types);
  env.props.GROUP_NOTIFICATION_LIVE = 'ON';
  env.props.GROUP_NOTIFICATION_ROUTES = JSON.stringify({ [payload.recipientKey]: { ...route, scopes: [{}] } });
  const { regionId, operatorId, ...unscoped } = payload.safeSnapshot;
  types.forEach((type, i) => {
    const number = ['SKY-20300101-AA1234', 'TEST-001', 'SS-20300101-AB2CD3'][i % 3];
    const snapshot = { ...unscoped, number, before: { passengers: 1, total: '85000', email: 'private@example.com' },
      after: { passengers: 2, total: '98000' }, paymentAmount: '13000', refund: '98000', cancelled: true,
      refundType: '全額', paymentToken: 'private-payment-token' };
    const eventId = type === 'FLIGHT_REMINDER' ? crypto.randomUUID() : 'c' + String(i).padStart(24, '0');
    const result = env.doPost(request({ ...payload, eventId,
      type, eventKey: id + ':' + type + ':revision-1', safeSnapshot: snapshot, retryKey: crypto.randomUUID() }));
    assert.equal(result.outcome, 'ACCEPTED');
    const pushes = env.linePosts('/message/push');
    assert.equal(pushes.length, i + 1);
    const { to, messages } = pushes[i].json;
    assert.equal(to, group);
    assert.equal(messages.length, 1);
    const body = messages[0].text;
    assert.ok(body.startsWith('【' + titles[i] + '】'));
    assert.ok(body.includes('予約番号：' + number));
    assert.doesNotMatch(body, /private@example|private-payment-token/);
    assert.equal(body.includes('追加決済完了：13,000円'), type === 'RESERVATION_CHANGED');
    assert.equal(body.includes('追加決済額：13,000円'), type.startsWith('ADDITIONAL_PAYMENT_'));
    if (type === 'RESERVATION_CHANGED') assert.match(body, /変更前\n人数：1名[\s\S]*変更後\n人数：2名/);
    if (type === 'REFUND_COMPLETED') assert.match(body, /全額返金額：98,000円\n予約もキャンセルされました/);
  });
  for (const type of ['NOTIFICATION_SEND_FAILED', 'ADMIN_NOTIFICATION_TEST']) {
    assert.equal(env.doPost(request({ ...payload, type, eventKey: id + ':' + type })).error, 'GROUP_EVENT_INVALID');
  }
  assert.equal(env.linePosts('/message/push').length, types.length);
});

test('BACK refund errors distinguish failed and unconfirmed refunds from payment failures', () => {
  const { env, payload, request } = setup(['PAYMENT_FAILED', 'PAYMENT_REVIEW_REQUIRED']);
  env.props.GROUP_NOTIFICATION_LIVE = 'ON';
  const cases = [
    ['PAYMENT_FAILED', 'REFUND_FAILED', '返金手続き失敗', '返金未完了（支払い確定済み）'],
    ['PAYMENT_FAILED', 'CHANGE_REFUND_FAILED', '返金手続き失敗', '返金未完了（支払い確定済み）'],
    ['PAYMENT_REVIEW_REQUIRED', 'REFUND_RESULT_UNKNOWN', '返金状態不明', '返金結果の照合が必要'],
    ['PAYMENT_REVIEW_REQUIRED', 'CHANGE_REFUND_UNKNOWN', '返金状態不明', '返金結果の照合が必要'],
    ['PAYMENT_FAILED', undefined, '決済失敗', '決済失敗'],
    ['PAYMENT_REVIEW_REQUIRED', undefined, '決済状態不明', '決済の照合が必要']
  ];
  for (const [type, errorCode, title, status] of cases) {
    const eventKey = id + ':' + type + (errorCode === 'CHANGE_REFUND_UNKNOWN' ? ':' + crypto.randomUUID() : '');
    assert.equal(env.doPost(request({ ...payload, type, eventKey,
      retryKey: crypto.randomUUID(), safeSnapshot: { ...payload.safeSnapshot, errorCode } })).outcome, 'ACCEPTED');
    const lines = env.linePosts('/message/push').at(-1).json.messages[0].text.split('\n');
    assert.equal(lines[0], '【' + title + '】');
    assert.ok(lines.includes('状態：' + status));
  }
});

test('successful test sends once per run ID and only to the isolated group', () => {
  const { env } = setup(undefined, { testBuild: true });
  assert.throws(() => env.ctx.runGroupNotificationTest());
  env.props.GROUP_NOTIFICATION_TEST = 'ON';
  env.props.GROUP_NOTIFICATION_TEST_GROUP_ID = testGroup;
  env.props.GROUP_NOTIFICATION_TEST_RUN_ID = 'test-run-1';
  env.setUser('unregistered@example.com');
  assert.throws(() => env.ctx.runGroupNotificationTest());
  env.setUser('owner@example.com');
  env.setFetch(() => ({ code: 200, body: { basicId: '@686mdyho' } }));
  assert.throws(() => env.ctx.runGroupNotificationTest());
  env.setFetch(() => ({ code: 200, body: {} }));
  assert.throws(() => env.ctx.runGroupNotificationTest());
  env.setFetch(() => ({ code: 200, body: { basicId: '@test' } }));
  assert.equal(env.ctx.runGroupNotificationTest().result, '成功');
  assert.equal(env.ctx.runGroupNotificationTest().duplicate, true);
  assert.equal(env.rows('送信ログ').length, 1);
  assert.equal(env.rows('送信ログ')[0]['イベントID'], 'group-notification-test:test-run-1');
  const [sent] = env.linePosts('/message/push');
  assert.equal(sent.json.to, testGroup);
  assert.match(sent.json.messages[0].text, /^【テスト】.*\n\n予約番号：TEST-000001/);
  assert.equal(env.linePosts('/message/push').length, 1);
});

const combinedCases = [
  { type: 'REQUEST_APPROVED', title: '予約確定', fields: {}, lines: ['状態：予約確定'] },
  { type: 'FLIGHT_REMINDER', title: '搭乗前日', fields: {}, lines: ['状態：搭乗予定'] },
  { type: 'RESERVATION_CHANGE_REQUESTED', title: '予約変更申請', fields: { paymentAmount: '13000' },
    lines: ['追加決済依頼：13,000円', '状態：変更申請確認待ち'] },
  { type: 'RESERVATION_CANCELLED', title: 'キャンセル確定', fields: { refund: '98000', refundType: '全額' },
    lines: ['全額返金額：98,000円', '状態：キャンセル確定'] },
  { type: 'FLIGHT_CANCELLED', title: '天候・運航中止', fields: { refund: '40000', refundType: '一部' },
    lines: ['一部返金額：40,000円', '状態：運航中止確定'] }
];

for (const { type, title, fields, lines } of combinedCases) {
  test(`${type} sends one message through runGroupNotificationTest and the signed adapter`, () => {
    const { env } = setup([type], { testBuild: true });
    env.props.GROUP_NOTIFICATION_TEST = 'ON';
    env.props.GROUP_NOTIFICATION_TEST_GROUP_ID = testGroup;
    env.props.GROUP_NOTIFICATION_TEST_RUN_ID = 'test-run-' + type;
    env.props.GROUP_NOTIFICATION_TEST_EVENT_TYPE = type;
    env.setFetch((url) => url.endsWith('/bot/info')
      ? { code: 200, body: { basicId: '@test' } }
      : { code: 200, body: '{}' });

    assert.equal(env.ctx.runGroupNotificationTest().result, '成功');
    assert.equal(env.ctx.runGroupNotificationTest().duplicate, true);
    const [testSend] = env.linePosts('/message/push');
    assert.equal(env.linePosts('/message/push').length, 1);
    assert.equal(testSend.json.to, testGroup);
    assert.equal(testSend.json.messages.length, 1);
    const testText = testSend.json.messages[0].text.split('\n');
    assert.equal(testText[0], `【テスト】【${title}】`);
    for (const line of lines) assert.ok(testText.includes(line), line);

    const [row] = env.rows('送信ログ');
    const { env: liveEnv, payload, request } = setup([type]);
    const event = { ...payload, type, eventKey: `${id}:${type}:2030-01-01`,
      safeSnapshot: { ...payload.safeSnapshot, ...fields } };
    liveEnv.props.GROUP_NOTIFICATION_LIVE = 'ON';
    if (type === 'FLIGHT_REMINDER') {
      assert.match(row['イベントID'], /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i);
      event.eventId = row['イベントID'];
      assert.equal(liveEnv.doPost(request({ ...event, eventId: 'not-a-uuid' })).error, 'GROUP_EVENT_INVALID');
      assert.equal(liveEnv.doPost(request({ ...event, retryKey: id })).error, 'GROUP_EVENT_INVALID');
    }

    assert.equal(liveEnv.doPost(request(event)).outcome, 'ACCEPTED');
    const pushes = liveEnv.linePosts('/message/push');
    assert.equal(pushes.length, 1);
    const [liveSend] = pushes;
    assert.equal(liveSend.json.to, group);
    assert.equal(liveSend.json.messages.length, 1);
    assert.equal(liveSend.params.headers['X-Line-Retry-Key'], key);
    const liveText = liveSend.json.messages[0].text.split('\n');
    assert.equal(liveText[0], `【${title}】`);
    for (const line of lines) assert.ok(liveText.includes(line), line);

    if (type === 'FLIGHT_REMINDER' || type === 'REQUEST_APPROVED') return;
    const amountFields = type === 'RESERVATION_CHANGE_REQUESTED' ? { paymentAmount: '0' } : { refund: null, refundType: fields.refundType };
    assert.equal(liveEnv.doPost(request({ ...event, retryKey: crypto.randomUUID(),
      safeSnapshot: { ...payload.safeSnapshot, ...amountFields } })).outcome, 'ACCEPTED');
    const withoutAmount = liveEnv.linePosts('/message/push').at(-1).json.messages[0].text;
    assert.doesNotMatch(withoutAmount, /追加決済依頼：|返金額：/);
  });
}

test('test ledger obeys Retry-After and retries with the same body and key without contacting production groups', () => {
  const { env } = setup(undefined, { testBuild: true });
  env.props.GROUP_NOTIFICATION_TEST = 'ON';
  env.props.GROUP_NOTIFICATION_TEST_GROUP_ID = testGroup;
  env.props.GROUP_NOTIFICATION_TEST_RUN_ID = 'test-run-retry';
  env.setFetch((url) => url.endsWith('/bot/info')
    ? { code: 200, body: { basicId: '@test' } }
    : { code: 429, body: '{}', headers: { 'Retry-After': '90' } });
  assert.equal(env.ctx.runGroupNotificationTest().result, '失敗(再試行待ち)');
  const [row] = env.rows('送信ログ');
  assert.ok(Date.parse(row['次回試行日時']) - Date.parse(row['送信日時']) >= 90000);
  assert.equal(env.ctx.retryFailedSends_().processed, 0);
  env.ctx.Date = class extends Date {
    static now() { return Date.parse(row['次回試行日時']) + 1; }
  };
  env.setFetch(() => ({ code: 409, body: '{}', headers: { 'X-Line-Accepted-Request-Id': 'request-test' } }));
  assert.equal(env.ctx.retryFailedSends_().processed, 1);
  assert.equal(env.rows('送信ログ')[0]['結果'], '成功');
  const [first, retry] = env.linePosts('/message/push');
  assert.deepEqual(first.json, retry.json);
  assert.equal(first.params.headers['X-Line-Retry-Key'], retry.params.headers['X-Line-Retry-Key']);
  assert.equal(first.json.to, testGroup);
  assert.equal(env.mails.length, 0);
});

test('test retry stops when the channel token changes', () => {
  const { env } = setup(undefined, { testBuild: true });
  env.props.GROUP_NOTIFICATION_TEST = 'ON';
  env.props.GROUP_NOTIFICATION_TEST_GROUP_ID = testGroup;
  env.props.GROUP_NOTIFICATION_TEST_RUN_ID = 'test-run-rotated';
  env.setFetch((url) => url.endsWith('/bot/info')
    ? { code: 200, body: { basicId: '@test' } }
    : { code: 503, body: '{}' });
  assert.equal(env.ctx.runGroupNotificationTest().result, '失敗(再試行待ち)');
  const next = Date.parse(env.rows('送信ログ')[0]['次回試行日時']);
  env.ctx.Date = class extends Date {
    static now() { return next + 1; }
  };
  env.props.LINE_CHANNEL_ACCESS_TOKEN = 'other-token';
  assert.equal(env.ctx.retryFailedSends_().processed, 1);
  assert.equal(env.rows('送信ログ')[0]['結果'], '対象なし');
  assert.equal(env.linePosts('/message/push').length, 1);
});

test('test history stops after six attempts and uses one LINE retry key', () => {
  const { env } = setup(undefined, { testBuild: true });
  env.props.GROUP_NOTIFICATION_TEST = 'ON';
  env.props.GROUP_NOTIFICATION_TEST_GROUP_ID = testGroup;
  env.props.GROUP_NOTIFICATION_TEST_RUN_ID = 'test-run-cap';
  const start = Date.now();
  let now = start;
  env.ctx.Date = class extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  };
  env.setFetch((url) => url.endsWith('/bot/info')
    ? { code: 200, body: { basicId: '@test' } }
    : { code: 503, body: '{}', headers: { 'Retry-After': '90' } });
  assert.equal(env.ctx.runGroupNotificationTest().result, '失敗(再試行待ち)');
  for (let attempt = 1; attempt <= 5; attempt++) {
    now = Date.parse(env.rows('送信ログ')[0]['次回試行日時']);
    assert.equal(env.ctx.retryFailedSends_().processed, 1);
  }
  const [row] = env.rows('送信ログ');
  assert.equal(row['結果'], '確認待ち');
  assert.equal(row['再試行回数'], 5);
  assert.equal(row['次回試行日時'], '');
  now += 24 * 60 * 60 * 1000;
  assert.equal(env.ctx.retryFailedSends_().processed, 0);
  assert.equal(env.ctx.runGroupNotificationTest().duplicate, true);
  const pushes = env.linePosts('/message/push');
  assert.equal(pushes.length, 6);
  assert.equal(new Set(pushes.map((push) => push.params.headers['X-Line-Retry-Key'])).size, 1);
});

test('group adapter distinguishes a transient rate limit from monthly quota', () => {
  const { env, request } = setup();
  env.props.GROUP_NOTIFICATION_LIVE = 'ON';
  env.setFetch(() => ({ code: 429, body: '{}', headers: { 'Retry-After': '120' } }));
  const transient = env.doPost(request());
  assert.equal(transient.outcome, 'RETRY');
  assert.equal(transient.error, 'LINE_RATE_LIMIT');
  assert.equal(transient.delayMs, 120000);
  env.setFetch(() => ({ code: 429, body: '{"message":"You have reached your monthly limit."}' }));
  const quota = env.doPost(request());
  assert.equal(quota.outcome, 'FAILED');
  assert.equal(quota.error, 'LINE_QUOTA');
});

function routeUuid(parts) {
  const hash = crypto.createHash('sha256').update(JSON.stringify(parts)).digest();
  hash[6] = (hash[6] & 0x0f) | 0x40;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  return hash.subarray(0, 16).toString('hex').replace(/^(........)(....)(....)(....)(............)$/, '$1-$2-$3-$4-$5');
}

function staffLiveFixture(options, now = Date.now()) {
  const { env, payload, route, request } = setup(['REQUEST_RECEIVED', 'REQUEST_APPROVED'], options);
  env.ctx.Date = class extends Date {
    static now() { return now; }
  };
  Object.assign(env.props, {
    GROUP_NOTIFICATION_LIVE: 'ON',
    GROUP_NOTIFICATION_STAFF_LIVE_FROM: new Date(now).toISOString(),
    GROUP_NOTIFICATION_STAFF_LIVE_UNTIL: new Date(now + hour).toISOString(),
    GROUP_NOTIFICATION_ROUTES: JSON.stringify({ [operationsKey]: route })
  });
  delete env.props.GROUP_NOTIFICATION_TEST_GROUP_ID;
  const event = {
    ...payload, occurredAt: new Date(now).toISOString(), routingPolicyVersion: 7, recipientKey: 'staff-live-line',
    safeSnapshot: { ...payload.safeSnapshot, total: '50', staffLive: true, test: true }
  };
  return { env, event, payload, route, now, request: (data = event, signingSecret = secret, ts = now) =>
    request(data, signingSecret, ts) };
}

test('staff LIVE rejects signed impossible dates and noncanonical UTC timestamps inside the window', () => {
  const now = Date.parse('2030-03-02T00:30:00.000Z');
  const { env, event, request } = staffLiveFixture(undefined, now);
  env.props.GROUP_NOTIFICATION_STAFF_LIVE_FROM = '2030-03-02T00:00:00.000Z';
  env.props.GROUP_NOTIFICATION_STAFF_LIVE_UNTIL = '2030-03-02T01:00:00.000Z';
  for (const occurredAt of [
    '2030-02-30T00:20:00Z', '2030-02-30T00:20:00.000Z', '2030-03-01T24:00:00.000Z',
    '2030-03-02T00:20:00Z', '2030-03-02T00:20:00.0Z', '2030-03-02T00:20:00.0000Z',
    '2030-03-02T00:20:00.000', '2030-03-02T09:20:00.000+09:00', '2030-03-02T00:20:00.000Z\n'
  ]) {
    assert.deepEqual(env.doPost(request({ ...event, occurredAt })), staffDenied, JSON.stringify(occurredAt));
  }
  assert.equal(env.fetchCalls.length, 0);
  assert.equal(env.doPost(request({ ...event, occurredAt: '2030-03-02T00:20:00.000Z' })).outcome, 'ACCEPTED');
  assert.equal(env.linePosts('/message/push').length, 1);
});

test('ordinary group notifications reject noncanonical and impossible event and flight timestamps', () => {
  const { env, payload, request } = setup();
  env.props.GROUP_NOTIFICATION_LIVE = 'ON';
  const invalidEvent = { outcome: 'FAILED', error: 'GROUP_EVENT_INVALID' };
  for (const value of ['2030-02-30T00:20:00.000Z', '2030-03-02T00:20:00Z', '2030-03-02T00:20:00.000+00:00']) {
    assert.deepEqual(env.doPost(request({ ...payload, occurredAt: value })), invalidEvent, value);
    assert.deepEqual(env.doPost(request({ ...payload, safeSnapshot: { ...payload.safeSnapshot, flightAt: value } })),
      invalidEvent, value);
  }
  assert.equal(env.fetchCalls.length, 0);
  assert.equal(env.doPost(request()).outcome, 'ACCEPTED');
});

test('legacy reservation webhook remains stopped while LIVE is OFF and rejects staff LIVE identifiers while ON', () => {
  const { env, event } = staffLiveFixture();
  const legacy = {
    eventId: 'legacy-stopped', eventType: 'BOOKING_RECEIVED',
    reservation: { reservationId: 'SKY-20300101-ABC123', lineUserId: 'U' + 'c'.repeat(32) }
  };
  env.props.GROUP_NOTIFICATION_LIVE = 'OFF';
  assert.deepEqual(env.doPost(reservationEnvelope(legacy, secret)), { ok: false, error: 'delivery_disabled' });
  env.props.GROUP_NOTIFICATION_LIVE = 'ON';
  for (const identifiers of [
    { staffLive: true }, { safeSnapshot: { staffLive: true } },
    { routingPolicyVersion: 7 }, { recipientKey: event.recipientKey }
  ]) {
    assert.deepEqual(env.doPost(reservationEnvelope({ ...legacy, ...identifiers }, secret)),
      { ok: false, error: 'staff_live_route_unavailable' });
  }
  assert.equal(env.rows('予約管理').length, 0);
  assert.equal(env.rows('送信ログ').length, 0);
  assert.equal(env.fetchCalls.length, 0);
});

test('staff LIVE requires the main signing key and rejects delivery from the isolated test build', () => {
  const { env, event, request } = staffLiveFixture();
  assert.equal(env.doPost(request(event, 'obsolete-test-key')).error, 'GROUP_REQUEST_UNAUTHORIZED');
  delete env.props.RESERVATION_WEBHOOK_SECRET;
  assert.equal(env.doPost(request()).error, 'GROUP_REQUEST_UNAUTHORIZED');
  assert.equal(env.fetchCalls.length, 0);

  const isolated = staffLiveFixture({ testBuild: true });
  assert.equal(isolated.env.doPost(isolated.request()).error, 'GROUP_CONFIGURATION_INVALID');
  isolated.env.props.GROUP_NOTIFICATION_LIVE = 'OFF';
  isolated.env.props.GROUP_NOTIFICATION_TEST = 'ON';
  assert.deepEqual(isolated.env.doPost(isolated.request()), staffDenied);
  assert.equal(isolated.env.fetchCalls.length, 0);
});

test('staff LIVE rejects missing, invalid, reversed and oversized UTC windows', () => {
  const now = Date.parse('2030-03-02T00:30:00.000Z');
  const { env, request } = staffLiveFixture(undefined, now);
  for (const name of ['GROUP_NOTIFICATION_STAFF_LIVE_FROM', 'GROUP_NOTIFICATION_STAFF_LIVE_UNTIL']) {
    const original = env.props[name];
    delete env.props[name];
    assert.deepEqual(env.doPost(request()), staffDenied, name);
    for (const value of [
      '', 'invalid', original.replace('03-02', '02-30'), original.replace('.000', ''),
      original.replace('.000', '.0'), original.replace('.000', '.0000'), original.slice(0, -1),
      original.replace('Z', '+00:00'), ` ${original}`, `${original}\n`
    ]) {
      env.props[name] = value;
      assert.deepEqual(env.doPost(request()), staffDenied, `${name}=${JSON.stringify(value)}`);
    }
    env.props[name] = original;
  }
  for (const [from, until] of [
    [now, now - 1],
    [now, now],
    [now, now + 3 * hour + 1],
    [now - 3 * hour, now + 1]
  ]) {
    env.props.GROUP_NOTIFICATION_STAFF_LIVE_FROM = new Date(from).toISOString();
    env.props.GROUP_NOTIFICATION_STAFF_LIVE_UNTIL = new Date(until).toISOString();
    assert.deepEqual(env.doPost(request()), staffDenied);
  }
  env.props.GROUP_NOTIFICATION_STAFF_LIVE_FROM = new Date(now).toISOString();
  env.props.GROUP_NOTIFICATION_STAFF_LIVE_UNTIL = new Date(now + 3 * hour).toISOString();
  env.props.GROUP_NOTIFICATION_LIVE = 'OFF';
  assert.deepEqual(env.doPost(request()), staffDenied);
  assert.equal(env.fetchCalls.length, 0);
  env.props.GROUP_NOTIFICATION_LIVE = 'ON';
  assert.equal(env.doPost(request()).outcome, 'ACCEPTED');
  assert.equal(env.fetchCalls.length, 1);
  assert.equal(env.linePosts('/message/push')[0].json.to, group);
});

test('signed WEB staff LIVE webhook cannot backfill an event raised before GAS opened', () => {
  const { env, event, request, now } = staffLiveFixture();
  const until = now + hour;
  let receivedAt = now;
  env.ctx.Date = class extends Date {
    static now() { return receivedAt; }
  };
  // WEB has already opened and signs the event as raised, even on a later attempt.
  delete env.props.GROUP_NOTIFICATION_STAFF_LIVE_FROM;
  delete env.props.GROUP_NOTIFICATION_STAFF_LIVE_UNTIL;
  assert.deepEqual(env.doPost(request(event, secret, receivedAt)), staffDenied);

  receivedAt += 1;
  const occurredAt = new Date(receivedAt).toISOString();
  env.props.GROUP_NOTIFICATION_STAFF_LIVE_FROM = occurredAt;
  env.props.GROUP_NOTIFICATION_STAFF_LIVE_UNTIL = new Date(until).toISOString();
  const lateRequest = request(event, secret, receivedAt);
  assert.equal(JSON.parse(lateRequest.payload).occurredAt, event.occurredAt);
  assert.deepEqual(env.doPost(lateRequest), staffDenied);
  const inWindow = { ...event, occurredAt };
  assert.equal(env.doPost({ ...lateRequest, payload: JSON.stringify(inWindow) }).error, 'GROUP_REQUEST_UNAUTHORIZED');
  assert.equal(env.fetchCalls.length, 0);
  assert.equal(env.doPost(request(inWindow, secret, receivedAt)).outcome, 'ACCEPTED');
  assert.equal(env.linePosts('/message/push').length, 1);
});

test('staff LIVE includes the UTC endpoints and rejects late arrivals or invalid event timestamps', () => {
  const { env, event, request, now } = staffLiveFixture();
  const until = now + hour;
  let receivedAt = until;
  env.ctx.Date = class extends Date {
    static now() { return receivedAt; }
  };
  for (const occurredAt of [undefined, 'invalid', new Date(now - 1).toISOString(), new Date(until + 1).toISOString()]) {
    assert.deepEqual(env.doPost(request({ ...event, occurredAt }, secret, receivedAt)), staffDenied);
  }
  assert.equal(env.fetchCalls.length, 0);
  assert.equal(env.doPost(request({ ...event, occurredAt: new Date(until).toISOString() }, secret, receivedAt)).outcome,
    'ACCEPTED');
  receivedAt += 1;
  assert.deepEqual(env.doPost(request(event, secret, receivedAt)), staffDenied);
  assert.equal(env.fetchCalls.length, 1);
});

test('staff LIVE requires every identifier and resolves only the existing SS operations route', () => {
  const { env, event, payload, route, request } = staffLiveFixture();
  for (const altered of [
    { ...event, routingPolicyVersion: undefined },
    { ...event, routingPolicyVersion: 2 },
    { ...event, safeSnapshot: { ...event.safeSnapshot, staffLive: undefined } },
    { ...event, safeSnapshot: { ...event.safeSnapshot, staffLive: 'true' } },
    { ...event, safeSnapshot: { ...event.safeSnapshot, test: undefined } },
    { ...event, safeSnapshot: { ...event.safeSnapshot, test: false } },
    { ...event, safeSnapshot: { ...event.safeSnapshot, number: 'TEST-1' } },
    { ...event, recipientKey: undefined },
    { ...event, recipientKey: payload.recipientKey },
    { ...event, staffLive: true },
    { ...event, type: 'REQUEST_REJECTED', eventKey: id + ':REQUEST_REJECTED' }
  ]) {
    assert.deepEqual(env.doPost(request(altered)), staffDenied);
  }
  assert.equal(env.doPost(request({ ...event, routeVersion: crypto.randomUUID() })).error, 'GROUP_ROUTE_UNAVAILABLE');
  assert.equal(env.doPost(request({ ...event, safeSnapshot: { ...event.safeSnapshot, operatorId: 'other' } })).error,
    'GROUP_ROUTE_UNAVAILABLE');
  env.props.GROUP_NOTIFICATION_ROUTES = JSON.stringify({ [operationsKey]: { ...route, enabled: false } });
  assert.equal(env.doPost(request()).error, 'GROUP_ROUTE_UNAVAILABLE');
  env.props.GROUP_NOTIFICATION_ROUTES = JSON.stringify({ 'tokyo-a': route });
  assert.equal(env.doPost(request()).error, 'GROUP_ROUTE_UNAVAILABLE');
  env.props.GROUP_NOTIFICATION_ROUTES = JSON.stringify({ 'staff-live-line': route });
  assert.equal(env.doPost(request()).error, 'GROUP_CONFIGURATION_INVALID');
  assert.equal(env.fetchCalls.length, 0);
});

test('normal operations events keep their route, retry key and message with the staff window closed or open', () => {
  const { env, payload, request, now } = staffLiveFixture();
  const normal = { ...payload, recipientKey: operationsKey };
  for (const partial of [
    { ...normal, safeSnapshot: { ...normal.safeSnapshot, staffLive: false } },
    { ...normal, routingPolicyVersion: 7 },
    { ...normal, recipientKey: 'staff-live-line' }
  ]) {
    assert.deepEqual(env.doPost(request(partial)), staffDenied);
  }
  assert.equal(env.doPost(request({ ...normal, safeSnapshot: { ...normal.safeSnapshot, test: true } })).error,
    'GROUP_ROUTE_UNAVAILABLE');
  assert.equal(env.fetchCalls.length, 0);
  delete env.props.GROUP_NOTIFICATION_STAFF_LIVE_UNTIL;
  assert.equal(env.doPost(request(normal)).outcome, 'ACCEPTED');
  env.props.GROUP_NOTIFICATION_STAFF_LIVE_UNTIL = new Date(now + hour).toISOString();
  assert.equal(env.doPost(request({ ...normal, routingPolicyVersion: 2 })).outcome, 'ACCEPTED');
  for (const call of env.linePosts('/message/push')) {
    assert.equal(call.json.to, group);
    assert.equal(call.params.headers['X-Line-Retry-Key'], key);
    assert.match(call.json.messages[0].text, /^【新規予約受付】/);
  }
});

test('staff LIVE retries 429, 5xx and network failures with the same event key and uses separate text for approval', () => {
  const { env, event, request } = staffLiveFixture();
  const results = [
    { code: 429, body: '{}', headers: { 'Retry-After': '90' } },
    { code: 503, body: '{}' },
    new Error('simulated lost LINE response'),
    { code: 409, body: '{}', headers: { 'X-Line-Accepted-Request-Id': 'receipt-accepted' } },
    { code: 200, body: '{}' }
  ];
  env.setFetch(() => {
    const next = results.shift();
    if (next instanceof Error) throw next;
    return next;
  });
  assert.equal(env.doPost(request(event)).delayMs, 90000);
  assert.equal(env.doPost(request(event)).outcome, 'RETRY');
  assert.equal(env.doPost(request(event)).error, 'LINE_NETWORK_ERROR');
  assert.equal(env.doPost(request({ ...event, retryKey: crypto.randomUUID() })).acceptedId, 'receipt-accepted');
  const approval = { ...event, type: 'REQUEST_APPROVED', eventId: 'c' + 'd'.repeat(24),
    eventKey: id + ':REQUEST_APPROVED' };
  assert.equal(env.doPost(request(approval)).outcome, 'ACCEPTED');
  const pushes = env.linePosts('/message/push');
  assert.equal(pushes.length, 5);
  const receiptKey = routeUuid(['group-notification-staff-live-v1', event.eventId, id, event.type]);
  const approvalKey = routeUuid(['group-notification-staff-live-v1', approval.eventId, id, approval.type]);
  assert.deepEqual(pushes.map(call => call.params.headers['X-Line-Retry-Key']),
    [receiptKey, receiptKey, receiptKey, receiptKey, approvalKey]);
  for (const call of pushes.slice(0, 4)) assert.deepEqual(call.json, pushes[0].json);
  for (const call of pushes) {
    assert.equal(call.json.to, group);
    assert.match(call.json.messages[0].text, /^【テスト予約】/);
    assert.match(call.json.messages[0].text, /予約番号：SS-20300101-AB2CD3/);
    assert.ok(call.json.messages[0].text.includes('予約ID：' + id));
    assert.match(call.json.messages[0].text, /合計金額：50円/);
  }
  assert.match(pushes[0].json.messages[0].text, /【新規予約受付】[\s\S]*状態：承認待ち/);
  assert.match(pushes[4].json.messages[0].text, /【予約確定】[\s\S]*状態：予約確定/);
});

test('staff LIVE returns UNKNOWN for an unverified conflict', () => {
  const { env, request } = staffLiveFixture();
  env.setFetch(() => ({ code: 409, body: '{}' }));
  assert.equal(env.doPost(request()).error, 'LINE_CONFLICT_UNVERIFIED');
  assert.equal(env.linePosts('/message/push').length, 1);
});

test('LINE accepts a staff event once even when the response is lost and the delivery row is recreated', () => {
  const { env, event, request } = staffLiveFixture();
  const acceptedKeys = new Set();
  env.setFetch((url, params) => {
    assert.ok(url.endsWith('/message/push'));
    const retryKey = params.headers['X-Line-Retry-Key'];
    if (acceptedKeys.has(retryKey)) {
      return { code: 409, body: '{}', headers: { 'X-Line-Accepted-Request-Id': 'previous-acceptance' } };
    }
    acceptedKeys.add(retryKey);
    throw new Error('simulated response lost after acceptance');
  });

  assert.equal(env.doPost(request()).error, 'LINE_NETWORK_ERROR');
  const duplicate = env.doPost(request({ ...event, retryKey: crypto.randomUUID() }));
  assert.equal(duplicate.outcome, 'ACCEPTED');
  assert.equal(duplicate.acceptedId, 'previous-acceptance');
  assert.equal(env.linePosts('/message/push').length, 2);
  assert.equal(acceptedKeys.size, 1);
});

for (const scenario of ['window expires at lock', 'window closes during preparation', 'window becomes invalid during preparation',
  'LIVE stops during preparation', 'window moves forward during preparation', 'window expires before retry']) {
  test(`staff LIVE makes no further LINE call when ${scenario}`, () => {
    const fixture = staffLiveFixture();
    const { env, request } = fixture;
    let now = fixture.now;
    const deadline = now + 1;
    const event = { ...fixture.event };
    if (scenario.startsWith('window expires')) {
      env.props.GROUP_NOTIFICATION_STAFF_LIVE_UNTIL = new Date(deadline).toISOString();
    }
    env.ctx.Date = class extends Date {
      static now() { return now; }
    };
    let locked = false;
    let lockAttempts = 0;
    env.ctx.LockService.getScriptLock = () => ({
      tryLock() {
        lockAttempts++;
        if (scenario === 'window expires at lock') now = deadline + 1;
        locked = true;
        return true;
      },
      releaseLock() { locked = false; }
    });
    const normalize = env.ctx.normalizeMessages_;
    env.ctx.normalizeMessages_ = messages => {
      if (scenario === 'window closes during preparation') delete env.props.GROUP_NOTIFICATION_STAFF_LIVE_UNTIL;
      if (scenario === 'window becomes invalid during preparation') env.props.GROUP_NOTIFICATION_STAFF_LIVE_UNTIL += ' ';
      if (scenario === 'LIVE stops during preparation') env.props.GROUP_NOTIFICATION_LIVE = 'OFF';
      if (scenario === 'window moves forward during preparation') {
        env.props.GROUP_NOTIFICATION_STAFF_LIVE_FROM = new Date(deadline).toISOString();
      }
      return normalize(messages);
    };
    env.setFetch(() => {
      assert.equal(locked, true);
      return { code: 429, body: '{}', headers: { 'Retry-After': '90' } };
    });
    const send = () => env.doPost(request(event, undefined, now));
    const retry = scenario === 'window expires before retry';
    if (retry) {
      const first = send();
      assert.equal(first.outcome, 'RETRY');
      now += first.delayMs;
    }

    assert.deepEqual(send(), staffDenied);
    assert.equal(lockAttempts, 1);
    assert.equal(locked, false);
    assert.equal(env.fetchCalls.length, retry ? 1 : 0);
  });
}

test('staff LIVE requires FROM <= now at receipt and immediately before sending (LINK review)', () => {
  const now = Date.parse('2030-03-02T00:30:00.000Z');
  const { env, event, request } = staffLiveFixture(undefined, now);
  // 発生時刻は窓内だが、受信時刻は FROM より前（許容クロックスキュー内）
  env.props.GROUP_NOTIFICATION_STAFF_LIVE_FROM = '2030-03-02T00:30:30.000Z';
  env.props.GROUP_NOTIFICATION_STAFF_LIVE_UNTIL = '2030-03-02T01:30:00.000Z';
  const early = { ...event, occurredAt: '2030-03-02T00:30:40.000Z' };
  assert.deepEqual(env.doPost(request(early)), staffDenied);
  assert.equal(env.fetchCalls.length, 0);
  // 受信時刻・送信直前とも窓内なら送信する
  env.props.GROUP_NOTIFICATION_STAFF_LIVE_FROM = '2030-03-02T00:00:00.000Z';
  assert.equal(env.doPost(request({ ...event, occurredAt: '2030-03-02T00:20:00.000Z' })).outcome, 'ACCEPTED');
  assert.equal(env.linePosts('/message/push').length, 1);
});
