'use strict';

const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { registerHooks } = require('node:module');
const path = require('node:path');
const test = require('node:test');
const { createGasEnv } = require('../helpers/gas-env');

// Run with Node 24 and an installed WEB checkout at ../back-live or WEB_CHECKOUT.
test('the WEB signer and GAS block receipt and approval raised before the GAS window', async t => {
  const web = path.resolve(process.env.WEB_CHECKOUT || path.join(__dirname, '../../../back-live'));
  const notifications = path.join(web, 'src/lib/notifications');
  const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
      return nextResolve(specifier === './staff-live' ? './staff-live.ts' : specifier, context);
    }
  });
  t.after(() => hook.deregister());
  const { groupPayload, groupRouteVersion, groupTransport } = require(path.join(notifications, 'gas.ts'));
  const { staffLiveLineAllowedUntil, staffLiveLineWindow } = require(path.join(notifications, 'staff-live.ts'));

  const secret = 'mock-shared-key';
  const operationsKey = 'cmx30fzvt0001s601z0d14aew';
  const groupId = 'C' + '1'.repeat(32);
  const adminBase = 'https://admin.example.com/admin/reservations';
  const reservationId = 'c' + 'a'.repeat(24);
  const types = ['REQUEST_RECEIVED', 'REQUEST_APPROVED'];
  const iso = time => new Date(time).toISOString();
  const raisedAt = Date.parse('2026-12-10T08:00:00Z');
  const until = iso(raisedAt + 60 * 60 * 1000);
  let now = raisedAt;
  const previousUntil = process.env.STAFF_LIVE_LINE_ALLOWED_UNTIL;
  process.env.STAFF_LIVE_LINE_ALLOWED_UNTIL = until;
  t.after(() => {
    if (previousUntil === undefined) delete process.env.STAFF_LIVE_LINE_ALLOWED_UNTIL;
    else process.env.STAFF_LIVE_LINE_ALLOWED_UNTIL = previousUntil;
  });

  const env = createGasEnv({ props: {
    GROUP_NOTIFICATION_LIVE: 'ON',
    GROUP_NOTIFICATION_ROUTES: JSON.stringify({
      [operationsKey]: { groupId, enabled: true, events: types, scopes: [{}] }
    }),
    GROUP_NOTIFICATION_ADMIN_BASE_URL: adminBase,
    RESERVATION_WEBHOOK_SECRET: secret,
    LINE_CHANNEL_ACCESS_TOKEN: 'mock-line-token'
  } });
  env.ctx.Date = class extends Date { static now() { return now; } };
  const transport = groupTransport({ url: 'https://gas.example.test/exec', secret }, async (_url, options) => {
    return new Response(JSON.stringify(env.doPost(JSON.parse(options.body))));
  }, () => now);

  const raise = (type, eventId) => {
    const occurredAt = new Date(now);
    return {
      id: eventId, reservationId, eventKey: reservationId + ':' + type, type, occurredAt,
      routingPolicyVersion: 7,
      safeSnapshot: {
        number: 'SS-20261210-AB2CD3', flightAt: '2026-12-11T08:00:00.000Z', passengers: 1, total: '50',
        staffLive: true, test: true, staffLiveLineAllowedUntil: staffLiveLineAllowedUntil(occurredAt)?.toISOString()
      }
    };
  };
  const serialize = event => JSON.stringify(groupPayload(
    event, 'staff-live-line', groupRouteVersion(groupId, adminBase), randomUUID()
  ));
  const priorEvents = types.map((type, index) => raise(type, 'c' + String(index).repeat(24)));
  const payloads = priorEvents.map(serialize);
  const denied = { outcome: 'FAILED', error: 'STAFF_LIVE_NOT_PERMITTED' };
  assert.deepEqual(await transport(payloads[0]), denied);

  now += 1000;
  env.props.GROUP_NOTIFICATION_STAFF_LIVE_FROM = iso(now);
  env.props.GROUP_NOTIFICATION_STAFF_LIVE_UNTIL = until;
  for (const [index, payload] of payloads.entries()) {
    assert.equal(staffLiveLineWindow(priorEvents[index], new Date(now))?.toISOString(), until);
    assert.equal(JSON.parse(payload).occurredAt, iso(raisedAt));
    assert.deepEqual(await transport(payload), denied);
  }
  assert.equal(env.fetchCalls.length, 0);

  for (const [index, type] of types.entries()) {
    const event = raise(type, 'c' + String(index + types.length).repeat(24));
    assert.equal((await transport(serialize(event))).outcome, 'ACCEPTED');
  }
  const pushes = env.linePosts('/message/push');
  assert.equal(pushes.length, 2);
  for (const call of pushes) assert.equal(call.json.to, groupId);
});
