'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createHmac, randomBytes } = require('node:crypto');
const { createGasEnv, relayEnvelope } = require('./helpers/gas-env');

const user = 'U' + 'a'.repeat(32);
const bot = 'U' + 'f'.repeat(32);
const id = 'INQ-20261210-0001';
const sheet = '問い合わせ管理';
const chatSecret = 'mock-chat';
const operatorSecret = 'mock-operator';
const relaySecret = 'mock-relay';
const requestId = () => 'req_' + randomBytes(16).toString('hex');

function environment(options = {}) {
  const env = createGasEnv({ props: {
    SPREADSHEET_ID: 'mock-spreadsheet',
    LINE_CHANNEL_ACCESS_TOKEN: 'mock-token',
    CHAT_API_SECRET: chatSecret,
    GAS_OPERATOR_API_SECRET: operatorSecret,
    RELAY_SHARED_SECRET: relaySecret
  } });
  if (options.seed !== false) {
    env.ctx.appendRow_(sheet, {
      '受付ID': id, 'LINEユーザーID': user, '受付日時': '2026-01-01 00:00:00', '内容': '問い合わせです',
      '対応状況': '未対応', '担当者': '手入力の名前', '自動返信有効': false
    });
  }
  return env;
}

function envelope(kind, body, secret, ts = Date.now()) {
  const raw = JSON.stringify(body);
  const sig = createHmac('sha256', secret).update(ts + '.' + raw).digest('base64');
  return { kind, ts, body: raw, sig };
}

function chat(env, op, args = {}) {
  const kind = 'chat_api';
  return env.doPost(envelope(kind, { kind, v: 1, op, requestId: requestId(), actor: 'staff-a', lineUserId: user, ...args }, chatSecret));
}

function operator(env, op, args = {}) {
  const kind = 'operator_state';
  return env.doPost(envelope(kind, { kind, v: 1, op, requestId: requestId(), lineUserId: user, ...args }, operatorSecret));
}

function inquiry(env, inquiryId = id) {
  const result = chat(env, 'get_inquiry', { inquiryId });
  assert.equal(result.ok, true, JSON.stringify(result));
  return result;
}

function version(item) {
  return { inquiryId: item.inquiryId, expectedUpdatedAt: item.expectedUpdatedAt };
}

function replyArgs(item) {
  return { ...version(item), replyToMessageId: item.replyToMessageId, text: '担当者からのご返信', idempotencyKey: 'idem_1111111111111111' };
}

function webhook(type, fields) {
  return {
    type, source: { type: 'user', userId: user }, timestamp: Date.now(), replyToken: randomBytes(16).toString('hex'),
    webhookEventId: randomBytes(13).toString('hex').toUpperCase(), ...fields
  };
}

function receive(env, events, verified = true) {
  const body = { destination: bot, events };
  return env.doPost(verified ? relayEnvelope(body, relaySecret) : body);
}

test('WEB 互換の署名検証と自動返信切替。古いトークンを拒否し、案件状態を維持する', () => {
  const env = environment();
  const kind = 'chat_api';
  const body = { v: 1, kind, requestId: requestId(), actor: 'staff-a', op: 'list_conversations' };
  assert.equal(env.doPost(envelope(kind, body, operatorSecret)).error, 'unauthorized');
  assert.equal(env.doPost(envelope(kind, body, chatSecret, Date.now() - 3600000)).error, 'unauthorized');
  const list = env.doPost(envelope(kind, body, chatSecret));
  assert.equal(list.requestId, body.requestId);
  assert.equal(list.result, 'ok');
  assert.equal(list.conversations[0].inquiryId, id);
  assert.equal(list.conversations[0].lastDirection, 'in');
  const state = operator(env, 'get').state;
  assert.match(state.stateToken, /^st_[0-9a-f]{18}$/);
  assert.equal(state.source, 'sheet');
  assert.equal(state.mode, 'operator');
  const auto = operator(env, 'set', { actor: 'staff-a', mode: 'auto', ifStateToken: state.stateToken });
  assert.equal(auto.state.autoReplyEnabled, true);
  assert.equal(operator(env, 'set', { actor: 'staff-b', mode: 'operator', ifStateToken: state.stateToken }).error, 'conflict');
  const stopped = operator(env, 'set', { actor: 'staff-a', mode: 'operator', ifStateToken: auto.state.stateToken });
  assert.notEqual(stopped.state.stateToken, state.stateToken);
  assert.equal(env.rows(sheet)[0]['担当者'], '手入力の名前');
  assert.equal(inquiry(env).inquiry.status, 'UNHANDLED');
  assert.equal(env.fetchCalls.length, 0);
});

