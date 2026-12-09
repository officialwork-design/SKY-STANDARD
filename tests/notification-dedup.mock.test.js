/**
 * 共通通知イベントキー・配信台帳・再送の GAS モックテスト（node --test）。
 * スプレッドシート、スクリプトプロパティ、LINE への通信をモックする。
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createGasEnv, reservationEnvelope } = require('./helpers/gas-env');

function env() {
  return createGasEnv();
}

test('commonNotificationEventKey_ produces a fixed-order, namespaced key', () => {
  const { ctx } = env();
  const key = ctx.commonNotificationEventKey_('SKY-20261201-AB12', 'BOOKING_CONFIRMED', 'GAS', 'evt-1');
  assert.equal(key, JSON.stringify(['notification-event/v1', 'SKY-20261201-AB12', 'BOOKING_CONFIRMED', 'GAS', 'evt-1']));
  assert.equal(ctx.isValidCommonNotificationEventKey_(key), true);
});

test('differs only by the distinguishing field (event id), matches on resend of the same event', () => {
  const { ctx } = env();
  const first = ctx.commonNotificationEventKey_('SKY-20261201-AB12', 'BOOKING_CONFIRMED', 'GAS', 'evt-1');
  const resend = ctx.commonNotificationEventKey_('SKY-20261201-AB12', 'BOOKING_CONFIRMED', 'GAS', 'evt-1');
  const differentEvent = ctx.commonNotificationEventKey_('SKY-20261201-AB12', 'BOOKING_CONFIRMED', 'GAS', 'evt-2');
  const differentReservation = ctx.commonNotificationEventKey_('SKY-20261202-CD34', 'BOOKING_CONFIRMED', 'GAS', 'evt-1');
  const differentOrigin = ctx.commonNotificationEventKey_('SKY-20261201-AB12', 'BOOKING_CONFIRMED', 'BACK', 'evt-1');
  assert.equal(resend, first, 'resend of the identical event must produce the identical key');
  assert.notEqual(differentEvent, first);
  assert.notEqual(differentReservation, first);
  assert.notEqual(differentOrigin, first);
});

test('rejects a key from a different or absent namespace', () => {
  const { ctx } = env();
  assert.equal(ctx.isValidCommonNotificationEventKey_('not json'), false);
  assert.equal(ctx.isValidCommonNotificationEventKey_(JSON.stringify(['some-other/v1', 'a', 'b', 'c', 'd'])), false);
  assert.equal(ctx.isValidCommonNotificationEventKey_(JSON.stringify(['notification-event/v1', 'a', 'b', 'c'])), false);
});

test('rejects generation with a missing or empty field', () => {
  const { ctx } = env();
  assert.throws(() => ctx.commonNotificationEventKey_('', 'BOOKING_CONFIRMED', 'GAS', 'evt-1'));
  assert.throws(() => ctx.commonNotificationEventKey_('SKY-20261201-AB12', 'BOOKING_CONFIRMED', 'GAS', undefined));
});

test('rejects a key whose array entries are not all strings', () => {
  const { ctx } = env();
  const malformed = JSON.stringify(['notification-event/v1', 'a', 'b', 'c', 7]);
  assert.equal(ctx.isValidCommonNotificationEventKey_(malformed), false);
});

const USER = 'U' + 'a'.repeat(32);
const OTHER = 'U' + 'b'.repeat(32);
const NOTIFICATION = {
  eventKey: 'opaque-provider-key:"雪":42',
  userId: USER,
  type: 'MOCK_EVENT',
  templateId: 'BOOKING_RECEIVED',
  vars: { 予約ID: 'mock-reference' }
};

function deliveryEnv(response = () => 200) {
  const e = createGasEnv({
    props: { LINE_CHANNEL_ACCESS_TOKEN: 'mock-token', ADMIN_USERS: 'owner@example.com' },
    fetch: (url) => {
      const result = url.endsWith('/push') ? response() : 200;
      return typeof result === 'number' ? { code: result, body: {} } : result;
    }
  });
  let now = Date.parse('2026-12-08T02:00:00Z');
  e.ctx.Date = class extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  };
  e.ctx.SpreadsheetApp.flush = () => {};
  return Object.assign(e, {
    advance: (minutes) => { now += minutes * 60_000; },
    advanceMs: (ms) => { now += ms; },
    queue: (fields) => e.ctx.queueAndSend_({ ...NOTIFICATION, ...fields }),
    retry: () => e.ctx.retryFailedSends_(),
    pushes: () => e.linePosts('/push'),
    ledger: () => e.rows('送信ログ')
  });
}

test('delivery keys separate channel and recipient and handle opaque event keys', () => {
  const { ctx } = env();
  const key = ctx.notificationDeliveryKey_(NOTIFICATION.eventKey, 'line', USER);
  assert.equal(key, 'notification-delivery/v1:' + JSON.stringify([NOTIFICATION.eventKey, 'line', USER]));
  assert.notEqual(key, ctx.notificationDeliveryKey_(NOTIFICATION.eventKey, 'other-channel', USER));
  assert.notEqual(key, ctx.notificationDeliveryKey_(NOTIFICATION.eventKey, 'line', OTHER));
  assert.notEqual(ctx.notificationDeliveryKey_('a:b', 'c', 'd'), ctx.notificationDeliveryKey_('a', 'b:c', 'd'));
  assert.throws(() => ctx.notificationDeliveryKey_('   ', 'line', USER), /required/);
  assert.throws(() => ctx.notificationDeliveryKey_('opaque', 'line', undefined), /required/);
});

test('queue deduplicates the same event for the same recipient through the existing send log', () => {
  const e = deliveryEnv();
  const first = e.queue();
  const duplicate = e.queue({ type: 'ANOTHER_LABEL', vars: {} });
  const other = e.queue({ userId: OTHER });
  const differentEvent = e.queue({ eventKey: 'another-event' });
  assert.equal(first.result, '成功');
  assert.equal(duplicate.duplicate, true);
  assert.equal(duplicate.sendId, first.sendId);
  assert.notEqual(other.sendId, first.sendId);
  assert.notEqual(differentEvent.sendId, first.sendId);
  assert.equal(e.ledger().length, 3);
  assert.equal(e.pushes().length, 3);
  assert.equal(new Set(e.pushes().map((p) => p.params.headers['X-Line-Retry-Key'])).size, 3);
  assert.equal(e.ledger()[0]['予約ID'], '');
  assert.ok(e.ledger()[0]['初回試行日時']);
  assert.equal(e.ctx.loadPendingPayload_(first.sendId), null);
});

test('retry freezes the LINE request and observes backoff between attempts', () => {
  let code = 500;
  const e = deliveryEnv(() => code);
  const first = e.queue();
  const originalTime = e.ledger()[0]['初回試行日時'];
  assert.equal(first.result, '失敗(再試行待ち)');
  assert.equal(e.retry().processed, 0);
  e.advance(1);
  assert.equal(e.retry().processed, 1);
  e.advance(4);
  assert.equal(e.retry().processed, 0);
  e.advance(1);
  e.ctx.getTemplate_ = () => { throw new Error('retry attempted to render the template'); };
  code = 409;
  assert.equal(e.retry().results['成功'], 1);
  const [original, ...retries] = e.pushes();
  for (const retry of retries) {
    assert.deepEqual(retry.json, original.json);
    assert.equal(retry.params.headers['X-Line-Retry-Key'], original.params.headers['X-Line-Retry-Key']);
  }
  assert.equal(e.ledger()[0]['初回試行日時'], originalTime);
  assert.equal(e.ledger()[0]['再試行回数'], 2);
  assert.equal(e.ctx.loadPendingPayload_(first.sendId), null);
});

test('legacy common row without a scheduled time expires at 23 hours before manual retry', () => {
  const e = deliveryEnv(() => 429);
  const first = e.queue();
  e.ctx.updateRow_('送信ログ', 2, { '次回試行日時': '', '初回試行日時': '2026-12-08 11:00:00' });
  e.advance(23 * 60);
  assert.equal(e.retry().expired, 1);
  assert.equal(e.ledger()[0]['結果'], '確認待ち');
  assert.match(e.ledger()[0]['エラー内容'], /23時間/);
  assert.equal(e.pushes().length, 1);
  assert.equal(e.ctx.loadPendingPayload_(first.sendId), null);
  assert.equal(e.queue().duplicate, true);
});

test('an interrupted initial send is reclaimed after 15 minutes with the same request', () => {
  let code = 200;
  const e = deliveryEnv(() => code);
  const update = e.ctx.updateRow_;
  e.ctx.updateRow_ = (sheet, row, patch) => {
    if (patch['結果'] === '成功') throw new Error('simulated interruption after acceptance');
    return update(sheet, row, patch);
  };
  assert.throws(() => e.queue(), /simulated interruption/);
  e.ctx.updateRow_ = update;
  assert.equal(e.queue().duplicate, true);
  e.advance(14);
  assert.equal(e.retry().processed, 0);
  e.advance(1);
  code = 409;
  assert.equal(e.retry().results['成功'], 1);
  const [first, retry] = e.pushes();
  assert.deepEqual(retry.json, first.json);
  assert.equal(retry.params.headers['X-Line-Retry-Key'], first.params.headers['X-Line-Retry-Key']);
});

test('interrupted final retry consumes the last attempt and is never reclaimed', () => {
  const e = deliveryEnv(() => 503);
  const first = e.queue();
  for (const delay of [1, 5, 15, 60]) {
    e.advance(delay);
    assert.equal(e.retry().processed, 1);
  }
  e.advance(240);
  const update = e.ctx.updateRow_;
  e.ctx.updateRow_ = (sheet, row, patch) => {
    if (patch['結果'] === '確認待ち') throw new Error('simulated interruption before result is recorded');
    return update(sheet, row, patch);
  };
  assert.throws(() => e.retry(), /simulated interruption/);
  e.ctx.updateRow_ = update;
  assert.equal(e.ledger()[0]['結果'], '処理中');
  assert.equal(e.ledger()[0]['再試行回数'], 5);
  assert.equal(e.ledger()[0]['次回試行日時'], '');
  assert.equal(e.retry().processed, 0);
  e.advance(15);
  assert.equal(e.retry().processed, 0);
  assert.equal(e.ledger()[0]['結果'], '確認待ち');
  assert.match(e.ledger()[0]['エラー内容'], /再試行上限/);
  assert.equal(e.pushes().length, 6);
  assert.equal(e.ctx.loadPendingPayload_(first.sendId), null);
});

test('approval starts the first attempt clock and permanent rejection does not retry', () => {
  const e = deliveryEnv(() => 400);
  const first = e.queue({ requireApproval: true });
  assert.equal(first.result, '承認待ち');
  assert.equal(e.ledger()[0]['初回試行日時'], '');
  e.advance(48 * 60);
  assert.equal(e.retry().processed, 0);
  assert.equal(e.pushes().length, 0);
  assert.equal(e.ctx.approvePendingNotification_(first.sendId, 'mock-approver').result, '失敗');
  assert.equal(e.ledger()[0]['初回試行日時'], '2026-12-10T02:00:00.000Z');
  e.advance(60);
  assert.equal(e.retry().processed, 0);
  assert.equal(e.pushes().length, 1);
});

const RETRY_WINDOW_MS = 23 * 60 * 60_000;

function assertSameRetryKey(pushes) {
  assert.ok(pushes[0].params.headers['X-Line-Retry-Key']);
  assert.equal(new Set(pushes.map((push) => push.params.headers['X-Line-Retry-Key'])).size, 1);
}

for (const [name, code, headerValue, delayMs] of [
  ['429 with seconds', 429, () => '600', 600_000],
  ['429 with HTTP-date', 429, (now) => new Date(now + 600_000).toUTCString(), 600_000],
  ['429 with invalid header', 429, () => 'garbage', 60_000],
  ['503 with seconds', 503, () => '600', 600_000]
]) {
  test(`common retry schedules ${name}`, () => {
    let e;
    e = deliveryEnv(() => e.pushes().length === 1
      ? { code, headers: { 'rEtRy-AfTeR': headerValue(e.ctx.Date.now()) } }
      : 200);
    const now = e.ctx.Date.now();
    assert.equal(e.queue().result, '失敗(再試行待ち)');
    assert.equal(Date.parse(e.ledger()[0]['次回試行日時']), now + delayMs);
    e.advanceMs(delayMs - 1);
    assert.equal(e.retry().processed, 0);
    assert.equal(e.pushes().length, 1);
    e.advanceMs(1);
    assert.equal(e.retry().results['成功'], 1);
    assert.equal(e.pushes().length, 2);
    assertSameRetryKey(e.pushes());
    assert.equal(e.ledger()[0]['次回試行日時'], '');
  });
}

for (const offset of [-1, 0, 1]) {
  test(`common retry at safety deadline ${offset >= 0 ? '+' : ''}${offset}ms`, () => {
    let e;
    // 初回応答までの経過時間で調整し、秒指定の Retry-After で1ms境界を作る。
    e = deliveryEnv(() => {
      if (e.pushes().length > 1) return 200;
      e.advanceMs(RETRY_WINDOW_MS - 600_000 + offset);
      return { code: 429, headers: { 'Retry-After': '600' } };
    });
    const firstAttempt = e.ctx.Date.now();
    const queued = e.queue();
    const [row] = e.ledger();
    if (offset < 0) {
      assert.equal(queued.result, '失敗(再試行待ち)');
      assert.equal(Date.parse(row['次回試行日時']), firstAttempt + RETRY_WINDOW_MS - 1);
      e.advanceMs(599_999);
      assert.equal(e.retry().processed, 0);
      e.advanceMs(1);
      assert.equal(e.retry().results['成功'], 1);
      assert.equal(e.pushes().length, 2);
      assertSameRetryKey(e.pushes());
    } else {
      assert.equal(queued.result, '確認待ち');
      assert.equal(row['次回試行日時'], '');
      assert.match(row['エラー内容'], /23時間.*Retry-After\(ms\): 600000/);
      assert.equal(e.ctx.loadPendingPayload_(queued.sendId), null);
      e.advance(700);
      assert.equal(e.retry().processed, 0);
      assert.equal(e.queue().duplicate, true);
      assert.equal(e.pushes().length, 1);
    }
  });
}

test('common retry stops after six attempts even with a short Retry-After', () => {
  const e = deliveryEnv(() => ({ code: 503, headers: { 'Retry-After': '1' } }));
  const first = e.queue();
  for (const delay of [1, 5, 15, 60, 240]) {
    assert.equal(Date.parse(e.ledger()[0]['次回試行日時']), e.ctx.Date.now() + delay * 60_000);
    e.advance(delay);
    assert.equal(e.retry().processed, 1);
  }
  const [row] = e.ledger();
  assert.equal(row['結果'], '確認待ち');
  assert.equal(row['再試行回数'], 5);
  assert.equal(row['次回試行日時'], '');
  assert.match(row['エラー内容'], /再試行上限.*Retry-After\(ms\): 1000/);
  assert.equal(e.ctx.loadPendingPayload_(first.sendId), null);
  e.advance(240);
  assert.equal(e.retry().processed, 0);
  assert.equal(e.pushes().length, 6);
  assertSameRetryKey(e.pushes());
});

test('retry claimed just before the deadline stops if the deadline passes before push', () => {
  let e;
  e = deliveryEnv(() => {
    e.advanceMs(RETRY_WINDOW_MS - 600_001);
    return { code: 429, headers: { 'Retry-After': '600' } };
  });
  const queued = e.queue();
  assert.equal(queued.result, '失敗(再試行待ち)');
  e.advance(10);
  const isPushAllowed = e.ctx.isPushAllowed_;
  e.ctx.isPushAllowed_ = (userId) => {
    e.advanceMs(1);
    return isPushAllowed(userId);
  };
  assert.equal(e.retry().results['確認待ち'], 1);
  assert.equal(e.pushes().length, 1);
  assert.equal(e.ledger()[0]['次回試行日時'], '');
  assert.match(e.ledger()[0]['エラー内容'], /23時間.*Retry-After\(ms\): 600000/);
  assert.equal(e.ctx.loadPendingPayload_(queued.sendId), null);
});

test('admin retry skips confirmation-pending, expired and unsafely scheduled common deliveries', () => {
  let reply = { code: 429, headers: { 'Retry-After': '999999' } };
  const e = deliveryEnv(() => reply);
  const pending = e.queue();
  reply = 503;
  const expired = e.queue({ eventKey: 'expired' });
  const unsafe = e.queue({ eventKey: 'unsafe schedule' });
  const now = e.ctx.Date.now();
  e.ctx.updateRow_('送信ログ', 3, {
    '初回試行日時': new Date(now - RETRY_WINDOW_MS).toISOString(),
    '次回試行日時': new Date(now + 60_000).toISOString()
  });
  e.ctx.updateRow_('送信ログ', 4, { '次回試行日時': new Date(now + RETRY_WINDOW_MS).toISOString() });
  assert.equal(e.ctx.adminRun('retryCount').data.count, 0);
  assert.match(e.ctx.adminRun('retry').message, /確認待ち.*2 件/);
  for (const [index, prior] of [pending, expired, unsafe].entries()) {
    const row = e.ledger()[index];
    assert.equal(row['結果'], '確認待ち');
    assert.equal(row['次回試行日時'], '');
    assert.match(row['エラー内容'], /23時間/);
    assert.equal(e.ctx.loadPendingPayload_(prior.sendId), null);
  }
  assert.equal(e.retry().processed, 0);
  assert.equal(e.pushes().length, 3);
});

test('common retry falls back to the policy for an existing row without the new column', () => {
  const e = deliveryEnv(() => e.pushes().length === 1 ? 503 : 200);
  e.queue();
  const data = e.sheets['送信ログ'].data;
  const column = data[0].indexOf('次回試行日時');
  data.forEach((row) => row.splice(column, 1));
  e.advanceMs(59_999);
  assert.equal(e.retry().processed, 0);
  e.advanceMs(1);
  assert.equal(e.retry().results['成功'], 1);
  assert.equal(e.ledger()[0]['次回試行日時'], '');
  assertSameRetryKey(e.pushes());
});

test('legacy delivery keeps its three retries and does not use Retry-After', () => {
  const e = deliveryEnv(() => ({ code: 429, headers: { 'Retry-After': '999999' } }));
  const first = e.queue({ eventKey: undefined, idempotencyKey: 'legacy-event' });
  assert.equal(first.result, '失敗(再試行待ち)');
  for (let i = 0; i < 3; i++) assert.equal(e.retry().processed, 1);
  assert.equal(e.ledger()[0]['結果'], '失敗');
  assert.equal(e.retry().processed, 0);
  assert.equal(e.pushes().length, 4);
});

for (const [olderCode, newerCode] of [[503, 200], [200, 503]]) {
  test(`LINE-07: delayed ${olderCode} preserves newer ${newerCode} and its scheduled time`, () => {
    let finalized;
    let e;
    e = deliveryEnv(() => {
      if (e.pushes().length === 2) {
        assert.equal(e.ledger()[0]['次回試行日時'], '');
        return { code: newerCode, headers: { 'Retry-After': '900' } };
      }
      e.advance(15);
      assert.equal(e.retry().processed, 1);
      [finalized] = e.ledger();
      if (newerCode === 503) assert.equal(Date.parse(finalized['次回試行日時']), e.ctx.Date.now() + 900_000);
      e.advance(1);
      return { code: olderCode, headers: { 'Retry-After': '999999' } };
    });
    const older = e.queue();
    assert.equal(older.superseded, true);
    assert.deepEqual(e.ledger()[0], finalized);
    assert.equal(e.ctx.loadPendingPayload_(older.sendId) !== null, newerCode === 503);
    assert.ok(e.logs.some((line) => line.includes('notify.delivery_superseded')));
    assert.equal(e.pushes().length, 2);
    assertSameRetryKey(e.pushes());
  });
}

test('parseRetryAfter_ accepts seconds and HTTP dates and rejects invalid input', () => {
  const { ctx } = env();
  const now = Date.parse('2026-12-08T02:00:00.123Z');
  const cases = [
    ['0', 0], ['  5 ', 5_000], ['99999999', 99_999_999_000],
    ['Tue, 08 Dec 2026 02:10:00 GMT', 599_877],
    ['Tuesday, 08-Dec-26 02:10:00 GMT', 599_877],
    ['Tue Dec  8 02:10:00 2026', 599_877],
    ['Tue, 08 Dec 2026 01:59:59 GMT', 0],
    ['-1', null], ['1.5', null], ['garbage', null], [undefined, null], ['', null],
    ['100000000', null], ['000000001', null]
  ];
  for (const [header, expected] of cases) assert.equal(ctx.parseRetryAfter_(header, now), expected, String(header));
});

test('lineFetch_ falls back to getHeaders and only reads Retry-After for retryable responses', () => {
  const { ctx } = deliveryEnv();
  let code = 503;
  let reads = 0;
  ctx.UrlFetchApp.fetch = () => ({
    getResponseCode: () => code,
    getContentText: () => '{}',
    getHeaders: () => { reads++; return { 'Retry-After': '5' }; }
  });
  assert.throws(() => ctx.lineFetch_('post', '/mock'), (error) => error.retryAfterMs === 5_000);
  code = 400;
  assert.throws(() => ctx.lineFetch_('post', '/mock'), (error) => error.retryAfterMs === null);
  assert.equal(reads, 1);
});

test('a retry with missing or mismatched saved request data makes no provider call', () => {
  const e = deliveryEnv(() => 503);
  const first = e.queue();
  const property = 'PENDING_' + first.sendId;
  const saved = JSON.parse(e.props[property]);
  e.props[property] = JSON.stringify({ ...saved, userId: OTHER });
  e.advance(1);
  assert.equal(e.retry().results['失敗'], 1);
  assert.match(e.ledger()[0]['エラー内容'], /台帳と不一致/);
  assert.equal(e.pushes().length, 1);
});

const V2_RESERVATION = 'c' + 'a'.repeat(24);
const V2_CUSTOMER = { audience: 'CUSTOMER', recipientKey: 'customer-fixture' };
const V2_SETTLEMENT = '12345678-0000-4000-8000-000000000001';
const refundId = 'c' + 'b'.repeat(24);

function v2Event(type, operationKey, safeSnapshot = {}) {
  return {
    payloadVersion: 1, type, reservationId: V2_RESERVATION,
    eventKey: [V2_RESERVATION, type, operationKey].join(':'),
    occurredAt: '2026-12-08T02:00:00Z',
    safeSnapshot: { number: 'SS-20261208-ABCDEF', ...safeSnapshot }
  };
}

function v2Env(respond = () => ({ status: 200 })) {
  const gas = env();
  let now = Date.parse('2026-12-08T02:00:00Z');
  const sent = [];
  const bindings = new Map([[V2_RESERVATION, 'mock:customer']]);
  const renders = [];
  const options = {
    now: () => now,
    resolveAddress: (id, audience) => audience === 'OPERATIONS' ? 'mock:operations' : bindings.get(id),
    render: (type, snapshot, audience) => {
      renders.push({ type, snapshot, audience });
      return JSON.stringify({ type, snapshot, audience });
    },
    send: (request) => {
      sent.push(request);
      return respond(request);
    }
  };
  const worker = gas.ctx.createV2NotificationMock_(options);
  return { gas, worker, bindings, renders, sent, options, advance: (minutes) => { now += minutes * 60_000; } };
}

const v2Cases = [
  ['RESERVATION_CHANGED', V2_SETTLEMENT, { number: 'SKY-20261208-ABC123', total: '149000' }],
  ['ADDITIONAL_PAYMENT_COMPLETED', V2_SETTLEMENT, { number: 'TEST-20261208-ABC123', total: '149000' }],
  ['RESERVATION_CANCELLED', '4', {}],
  ['REFUND_COMPLETED', refundId, { refund: '20000', refundType: '一部', cancelled: true }]
];

test('LINE-05 deduplicates the same committed SS and SKY event for each recipient using an explicit ID mapping', () => {
  const customers = [V2_CUSTOMER, { audience: 'OPERATIONS', recipientKey: 'operations-fixture' }];
  const v2 = v2Event('REFUND_COMPLETED', refundId, { number: 'SS-20261208-ABCDEF', cancelled: true });
  const legacy = {
    ...v2, reservationId: undefined, eventKey: undefined,
    legacyReservationId: 'legacy-record-1', operationKey: refundId,
    safeSnapshot: { ...v2.safeSnapshot, number: 'SKY-20261208-ABCDEF' }
  };
  const mappingRows = [{ legacyReservationId: legacy.legacyReservationId, v2ReservationId: V2_RESERVATION }];
  for (const first of ['v2', 'legacy']) {
    const e = v2Env();
    const worker = e.gas.ctx.createV2NotificationMock_({ ...e.options, mappingRows });
    const enqueueV2 = () => worker.enqueueCommitted(v2, customers);
    const enqueueLegacy = () => worker.enqueueLegacyCommitted(legacy, customers);
    const commands = first === 'v2' ? [enqueueV2, enqueueLegacy] : [enqueueLegacy, enqueueV2];
    assert.equal(commands[0](), 'QUEUED');
    assert.equal(commands[1](), 'DUPLICATE');
    assert.equal(worker.runDue(), 2);
    assert.equal(commands[1](), 'DUPLICATE');
    assert.equal(worker.runDue(), 0);
    assert.deepEqual(e.sent.map((request) => request.address), ['mock:customer', 'mock:operations']);
    assert.ok(worker.ledger().every((row) => row.reservationId === V2_RESERVATION && row.eventKey === v2.eventKey));
    assert.equal(e.renders[0].snapshot.number, (first === 'v2' ? v2 : legacy).safeSnapshot.number);
    assert.equal(v2.safeSnapshot.number, 'SS-20261208-ABCDEF');
    assert.equal(legacy.safeSnapshot.number, 'SKY-20261208-ABCDEF');
  }
});

test('LINE-05 holds missing, invalid and ambiguous mappings without sending or merging', () => {
  const primary = { legacyReservationId: 'legacy-record-1', v2ReservationId: V2_RESERVATION };
  const anotherV2 = 'c' + 'd'.repeat(24);
  const v2 = v2Event('RESERVATION_CHANGED', V2_SETTLEMENT, { number: 'SS-20261208-ABCDEF' });
  const legacy = {
    ...v2, operationKey: V2_SETTLEMENT, legacyReservationId: primary.legacyReservationId,
    safeSnapshot: { ...v2.safeSnapshot, number: 'SKY-20261208-ABCDEF' }
  };
  const cases = [
    ['missing', []],
    ['missing', [{ ...primary, legacyReservationId: 'legacy-record-2' }]],
    ['missing', [{ ...primary, legacyReservationId: primary.legacyReservationId.toUpperCase() }]],
    ['invalid', [{ ...primary, v2ReservationId: v2.safeSnapshot.number }]],
    ['ambiguous', [primary, { ...primary, v2ReservationId: anotherV2 }]],
    ['ambiguous', [primary, { ...primary, legacyReservationId: 'legacy-record-2' }]],
    ['ambiguous', [primary, primary]]
  ];
  for (const [reason, mappingRows] of cases) {
    const e = v2Env();
    const worker = e.gas.ctx.createV2NotificationMock_({ ...e.options, mappingRows });
    assert.equal(e.gas.ctx.resolveCanonicalReservation_(legacy.legacyReservationId, mappingRows), null);
    assert.equal(worker.enqueueLegacyCommitted(legacy, [V2_CUSTOMER]), 'HELD');
    assert.equal(worker.runDue(), 0);
    assert.equal(worker.ledger().length, 0);
    assert.equal(e.sent.length, 0);
    assert.ok(e.gas.logs.some((line) => line.includes('reservation_mapping.' + reason)));
    assert.ok(e.gas.rows('エラーログ').some((row) => row['エラー詳細・スタックトレース'].includes('reservation_mapping.' + reason)));
    assert.ok(e.gas.logs.every((line) => !line.includes(primary.legacyReservationId) && !line.includes(V2_RESERVATION)));
    assert.equal(worker.enqueueCommitted(v2, [V2_CUSTOMER]), 'QUEUED');
  }
});

for (const [type, operationKey, snapshot] of v2Cases) {
  test(`V2 mock ${type}: retries the original request and skips replay before and after acceptance`, () => {
    const accepted = new Map();
    const e = v2Env((request) => {
      if (accepted.has(request.retryKey)) return { status: 409, acceptedRequestId: accepted.get(request.retryKey) };
      accepted.set(request.retryKey, 'verified-mock-request');
      throw new Error('mock timeout after acceptance');
    });
    const event = v2Event(type, operationKey, { ...snapshot, adminReason: 'private fixture', lineUserId: USER });
    assert.equal(e.worker.enqueueCommitted(event, [V2_CUSTOMER, V2_CUSTOMER]), 'QUEUED');
    assert.equal(e.worker.runDue(), 1);
    assert.equal(e.worker.ledger()[0].status, 'RETRY_WAIT');
    assert.equal(e.worker.enqueueCommitted(event, [V2_CUSTOMER]), 'DUPLICATE');
    assert.equal(e.worker.runDue(), 0);
    e.advance(1);
    assert.equal(e.worker.runDue(), 1);
    const [row] = e.worker.ledger();
    assert.equal(row.status, 'ACCEPTED');
    assert.equal(row.eventKey, event.eventKey);
    assert.equal(row.reservationId, V2_RESERVATION);
    assert.equal(row.attempts[1].acceptedRequestId, 'verified-mock-request');
    assert.deepEqual(e.sent[1], e.sent[0]);
    assert.deepEqual(JSON.parse(e.sent[0].body).snapshot, { number: event.safeSnapshot.number, ...snapshot });
    assert.equal(e.renders.length, 1);
    assert.match(row.retryKey, /^[\da-f-]{36}$/i);
    assert.equal(e.worker.enqueueCommitted(event, [V2_CUSTOMER]), 'DUPLICATE');
    assert.equal(e.worker.runDue(), 0);
    assert.equal(e.worker.ledger().length, 1);
    assert.equal(e.sent.length, 2);
    assert.equal(accepted.size, 1);
    assert.equal(e.gas.rows('送信ログ').length, 0);
    assert.equal(e.gas.linePosts('/push').length, 0);
  });
}

test('the GAS reservation webhook does not independently dispatch the four V2 event types', () => {
  const secret = 'mock-reservation-secret';
  const e = createGasEnv({ props: { RESERVATION_WEBHOOK_SECRET: secret } });
  for (const [type, operationKey, snapshot] of v2Cases) {
    const event = v2Event(type, operationKey, snapshot);
    const result = e.doPost(reservationEnvelope({
      ...event, eventId: operationKey, eventType: type,
      reservation: { reservationId: event.safeSnapshot.number, lineUserId: USER }
    }, secret));
    assert.equal(result.error, 'unknown_event_type', type);
  }
  assert.equal(e.rows('送信ログ').length, 0);
  assert.equal(e.linePosts('/push').length, 0);
});

test('GAS accepts the V2 display number for guidance but excludes it from legacy chat lookup', () => {
  const e = v2Env();
  const event = v2Event('RESERVATION_CANCELLED', '4');
  assert.equal(e.worker.enqueueCommitted(event, [V2_CUSTOMER]), 'QUEUED');
  assert.equal(e.worker.runDue(), 1);
  assert.equal(JSON.parse(e.sent[0].body).snapshot.number, event.safeSnapshot.number);
  assert.equal(e.gas.ctx.normalizeReservationId_(event.safeSnapshot.number), event.safeSnapshot.number);
  assert.equal(e.gas.ctx.findOwnReservation_(USER, event.safeSnapshot.number), null);
  assert.equal(e.gas.ctx.RESERVATION_ID_PATTERN.test(event.safeSnapshot.number), false);
  assert.equal(e.gas.ctx.RESERVATION_ID_PATTERN.test('SKY-20261208-ABC123'), true);
  assert.equal(e.gas.ctx.RESERVATION_ID_PATTERN.test('TEST-20261208-ABC123'), true);
});

test('V2 mock distinguishes refunds by Refund.id and deliveries by audience', () => {
  const e = v2Env();
  const first = v2Event('REFUND_COMPLETED', refundId, { refund: '1000' });
  const next = v2Event('REFUND_COMPLETED', 'c' + 'd'.repeat(24), { refund: '1000' });
  const ops = { ...V2_CUSTOMER, audience: 'OPERATIONS' };
  e.worker.enqueueCommitted(first, [ops, V2_CUSTOMER]);
  e.worker.enqueueCommitted(next, [V2_CUSTOMER]);
  assert.equal(e.worker.runDue(), 3);
  assert.equal(new Set(e.sent.map((request) => request.retryKey)).size, 3);
});

test('V2 mock holds an unnumbered event and uses the internal ID for destination lookup', () => {
  const e = v2Env();
  const event = v2Event('RESERVATION_CANCELLED', '4', { number: null });
  assert.equal(e.worker.enqueueCommitted(event, [V2_CUSTOMER]), 'HELD');
  assert.equal(e.worker.enqueueCommitted({ ...event, reservationId: 'SKY-20261208-ABC123' }, [V2_CUSTOMER]), 'INVALID_EVENT');
  const other = v2Event('RESERVATION_CANCELLED', '4');
  other.reservationId = 'c' + 'z'.repeat(24);
  other.eventKey = other.eventKey.replace(V2_RESERVATION, other.reservationId);
  assert.equal(e.worker.enqueueCommitted(other, [V2_CUSTOMER]), 'QUEUED');
  assert.equal(e.worker.runDue(), 0);
  assert.equal(e.worker.ledger()[0].status, 'SKIPPED');
  assert.equal(e.sent.length, 0);
});

test('V2 mock rejects an unsupported envelope or a numeric JPY amount', () => {
  const e = v2Env();
  const event = v2Event('REFUND_COMPLETED', refundId, { refund: 1000 });
  assert.equal(e.worker.enqueueCommitted(event, [V2_CUSTOMER]), 'INVALID_EVENT');
  assert.equal(e.worker.enqueueCommitted({ ...event, payloadVersion: 2 }, [V2_CUSTOMER]), 'INVALID_EVENT');
  assert.equal(e.worker.runDue(), 0);
  assert.equal(e.worker.ledger().length, 0);
});

test('V2 mock stops a retry if the original destination is revoked or changes', () => {
  for (const address of [null, 'mock:different-binding']) {
    const e = v2Env(() => ({ status: 503 }));
    e.worker.enqueueCommitted(v2Event('RESERVATION_CHANGED', '2'), [V2_CUSTOMER]);
    assert.equal(e.worker.runDue(), 1);
    e.advance(1);
    e.bindings.set(V2_RESERVATION, address);
    assert.equal(e.worker.runDue(), 0);
    assert.equal(e.worker.ledger()[0].status, 'UNKNOWN');
    assert.equal(e.sent.length, 1);
  }
});

test('V2 mock stops permanently after an unverified 409 or expiration', () => {
  for (const [code, delay] of [[409, 1], [503, 23 * 60]]) {
    const e = v2Env(() => ({ status: code }));
    const event = v2Event('RESERVATION_CANCELLED', '4');
    e.worker.enqueueCommitted(event, [V2_CUSTOMER]);
    assert.equal(e.worker.runDue(), 1);
    e.advance(delay);
    assert.equal(e.worker.runDue(), 0);
    assert.equal(e.worker.ledger()[0].status, 'UNKNOWN');
    assert.equal(e.worker.enqueueCommitted(event, [V2_CUSTOMER]), 'DUPLICATE');
    assert.equal(e.sent.length, 1);
  }
});

test('V2 mock applies backoff and stops after the sixth attempt', () => {
  const e = v2Env(() => ({ status: 503 }));
  e.worker.enqueueCommitted(v2Event('RESERVATION_CANCELLED', '4'), [V2_CUSTOMER]);
  assert.equal(e.worker.runDue(), 1);
  for (const delay of [1, 5, 15, 60, 240]) {
    assert.equal(e.worker.runDue(), 0);
    e.advance(delay);
    assert.equal(e.worker.runDue(), 1);
  }
  assert.equal(e.worker.ledger()[0].status, 'UNKNOWN');
  e.advance(240);
  assert.equal(e.worker.runDue(), 0);
  assert.equal(e.sent.length, 6);
});
