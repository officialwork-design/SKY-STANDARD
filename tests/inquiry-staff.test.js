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
  return env.doPost(envelope(kind, { kind, v: 1, op, requestId: requestId(), actor: 'staff-a', lineUserId: user, ...args }, chatSecret, env.ctx.Date?.now() ?? Date.now()));
}

function operator(env, op, args = {}) {
  const kind = 'operator_state';
  return env.doPost(envelope(kind, { kind, v: 1, op, requestId: requestId(), lineUserId: user, ...args }, operatorSecret, env.ctx.Date?.now() ?? Date.now()));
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
  const original = webhook('message', { timestamp: Date.now() - 10000, message: { type: 'text', id: '90071992547409939999', text: 'ヘリの座席の色は？' } });
  const action = webhook('postback', { postback: { data: 'a=inq_handoff' } });
  receive(env, [original, action]);
  const row = env.rows(sheet)[0];
  const inquiryId = row['受付ID'];
  assert.equal(row['LINEイベントID'], action.webhookEventId);
  assert.equal(row['本文LINEイベントID'], original.webhookEventId);
  assert.equal(row['LINEメッセージID'], original.message.id);
  assert.equal(row['本文LINE受信日時'], new Date(original.timestamp).toISOString());
  assert.equal(row['自動返信有効'], false);
  const extra = webhook('message', { timestamp: original.timestamp + 1000, message: { type: 'text', id: '222222222222222222', text: '追加情報' } });
  receive(env, [extra, { ...extra, webhookEventId: randomBytes(13).toString('hex').toUpperCase() }]);
  receive(env, [webhook('message', { message: { type: 'text', id: '333333333333333333', text: '未検証本文' } })], false);
  const data = chat(env, 'get_messages', { limit: 1 });
  assert.equal(data.hasMore, true);
  assert.equal(data.messages[0].text, '追加情報');
  assert.equal(data.messages[0].inquiryId, inquiryId);
  assert.equal(data.messages[0].verified, true);
  const intake = chat(env, 'get_messages', { before: data.nextCursor }).messages[0];
  assert.equal(intake.lineMessageId, original.message.id);
  assert.equal(intake.at, new Date(original.timestamp).toISOString());
  const detail = inquiry(env, inquiryId);
  assert.ok(Date.parse(detail.inquiry.receivedAt) > extra.timestamp);
  assert.equal(detail.inquiry.replyToMessageId, data.messages[0].messageId);
  assert.equal(detail.events.length, 2);
  assert.equal(env.linePosts('/v2/bot/message/reply').length, 2);
});