test('受付IDと元の本文メッセージIDを紐づけ、署名付き停止中メッセージだけを履歴化する', () => {
  const env = environment({ seed: false });
  const original = webhook('message', { message: { type: 'text', id: '90071992547409939999', text: 'ヘリの座席の色は？' } });
  const action = webhook('postback', { postback: { data: 'a=inq_handoff' } });
  receive(env, [original, action]);
  const row = env.rows(sheet)[0];
  const inquiryId = row['受付ID'];
  assert.equal(row['LINEイベントID'], action.webhookEventId);
  assert.equal(row['本文LINEイベントID'], original.webhookEventId);
  assert.equal(row['LINEメッセージID'], original.message.id);
  assert.equal(row['自動返信有効'], false);
  const extra = webhook('message', { timestamp: Date.now() + 1000, message: { type: 'text', id: '222222222222222222', text: '追加情報' } });
  receive(env, [extra, { ...extra, webhookEventId: randomBytes(13).toString('hex').toUpperCase() }]);
  receive(env, [webhook('message', { message: { type: 'text', id: '333333333333333333', text: '未検証本文' } })], false);
  const data = chat(env, 'get_messages', { limit: 1 });
  assert.equal(data.hasMore, true);
  assert.equal(data.messages[0].text, '追加情報');
  assert.equal(data.messages[0].inquiryId, inquiryId);
  assert.equal(data.messages[0].verified, true);
  assert.equal(chat(env, 'get_messages', { before: data.nextCursor }).messages[0].lineMessageId, original.message.id);
  assert.equal(inquiry(env, inquiryId).events.length, 2);
  assert.equal(env.linePosts('/v2/bot/message/reply').length, 2);
});

test('担当取得、送信中の別スタッフ操作、冪等再送、引き継ぎ、完了と完了後新着', () => {
  const env = environment();
  const open = inquiry(env).inquiry;
  const claimed = chat(env, 'assign_inquiry', { ...version(open), assigneeId: 'staff-a' }).inquiry;
  assert.equal(chat(env, 'assign_inquiry', { ...version(open), actor: 'staff-b', assigneeId: 'staff-b' }).error, 'conflict');
  const args = replyArgs(claimed);
  env.setFetch(() => {
    const pending = inquiry(env).inquiry;
    assert.equal(chat(env, 'assign_inquiry', { ...version(pending), assigneeId: 'staff-b' }).error, 'in_progress');
    assert.equal(chat(env, 'send_reply', { ...replyArgs(pending), actor: 'staff-b', idempotencyKey: 'idem_2222222222222222' }).error, 'in_progress');
    assert.equal(chat(env, 'send_reply', args).message.status, 'pending');
    return { code: 200, body: { sentMessages: [{ id: '555555555555555555' }] } };
  });
  const sent = chat(env, 'send_reply', args);
  assert.equal(sent.result, 'sent', JSON.stringify(sent));
  assert.equal(sent.message.actor, 'staff-a');
  assert.match(sent.message.sentAt, /^\d{4}-/);
  assert.deepEqual(sent.lineMessageIds, ['555555555555555555']);
  assert.equal(chat(env, 'send_reply', args).replayed, true);
  assert.equal(chat(env, 'send_reply', { ...args, actor: 'staff-b' }).error, 'idempotency_key_reused');
  assert.equal(env.linePosts('/v2/bot/message/push').length, 1);
  const answered = inquiry(env).inquiry;
  assert.equal(answered.lastReplyBy, 'staff-a');
  assert.equal(answered.lastReplyAt, sent.message.sentAt);
  assert.equal(answered.unansweredCount, 0);
  const changed = chat(env, 'assign_inquiry', { ...version(answered), assigneeId: 'staff-b' }).inquiry;
  assert.equal(chat(env, 'complete_inquiry', version(changed)).error, 'in_progress');
  const done = chat(env, 'complete_inquiry', { ...version(changed), actor: 'staff-b' }).inquiry;
  assert.equal(done.completedBy, 'staff-b');
  assert.equal(done.status, 'RESOLVED');
  assert.equal(operator(env, 'get').state.mode, 'operator');
  const history = inquiry(env).events.find((event) => event.type === 'assignment' && event.to === 'staff-b');
  assert.equal(history.from, 'staff-a');
  const extra = webhook('message', { timestamp: Date.parse(done.completedAt) + 1000, message: { type: 'text', id: '4', text: '再質問' } });
  receive(env, [extra]);
  const reopened = inquiry(env).inquiry;
  assert.equal(reopened.status, 'IN_PROGRESS');
  assert.equal(reopened.completedAt, null);
  assert.equal(reopened.unansweredCount, 1);
});

test('旧 WEB の返信入力で取得し、受付結果不明は同じ LINE retry key だけで復旧する', () => {
  const env = environment();
  const args = { text: 'ご連絡ありがとうございます', idempotencyKey: 'idem_legacy_1111111111' };
  let attempt = 0;
  env.setFetch(() => {
    attempt++;
    if (attempt === 1) throw new Error('mock timeout');
    if (attempt === 2) return { code: 409 };
    return { code: 409, headers: { 'X-Line-Accepted-Request-Id': 'accepted-mock' } };
  });
  const first = chat(env, 'send_reply', args);
  assert.equal(first.result, 'unknown');
  assert.equal(chat(env, 'send_reply', { ...args, idempotencyKey: 'idem_other_2222222222' }).error, 'in_progress');
  assert.equal(chat(env, 'send_reply', args).result, 'unknown');
  const recovered = chat(env, 'send_reply', args);
  assert.equal(recovered.result, 'sent');
  assert.equal(recovered.resent, true);
  assert.equal(recovered.message.sentAt, null);
  const keys = env.linePosts('/v2/bot/message/push').map((call) => call.params.headers['X-Line-Retry-Key']);
  assert.equal(keys.length, 3);
  assert.equal(new Set(keys).size, 1);
  assert.equal(chat(env, 'send_reply', { ...args, idempotencyKey: 'idem_other_2222222222' }).error, 'in_progress');
});

