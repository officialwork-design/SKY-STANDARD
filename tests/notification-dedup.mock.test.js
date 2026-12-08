/**
 * 共通通知イベントキー・配信台帳・再送の GAS モックテスト（node --test）。
 * スプレッドシート、スクリプトプロパティ、LINE への通信をモックする。
 */
'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { createGasEnv } = require('./helpers/gas-env');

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
    props: { LINE_CHANNEL_ACCESS_TOKEN: 'mock-token' },
    fetch: (url) => ({ code: url.endsWith('/push') ? response() : 200, body: {} })
  });
  let now = Date.parse('2026-12-08T02:00:00Z');
  e.ctx.Date = class extends Date {
    constructor(...args) { super(...(args.length ? args : [now])); }
    static now() { return now; }
  };
  e.ctx.SpreadsheetApp.flush = () => {};
  return Object.assign(e, {
    advance: (minutes) => { now += minutes * 60_000; },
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

test('retry window ends exactly 23 hours after the first attempt even with a recent failure', () => {
  const e = deliveryEnv(() => 429);
  const first = e.queue();
  e.advance(23 * 60 - 1);
  assert.equal(e.retry().processed, 1);
  e.advance(1);
  assert.equal(e.retry().expired, 1);
  assert.equal(e.ledger()[0]['結果'], '失敗');
  assert.match(e.ledger()[0]['エラー内容'], /23時間/);
  assert.equal(e.pushes().length, 2);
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
  e.advance(1);
  assert.equal(e.retry().processed, 1);
  e.advance(5);
  assert.equal(e.retry().processed, 1);
  e.advance(15);
  const update = e.ctx.updateRow_;
  e.ctx.updateRow_ = (sheet, row, patch) => {
    if (patch['結果'] === '失敗') throw new Error('simulated interruption before result is recorded');
    return update(sheet, row, patch);
  };
  assert.throws(() => e.retry(), /simulated interruption/);
  e.ctx.updateRow_ = update;
  assert.equal(e.ledger()[0]['結果'], '処理中');
  assert.equal(e.ledger()[0]['再試行回数'], 3);
  assert.equal(e.retry().processed, 0);
  e.advance(15);
  assert.equal(e.retry().processed, 0);
  assert.equal(e.ledger()[0]['結果'], '失敗');
  assert.match(e.ledger()[0]['エラー内容'], /再試行上限/);
  assert.equal(e.pushes().length, 4);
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
  assert.equal(e.ledger()[0]['初回試行日時'], '2026-12-10 11:00:00');
  e.advance(60);
  assert.equal(e.retry().processed, 0);
  assert.equal(e.pushes().length, 1);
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
    safeSnapshot: { number: 'SS-261208-000001', ...safeSnapshot }
  };
}

function v2Env(respond = () => ({ status: 200 })) {
  const { ctx } = env();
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
  const worker = ctx.createV2NotificationMock_(options);
  return { worker, bindings, renders, sent, options, advance: (minutes) => { now += minutes * 60_000; } };
}

const v2Cases = [
  ['RESERVATION_CHANGED', V2_SETTLEMENT, { number: 'SKY-20261208-ABC123', total: '149000' }],
  ['ADDITIONAL_PAYMENT_COMPLETED', V2_SETTLEMENT, { number: 'TEST-20261208-ABC123', total: '149000' }],
  ['RESERVATION_CANCELLED', '4', {}],
  ['REFUND_COMPLETED', refundId, { refund: '20000', refundType: '一部', cancelled: true }]
];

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
  });
}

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
