/**
 * 共通通知イベントキー（GAS側）のモックテスト（node --test）。
 * docs/notification-dedup-contract.md の設計のうち、GAS単独で完結する
 * 冪等キー生成・検証ロジックのみを対象とする。実際の LINE 送信・BACK との
 * 契約合意は対象外（別途 BACK との合意後に接続する）。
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