test('外部返信は送信せず、返信者不明・経路・記録者と日時を区別する', () => {
  const env = environment();
  const item = inquiry(env).inquiry;
  const args = { ...version(item), replyToMessageId: item.replyToMessageId, externalRoute: 'official_account_manager', actor: 'staff-b' };
  assert.equal(chat(env, 'record_external_reply', args).result, 'changed');
  assert.equal(chat(env, 'record_external_reply', args).error, 'conflict');
  const recorded = inquiry(env).events.find((event) => event.type === 'external_reply');
  assert.equal(recorded.channel, 'external');
  assert.equal(recorded.actor, null);
  assert.equal(recorded.externalRoute, 'official_account_manager');
  assert.equal(recorded.senderIdentification, 'unavailable');
  assert.equal(recorded.recordedBy, 'staff-b');
  assert.equal(recorded.sentAt, null);
  assert.match(recorded.at, /^\d{4}-/);
  assert.equal(chat(env, 'send_reply', replyArgs(inquiry(env).inquiry)).error, 'conflict');
  assert.equal(env.fetchCalls.length, 0);
});

test('送信結果を手動照合しても元の返信者と照合者を分ける', () => {
  const env = environment();
  env.setFetch(() => ({ code: 502 }));
  const sent = chat(env, 'send_reply', replyArgs(inquiry(env).inquiry));
  assert.equal(sent.result, 'unknown');
  const item = inquiry(env).inquiry;
  const result = chat(env, 'reconcile_reply', {
    ...version(item), replyMessageId: sent.message.messageId, outcome: 'sent', actor: 'staff-b',
    sentAt: new Date(Date.now() - 100).toISOString()
  });
  assert.equal(result.result, 'changed');
  const record = inquiry(env).events.find((event) => event.type === 'reply');
  assert.equal(record.actor, 'staff-a');
  assert.equal(record.reconciledBy, 'staff-b');
  assert.equal(result.inquiry.lastReplyBy, 'staff-a');
});

test('LINE 受付後の台帳書き込み失敗から、同じ送信予約を使って回復する', () => {
  const env = environment();
  const args = replyArgs(inquiry(env).inquiry);
  const originalWrite = env.ctx.writeStaffEvent_;
  env.ctx.writeStaffEvent_ = (event) => {
    if (event.status === 'sent') throw new Error('mock spreadsheet failure');
    originalWrite(event);
  };
  const unknown = chat(env, 'send_reply', args);
  assert.equal(unknown.result, 'unknown');
  assert.equal(unknown.error, 'state_unavailable');
  assert.equal(chat(env, 'send_reply', args).message.status, 'pending');
  assert.equal(env.linePosts('/v2/bot/message/push').length, 1);

  env.ctx.writeStaffEvent_ = originalWrite;
  const sheetCell = env.sheets['問い合わせ対応履歴'].data[1];
  const persisted = JSON.parse(sheetCell[0]);
  persisted.leaseUntil = Date.now() - 1;
  sheetCell[0] = JSON.stringify(persisted);
  env.setFetch(() => ({ code: 409, headers: { 'X-Line-Accepted-Request-Id': 'accepted-mock' } }));
  assert.equal(chat(env, 'send_reply', args).result, 'sent');
  const sends = env.linePosts('/v2/bot/message/push');
  assert.equal(sends.length, 2);
  assert.equal(sends[0].params.headers['X-Line-Retry-Key'], sends[1].params.headers['X-Line-Retry-Key']);
});

test('同じ LINE ユーザーに複数の受付があっても案件指定とページングを維持する', () => {
  const env = environment();
  const second = 'INQ-20261210-0002';
  env.ctx.appendRow_(sheet, {
    '受付ID': second, 'LINEユーザーID': user, '受付日時': '2026-01-02 00:00:00', '内容': 'New',
    '対応状況': '未対応', '自動返信有効': false
  });
  const firstPage = chat(env, 'list_inquiries', { limit: 1 });
  assert.equal(firstPage.inquiries[0].inquiryId, second);
  const lastPage = chat(env, 'list_inquiries', { limit: 1, cursor: firstPage.nextCursor });
  assert.equal(lastPage.inquiries[0].inquiryId, id);
  assert.equal(lastPage.nextCursor, null);
  const selected = chat(env, 'get_messages', { inquiryId: id });
  assert.equal(selected.messages.length, 1);
  assert.equal(selected.messages[0].inquiryId, id);
  assert.equal(chat(env, 'send_reply', replyArgs(inquiry(env).inquiry)).message.inquiryId, id);
  assert.equal(inquiry(env, second).inquiry.unansweredCount, 1);
});