test('入力待ちから直接受け付けた本文にも LINE イベント時刻を使う', () => {
  const env = environment({ seed: false });
  const start = webhook('postback', { postback: { data: 'a=inq_operator' } });
  const text = webhook('message', {
    timestamp: start.timestamp - 10000, message: { type: 'text', id: '1', text: '担当者への質問' }
  });
  receive(env, [start, text]);
  const row = env.rows(sheet)[0];
  const detail = inquiry(env, row['受付ID']);
  assert.equal(row['本文LINE受信日時'], new Date(text.timestamp).toISOString());
  assert.equal(detail.events[0].receivedAt, new Date(text.timestamp).toISOString());
  assert.equal(detail.events[0].at, detail.inquiry.receivedAt);
  assert.ok(Date.parse(detail.inquiry.receivedAt) > text.timestamp);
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

test('会話画面の返信対象を使い、受付結果不明は同じ LINE retry key だけで復旧する', () => {
  const env = environment();
  const args = replyArgs(chat(env, 'get_messages').replyContext);
  let attempt = 0;
  env.setFetch(() => {
    attempt++;
    if (attempt === 1) throw new Error('mock timeout');
    if (attempt === 2) return { code: 409 };
    return { code: 409, headers: { 'X-Line-Accepted-Request-Id': 'accepted-mock' } };
  });
  const first = chat(env, 'send_reply', args);
  assert.equal(first.result, 'unknown');
  assert.equal(chat(env, 'send_reply', {
    ...replyArgs(chat(env, 'get_messages').replyContext), idempotencyKey: 'idem_other_2222222222'
  }).error, 'in_progress');
  assert.equal(chat(env, 'send_reply', args).result, 'unknown');
  const recovered = chat(env, 'send_reply', args);
  assert.equal(recovered.result, 'sent');
  assert.equal(recovered.resent, true);
  assert.equal(recovered.message.sentAt, null);
  const answered = inquiry(env).inquiry;
  assert.equal(answered.lastReplyBy, 'staff-a');
  assert.equal(answered.lastReplyAt, null);
  assert.equal(answered.unansweredCount, 0);
  const keys = env.linePosts('/v2/bot/message/push').map((call) => call.params.headers['X-Line-Retry-Key']);
  assert.equal(keys.length, 3);
  assert.equal(new Set(keys).size, 1);
  assert.equal(chat(env, 'send_reply', { ...replyArgs(answered), idempotencyKey: 'idem_other_2222222222' }).error, 'conflict');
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

test('送信結果を時刻不明で手動照合しても元の返信者と照合者を分ける', () => {
  const env = environment();
  const previous = chat(env, 'send_reply', { ...replyArgs(inquiry(env).inquiry), actor: 'staff-b' });
  assert.equal(previous.result, 'sent');
  receive(env, [webhook('message', { message: { type: 'text', id: '2', text: '新着' } })]);
  const transferred = chat(env, 'assign_inquiry', { ...version(inquiry(env).inquiry), assigneeId: 'staff-a' }).inquiry;
  env.setFetch(() => ({ code: 502 }));
  const sent = chat(env, 'send_reply', { ...replyArgs(transferred), idempotencyKey: 'idem_2222222222222222' });
  assert.equal(sent.result, 'unknown');
  const item = inquiry(env).inquiry;
  assert.equal(item.lastReplyBy, 'staff-b');
  const result = chat(env, 'reconcile_reply', {
    ...version(item), replyMessageId: sent.message.messageId, outcome: 'sent', actor: 'staff-b'
  });
  assert.equal(result.result, 'changed');
  const record = inquiry(env).events.find((event) => event.id === sent.message.messageId);
  assert.equal(record.actor, 'staff-a');
  assert.equal(record.reconciledBy, 'staff-b');
  assert.equal(result.inquiry.lastReplyBy, 'staff-a');
  assert.equal(result.inquiry.lastReplyAt, null);
  assert.equal(result.inquiry.unansweredCount, 0);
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
  env.cache.clear();
  const recovered = chat(env, 'send_reply', args);
  assert.equal(recovered.result, 'sent');
  assert.equal(recovered.replayed, true);
  assert.equal(env.linePosts('/v2/bot/message/push').length, 1);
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

test('WEB 会話画面の下書きは新しい受付に付け替わらない', () => {
  const env = environment();
  const opened = chat(env, 'get_messages');
  assert.equal(opened.replyContext.inquiryId, id);
  assert.equal(opened.replyContext.replyToMessageId, opened.messages[0].messageId);
  const args = replyArgs(opened.replyContext);
  const second = 'INQ-20261210-0002';
  env.ctx.appendRow_(sheet, {
    '受付ID': second, 'LINEユーザーID': user, '受付日時': '2026-01-02 00:00:00',
    '内容': '2件目', '対応状況': '未対応', '自動返信有効': false
  });
  assert.equal(chat(env, 'get_messages').replyContext.inquiryId, second);
  assert.equal(chat(env, 'send_reply', args).error, 'conflict');
  assert.equal(chat(env, 'send_reply', { text: args.text, idempotencyKey: args.idempotencyKey }).error, 'bad_request');
  assert.equal(inquiry(env, id).inquiry.unansweredCount, 1);
  assert.equal(inquiry(env, second).inquiry.unansweredCount, 1);
  assert.equal(env.linePosts('/v2/bot/message/push').length, 0);
});

test('新着後も同じ受付の元の受信に外部返信を記録できる', () => {
  const env = environment();
  const original = inquiry(env).inquiry;
  receive(env, [webhook('message', { message: { type: 'text', id: '2', text: '新着' } })]);
  const latest = inquiry(env).inquiry;
  assert.notEqual(latest.replyToMessageId, original.replyToMessageId);
  const oldTarget = { replyToMessageId: original.replyToMessageId, externalRoute: 'official_account_manager' };
  assert.equal(chat(env, 'record_external_reply', { ...version(original), ...oldTarget }).error, 'conflict');
  assert.equal(chat(env, 'record_external_reply', {
    ...version(latest), replyToMessageId: 'receipt:INQ-20261210-0002'
  }).error, 'conflict');
  const recorded = chat(env, 'record_external_reply', { ...version(latest), ...oldTarget });
  assert.equal(recorded.result, 'changed');
  assert.equal(recorded.inquiry.replyToMessageId, latest.replyToMessageId);
  assert.equal(recorded.inquiry.unansweredCount, 1);
  const external = inquiry(env).events.find((event) => event.type === 'external_reply');
  assert.equal(external.replyToMessageId, original.replyToMessageId);
  assert.equal(env.linePosts('/v2/bot/message/push').length, 0);
});

test('LINE 429 の Retry-After を守り、待機後に同じキーで送信する', () => {
  const env = environment();
  let now = Date.now();
  env.ctx.Date = class extends Date {
    static now() { return now; }
  };
  const args = replyArgs(chat(env, 'get_messages').replyContext);
  env.setFetch(() => ({ code: 429, headers: { 'Retry-After': '2' } }));
  const limited = chat(env, 'send_reply', args);
  assert.equal(limited.error, 'line_rate_limited');
  assert.equal(limited.retryable, true);
  assert.equal(limited.retryAfterMs, 2000);
  now += 1999;
  assert.equal(chat(env, 'send_reply', args).retryAfterMs, 1);
  assert.equal(env.linePosts('/v2/bot/message/push').length, 1);
  now++;
  env.setFetch(() => ({ code: 200 }));
  assert.equal(chat(env, 'send_reply', args).result, 'sent');
  const sends = env.linePosts('/v2/bot/message/push');
  assert.equal(sends.length, 2);
  assert.equal(sends[0].params.headers['X-Line-Retry-Key'], sends[1].params.headers['X-Line-Retry-Key']);
});

test('LINE 429 の後に新着が入ると、同じキーでも古い対象には送信しない', () => {
  const env = environment();
  const args = replyArgs(chat(env, 'get_messages').replyContext);
  env.setFetch(() => ({ code: 429, headers: { 'Retry-After': '0' } }));
  assert.equal(chat(env, 'send_reply', args).error, 'line_rate_limited');
  receive(env, [webhook('message', { message: { type: 'text', id: '2', text: '新着' } })]);
  assert.equal(chat(env, 'send_reply', args).error, 'conflict');
  assert.equal(env.linePosts('/v2/bot/message/push').length, 1);
});

test('並行する引き継ぎと後日の再処理で、本文の受付と受付完了返信は一度だけ', () => {
  const env = environment({ seed: false });
  const original = webhook('message', { message: { type: 'text', id: '12345', text: '座席の色は？' } });
  const first = webhook('postback', { postback: { data: 'a=inq_handoff' } });
  const second = webhook('postback', { postback: { data: 'a=inq_handoff' } });
  receive(env, [original]);
  env.cache.clear();
  let overlappingId;
  env.setFetch((url) => {
    if (url.endsWith('/message/reply')) {
      // 受付完了応答中にキャッシュを失い、同じ本文を参照する別の操作が重なる。
      env.cache.clear();
      assert.equal(env.rows(sheet).length, 1, 'LINE を呼ぶ前に受付IDが確定している');
      overlappingId = env.ctx.handoffLastMessage_(second, user, original.webhookEventId);
    }
    return { code: 200 };
  });
  assert.equal(receive(env, [first]).ok, true);
  const row = env.rows(sheet)[0];
  assert.equal(overlappingId, row['受付ID']);
  assert.equal(row['本文LINEイベントID'], original.webhookEventId);
  assert.equal(env.linePosts('/v2/bot/message/reply').length, 2);

  env.cache.clear();
  assert.equal(receive(env, [second, first]).ok, true);
  assert.equal(env.rows(sheet).length, 1);
  assert.equal(env.linePosts('/v2/bot/message/reply').length, 2);
});

test('過去の重複受付が残っていても、別の受付・キー・担当者から同じ本文に再送できない', () => {
  for (const shared of ['LINEメッセージID', '本文LINEイベントID']) {
    const env = environment({ seed: false });
    const otherId = 'INQ-20261210-0002';
    const original = webhook('message', {});
    const identity = shared === 'LINEメッセージID' ? '12345' : original.webhookEventId;
    env.ctx.appendRow_(sheet, {
      '受付ID': id, 'LINEユーザーID': user, '受付日時': '2026-01-01 00:00:00',
      '自動返信有効': false, [shared]: identity
    });
    env.ctx.appendRow_(sheet, {
      '受付ID': otherId, 'LINEユーザーID': user, '受付日時': '2026-01-01 00:00:01',
      '自動返信有効': false, [shared === '本文LINEイベントID' ? 'LINEイベントID' : shared]: identity
    });
    const second = { ...replyArgs(inquiry(env, otherId).inquiry), actor: 'staff-b', idempotencyKey: 'idem_2222222222222222' };
    env.setFetch(() => {
      assert.equal(chat(env, 'send_reply', second).error, 'in_progress');
      return { code: 200 };
    });
    assert.equal(chat(env, 'send_reply', replyArgs(inquiry(env).inquiry)).result, 'sent');
    assert.equal(chat(env, 'send_reply', second).error, 'conflict');
    assert.equal(env.linePosts('/v2/bot/message/push').length, 1);
  }
});

test('受信と Bot 再開が競合しても、有人対応に振り分けた本文は正しい受付に一度だけ残る', () => {
  const env = environment();
  const state = operator(env, 'get').state;
  let locked = false;
  env.ctx.LockService.getScriptLock = () => ({
    tryLock() {
      if (locked) return false;
      locked = true;
      return true;
    },
    releaseLock() { locked = false; }
  });
  const write = env.ctx.writeStaffEvent_;
  const resume = () => operator(env, 'set', { actor: 'staff-a', mode: 'auto', ifStateToken: state.stateToken });
  let overlap;
  env.ctx.writeStaffEvent_ = (event) => {
    if (event.type === 'inbound') overlap = resume();
    return write(event);
  };
  const incoming = webhook('message', { message: { type: 'text', id: '12345', text: '切替直前の本文' } });
  assert.equal(receive(env, [incoming]).ok, true);
  assert.equal(overlap.error, 'internal_error');
  assert.equal(resume().state.mode, 'auto');
  env.cache.clear();
  assert.equal(receive(env, [incoming]).ok, true);
  const events = inquiry(env).events.filter((event) => event.type === 'inbound');
  assert.equal(events.length, 1);
  assert.equal(events[0].text, incoming.message.text);
  assert.equal(events[0].verified, true);
  assert.equal(env.linePosts('/v2/bot/message/reply').length, 0);

  env.ctx.writeStaffEvent_ = write;
  const after = webhook('message', { message: { type: 'text', id: '12346', text: '予約' } });
  assert.equal(receive(env, [after]).handled, 1);
  assert.equal(env.linePosts('/v2/bot/message/reply').length, 1);
});

test('履歴保存の一時障害では受信を再試行でき、再配信の本文を一度だけ保存する', () => {
  const env = environment();
  const incoming = webhook('message', { message: { type: 'text', id: '12345', text: '再配信される本文' } });
  const write = env.ctx.writeStaffEvent_;
  env.ctx.writeStaffEvent_ = () => { throw new Error('mock Sheets write failure'); };
  assert.equal(receive(env, [incoming]).retryable, 1);
  env.ctx.writeStaffEvent_ = write;
  const state = operator(env, 'get').state;
  assert.equal(operator(env, 'set', { actor: 'staff-a', mode: 'auto', ifStateToken: state.stateToken }).state.mode, 'auto');
  env.cache.set('relay-evt:' + incoming.webhookEventId, '1'); // GAS が中断し途中のキャッシュを残した場合
  const replay = { ...incoming, deliveryContext: { isRedelivery: true } };
  assert.equal(receive(env, [replay]).handled, 1);
  env.cache.clear();
  assert.equal(receive(env, [incoming]).handled, 1);
  const events = inquiry(env).events.filter((event) => event.type === 'inbound');
  assert.equal(events.length, 1);
  assert.equal(events[0].text, incoming.message.text);
  assert.equal(env.linePosts('/v2/bot/message/reply').length, 0);
});

test('429 の期限はキャッシュ消去と受付・送信キーの変更後も同じ宛先に適用する', () => {
  const env = environment();
  let now = Date.now();
  env.ctx.Date = class extends Date {
    static now() { return now; }
  };
  env.setFetch(() => ({ code: 429, headers: { 'Retry-After': '60' } }));
  const original = replyArgs(inquiry(env).inquiry);
  assert.equal(chat(env, 'send_reply', original).retryAfterMs, 60000);
  env.cache.clear();
  const retry = { ...replyArgs(inquiry(env).inquiry), idempotencyKey: 'idem_2222222222222222' };
  assert.equal(chat(env, 'send_reply', retry).retryAfterMs, 60000);
  const otherId = 'INQ-20261210-0002';
  env.ctx.appendRow_(sheet, {
    '受付ID': otherId, 'LINEユーザーID': user, '受付日時': '2026-01-02 00:00:00', '自動返信有効': false
  });
  const second = { ...replyArgs(inquiry(env, otherId).inquiry), idempotencyKey: 'idem_3333333333333333' };
  now += 59999;
  const waiting = chat(env, 'send_reply', second);
  assert.equal(waiting.error, 'line_rate_limited');
  assert.equal(waiting.retryable, true);
  assert.equal(waiting.retryAfterMs, 1);
  assert.equal(env.linePosts('/v2/bot/message/push').length, 1);
  now++;
  env.setFetch(() => ({ code: 200 }));
  assert.equal(chat(env, 'send_reply', second).result, 'sent');
  assert.equal(env.linePosts('/v2/bot/message/push').length, 2);
});

test('受付保存失敗後も本文・種別を保持し、キャッシュ消去と入力取消後の再配信で受付を確定する', () => {
  const env = environment({ seed: false });
  const incoming = webhook('message', { message: { type: 'text', id: '22345', text: 'チャーター見積の本文' } });
  receive(env, [webhook('postback', { postback: { data: 'a=inq_cat&c=4' } })]);
  env.cache.clear();
  const append = env.ctx.appendRow_;
  env.ctx.appendRow_ = (name, row) => {
    if (name === sheet) throw new Error('mock intake sheet failure');
    return append(name, row);
  };
  assert.equal(receive(env, [incoming]).retryable, 1);
  assert.equal(env.rows(sheet).length, 0);
  assert.equal(env.linePosts('/v2/bot/message/reply').length, 1);
  assert.equal(env.linePosts('/v2/bot/message/push').length, 0);
  env.ctx.appendRow_ = append;
  env.ctx.clearInquiryState_(user);
  env.cache.clear();
  assert.equal(receive(env, [incoming]).ok, true);
  const [row] = env.rows(sheet);
  assert.equal(row['種別'], 'チャーター見積');
  assert.equal(row['内容'], incoming.message.text);
  assert.ok(env.linePosts('/v2/bot/message/reply').at(-1).json.messages[0].text.includes(row['受付ID']));
  const current = operator(env, 'get').state;
  assert.equal(operator(env, 'set', { actor: 'staff-a', mode: 'auto', ifStateToken: current.stateToken }).ok, true);
  env.cache.clear();
  assert.equal(receive(env, [incoming]).ok, true);
  assert.equal(env.rows(sheet).length, 1);
  assert.equal(env.linePosts('/v2/bot/message/reply').length, 2);
});

test('プロパティが書けない場合、署名付き入力の案内を止め、保存済みの有人履歴は台帳から重複排除する', () => {
  const env = environment({ seed: false });
  const getProps = env.ctx.PropertiesService.getScriptProperties;
  let failedPrefix = 'INQUIRY_INPUT:';
  env.ctx.PropertiesService.getScriptProperties = () => {
    const props = getProps();
    return { ...props, setProperty(key, value) {
      if (key.startsWith(failedPrefix)) throw new Error('mock properties unavailable');
      return props.setProperty(key, value);
    } };
  };
  const start = webhook('postback', { postback: { data: 'a=inq_cat&c=5' } });
  assert.equal(receive(env, [start]).retryable, 1);
  assert.equal(env.linePosts('/v2/bot/message/reply').length, 0);
  failedPrefix = 'OPERATOR_MODE:';
  assert.equal(receive(env, [start]).ok, true);
  receive(env, [webhook('message', { message: { type: 'text', id: '32345', text: '受付本文' } })]);
  assert.equal(env.rows(sheet).length, 1);
  assert.equal(operator(env, 'get').state.mode, 'operator');

  failedPrefix = 'INQUIRY_ROUTE:';
  const incoming = webhook('message', { message: { type: 'text', id: '32346', text: '有人の追加本文' } });
  assert.equal(receive(env, [incoming]).ok, true);
  const state = operator(env, 'get').state;
  assert.equal(operator(env, 'set', { actor: 'staff-a', mode: 'auto', ifStateToken: state.stateToken }).ok, true);
  env.cache.clear();
  assert.equal(receive(env, [incoming]).ok, true);
  assert.equal(env.linePosts('/v2/bot/message/reply').length, 2);
  assert.equal(inquiry(env, env.rows(sheet)[0]['受付ID']).events.filter((event) => event.type === 'inbound').length, 1);
});

test('返信予約の保存またはロック取得に失敗した場合は LINE を呼ばない', () => {
  const env = environment();
  const args = replyArgs(inquiry(env).inquiry);
  const write = env.ctx.writeStaffEvent_;
  env.ctx.writeStaffEvent_ = () => { throw new Error('mock reserve write failure'); };
  assert.equal(chat(env, 'send_reply', args).error, 'internal_error');
  env.ctx.writeStaffEvent_ = write;
  const getLock = env.ctx.LockService.getScriptLock;
  env.ctx.LockService.getScriptLock = () => ({ tryLock: () => false });
  assert.equal(chat(env, 'send_reply', args).error, 'internal_error');
  const inbound = webhook('message', { message: { type: 'text', id: '42345', text: 'ロック復旧後に受信' } });
  assert.equal(receive(env, [inbound]).ok, false);
  assert.equal(env.linePosts('/v2/bot/message/push').length, 0);
  assert.equal(env.linePosts('/v2/bot/message/reply').length, 0);
  env.ctx.LockService.getScriptLock = getLock;
  assert.equal(receive(env, [inbound]).ok, true);
  assert.equal(inquiry(env).events.filter((event) => event.type === 'inbound').length, 1);
});

test('429 の台帳保存または記録用ロックに失敗しても Retry-After を復元する', () => {
  for (const failure of ['sheet', 'lock']) {
    const env = environment();
    let now = Date.now();
    env.ctx.Date = class extends Date {
      static now() { return now; }
    };
    const getLock = env.ctx.LockService.getScriptLock;
    const write = env.ctx.writeStaffEvent_;
    env.setFetch(() => {
      if (failure === 'sheet') env.ctx.writeStaffEvent_ = () => { throw new Error('mock outcome write failure'); };
      else env.ctx.LockService.getScriptLock = () => ({ tryLock: () => false });
      return { code: 429, headers: { 'Retry-After': '600' } };
    });
    const args = replyArgs(inquiry(env).inquiry);
    assert.equal(chat(env, 'send_reply', args).result, 'unknown');
    env.ctx.LockService.getScriptLock = getLock;
    env.ctx.writeStaffEvent_ = write;
    env.cache.clear();
    now += 7 * 60000 + 1;
    assert.equal(chat(env, 'send_reply', args).retryAfterMs, 179999);
    const different = { ...replyArgs(inquiry(env).inquiry), idempotencyKey: 'idem_9999999999999999' };
    assert.equal(chat(env, 'send_reply', different).retryAfterMs, 179999);
    assert.equal(env.linePosts('/v2/bot/message/push').length, 1);
    now += 179999;
    env.setFetch(() => ({ code: 200 }));
    assert.equal(chat(env, 'send_reply', args).result, 'sent');
    const sends = env.linePosts('/v2/bot/message/push');
    assert.equal(sends.length, 2);
    assert.equal(sends[0].params.headers['X-Line-Retry-Key'], sends[1].params.headers['X-Line-Retry-Key']);
  }
});

test('429 を台帳にもプロパティにも保存できなければ期限経過だけで再送しない', () => {
  const env = environment();
  let now = Date.now();
  env.ctx.Date = class extends Date {
    static now() { return now; }
  };
  const original = env.ctx.PropertiesService.getScriptProperties;
  env.ctx.PropertiesService.getScriptProperties = () => {
    const props = original();
    return { ...props, setProperty(key, value) {
      if (key.startsWith('STAFF_REPLY_OUTCOME:')) throw new Error('mock properties failure');
      return props.setProperty(key, value);
    } };
  };
  const write = env.ctx.writeStaffEvent_;
  env.ctx.writeStaffEvent_ = (event) => {
    if (event.status === 'failed') throw new Error('mock result write failure');
    return write(event);
  };

  env.setFetch(() => ({ code: 429, headers: { 'Retry-After': '600' } }));
  const args = replyArgs(inquiry(env).inquiry);
  assert.equal(chat(env, 'send_reply', args).result, 'unknown');
  now += 7 * 60000 + 1;
  const result = chat(env, 'send_reply', args);
  assert.equal(result.error, 'reconciliation_required');
  assert.equal(result.retryable, false);
  assert.equal(env.linePosts('/v2/bot/message/push').length, 1);
  const different = { ...replyArgs(inquiry(env).inquiry), idempotencyKey: 'idem_8888888888888888' };
  assert.equal(chat(env, 'send_reply', different).error, 'in_progress');
});

test('5xx の Retry-After とタイムアウト後の結果不明を保持し、同一キーでのみ復旧する', () => {
  const env = environment();
  let now = Date.now();
  env.ctx.Date = class extends Date {
    static now() { return now; }
  };
  const args = replyArgs(inquiry(env).inquiry);
  env.setFetch(() => ({ code: 503, headers: { 'Retry-After': '30' } }));
  assert.equal(chat(env, 'send_reply', args).retryAfterMs, 30000);
  env.cache.clear();
  now += 29999;
  assert.equal(chat(env, 'send_reply', args).retryAfterMs, 1);
  assert.equal(env.linePosts('/v2/bot/message/push').length, 1);
  now++;
  env.setFetch(() => { throw new Error('mock timeout'); });
  assert.equal(chat(env, 'send_reply', args).result, 'unknown');
  env.setFetch(() => ({ code: 409, headers: { 'X-Line-Accepted-Request-Id': 'mock-accepted' } }));
  assert.equal(chat(env, 'send_reply', args).result, 'sent');
  const sends = env.linePosts('/v2/bot/message/push');
  assert.equal(sends.length, 3);
  assert.equal(new Set(sends.map((call) => call.params.headers['X-Line-Retry-Key'])).size, 1);
});

test('Bot で処理済みの本文と停止中の操作はキャッシュ消失後に再振り分けしない', () => {
  const env = environment({ seed: false });
  const faq = webhook('message', { message: { type: 'text', id: '52345', text: 'FAQ' } });
  assert.equal(receive(env, [faq]).ok, true);
  env.ctx.appendRow_(sheet, {
    '受付ID': id, 'LINEユーザーID': user, '受付日時': '2026-01-01 00:00:00', '自動返信有効': false
  });
  const ignored = webhook('postback', { postback: { data: 'a=inq_cat&c=4' } });
  assert.equal(receive(env, [ignored]).ok, true);
  env.cache.clear();
  assert.equal(receive(env, [faq]).ok, true);
  assert.equal(inquiry(env).events.filter((event) => event.type === 'inbound').length, 0);
  const state = operator(env, 'get').state;
  assert.equal(operator(env, 'set', { actor: 'staff-a', mode: 'auto', ifStateToken: state.stateToken }).ok, true);
  env.cache.clear();
  assert.equal(receive(env, [ignored]).ok, true);
  assert.equal(env.ctx.getInquiryState_(user), null);
  assert.equal(env.linePosts('/v2/bot/message/reply').length, 1);
});

test('外部返信の記録失敗から復旧しても、同じ本文に重複記録しない', () => {
  const env = environment();
  const item = inquiry(env).inquiry;
  const args = { ...version(item), replyToMessageId: item.replyToMessageId, externalRoute: 'official_account_manager' };
  const write = env.ctx.writeStaffEvent_;
  env.ctx.writeStaffEvent_ = () => { throw new Error('mock external record failure'); };
  assert.equal(chat(env, 'record_external_reply', args).error, 'internal_error');
  assert.equal(inquiry(env).inquiry.unansweredCount, 1);
  env.ctx.writeStaffEvent_ = write;
  assert.equal(chat(env, 'record_external_reply', args).result, 'changed');
  assert.equal(chat(env, 'record_external_reply', { ...args, ...version(inquiry(env).inquiry) }).error, 'conflict');
  assert.equal(inquiry(env).events.filter((event) => event.type === 'external_reply').length, 1);
  assert.equal(env.linePosts('/v2/bot/message/push').length, 0);
});

test('返信結果のプロパティ保存だけが失敗した場合は確定した台帳から再試行を抑止する', () => {
  const env = environment();
  const getProps = env.ctx.PropertiesService.getScriptProperties;
  env.ctx.PropertiesService.getScriptProperties = () => {
    const props = getProps();
    return { ...props, setProperty(key, value) {
      if (key.startsWith('STAFF_REPLY_OUTCOME:')) throw new Error('mock properties failure');
      return props.setProperty(key, value);
    } };
  };
  const args = replyArgs(inquiry(env).inquiry);
  env.setFetch(() => ({ code: 429, headers: { 'Retry-After': '600' } }));
  assert.equal(chat(env, 'send_reply', args).error, 'line_rate_limited');
  env.cache.clear();
  const result = chat(env, 'send_reply', args);
  assert.equal(result.error, 'line_rate_limited');
  assert.ok(result.retryAfterMs > 599000 && result.retryAfterMs <= 600000);
  assert.equal(env.linePosts('/v2/bot/message/push').length, 1);
});
