/**
 * 問い合わせ管理の受付行と WEB 案件履歴を受付IDで結合する。
 * 履歴1件を1セルに保存し、状態変更とその監査を同じ書き込みで確定する。
 */
var STAFF_EVENTS_SHEET = '問い合わせ対応履歴';
var STAFF_EVENT_COLUMN = 'イベントJSON';
var STAFF_SEND_LEASE_MS = 7 * 60 * 1000;
var STAFF_SEND_RETRY_MS = 23 * 60 * 60 * 1000;
var STAFF_RATE_LIMIT_DELAY_MS = 1000;

function readStaffEvents_() {
  if (!getSpreadsheet_().getSheetByName(STAFF_EVENTS_SHEET)) return [];
  return readRows_(STAFF_EVENTS_SHEET).map(function (row) {
    var event = JSON.parse(row[STAFF_EVENT_COLUMN]);
    if (!event.id || !event.inquiryId || !event.lineUserId || !event.type) throw new Error('Invalid staff event');
    event.__row = row.__row;
    return event;
  });
}

function writeStaffEvent_(event) {
  var row = event.__row;
  var payload = Object.assign({}, event);
  delete payload.__row;
  var values = {};
  values[STAFF_EVENT_COLUMN] = JSON.stringify(payload);
  if (row) {
    updateRow_(STAFF_EVENTS_SHEET, row, values);
    return;
  }
  var ss = getSpreadsheet_();
  if (!ss.getSheetByName(STAFF_EVENTS_SHEET)) ss.insertSheet(STAFF_EVENTS_SHEET);
  ensureColumns_(STAFF_EVENTS_SHEET, [STAFF_EVENT_COLUMN]);
  event.__row = appendRow_(STAFF_EVENTS_SHEET, values);
}

function newStaffEvent_(item, type, actor) {
  return {
    id: Utilities.getUuid(), inquiryId: item.inquiryId, lineUserId: item.lineUserId,
    type: type, actor: actor, at: new Date().toISOString()
  };
}

function staffInquiryStatus_(row) {
  var label = String(row['対応状況'] || '').trim();
  if (OPERATOR.DONE_VALUES.indexOf(label) >= 0) return 'RESOLVED';
  if (label === 'キャンセル・取下げ') return 'CANCELLED';
  return !label || label === '未対応' ? 'UNHANDLED' : 'IN_PROGRESS';
}

function staffInquiry_(row, events) {
  var item = {
    inquiryId: String(row['受付ID']), lineUserId: String(row['LINEユーザーID']).trim(),
    receivedAt: staffIso_(row['受付日時']), category: String(row['種別'] || ''),
    assigneeId: null, legacyAssignee: String(row['担当者'] || '') || null,
    status: staffInquiryStatus_(row), completedBy: null, completedAt: null,
    lastReplyBy: null, lastReplyAt: staffIso_(row['回答日時'])
  };
  var lastReplyOrderAt = item.lastReplyAt;
  events.forEach(function (event) {
    if (event.type === 'assignment' || event.type === 'reply') item.assigneeId = event.to;
    if (event.toStatus) item.status = event.toStatus;
    if (event.reopened) {
      item.completedBy = null;
      item.completedAt = null;
    }
    if (event.type === 'completion') {
      item.completedBy = event.actor;
      item.completedAt = event.at;
    }
    if ((event.type === 'reply' || event.type === 'external_reply') && event.status === 'sent') {
      var orderAt = event.sentAt || event.at;
      if (!lastReplyOrderAt || orderAt >= lastReplyOrderAt) {
        lastReplyOrderAt = orderAt;
        item.lastReplyAt = event.sentAt || null;
        item.lastReplyBy = event.actor;
      }
    }
  });
  var received = {
    id: 'receipt:' + item.inquiryId, type: 'intake', inquiryId: item.inquiryId, lineUserId: item.lineUserId,
    actor: null, at: item.receivedAt || '1970-01-01T00:00:00.000Z', text: String(row['内容'] || ''),
    receivedAt: staffIso_(row['本文LINE受信日時']),
    verified: row['本文署名検証済み'] === true ? true : row['本文署名検証済み'] === false ? false : null
  };
  Object.assign(received, staffIntakeIdentity_(row));
  var inbound = [received].concat(events.filter(function (event) { return event.type === 'inbound'; }));
  inbound.sort(function (a, b) { return (a.receivedAt || a.at).localeCompare(b.receivedAt || b.at); });
  item.replyToMessageId = inbound[inbound.length - 1].id;
  var lastAnswered = inbound.map(function (event) { return staffAnswered_(events, event.id); }).lastIndexOf(true);
  item.unansweredCount = inbound.length - lastAnswered - 1;
  item.expectedUpdatedAt = staffToken_([item, row[OPERATOR.COL], events.map(function (event) {
    return [event.id, event.status, event.updatedAt];
  })]);
  return { item: item, intake: received, inbound: inbound, events: events, row: row };
}

function staffAnswered_(events, inboundId) {
  return events.some(function (event) {
    return event.replyToMessageId === inboundId && event.status === 'sent';
  });
}

function staffIntakeIdentity_(row) {
  return {
    webhookEventId: String(row['LINEイベントID'] || '') || null,
    contentWebhookEventId: String(row['本文LINEイベントID'] || '') || null,
    lineMessageId: String(row['LINEメッセージID'] || '') || null
  };
}

function sameStaffInbound_(a, b) {
  if (a.lineMessageId && a.lineMessageId === b.lineMessageId) return true;
  var aIds = [a.webhookEventId, a.contentWebhookEventId];
  return [b.webhookEventId, b.contentWebhookEventId].some(function (id) {
    return id && aIds.indexOf(id) >= 0;
  });
}

function staffInboundAnswered_(entries, target) {
  return entries.some(function (entry) {
    return entry.inbound.some(function (message) {
      return (message.id === target.id || sameStaffInbound_(message, target)) &&
        staffAnswered_(entry.events, message.id);
    });
  });
}

function staffReplyCooldown_(events, userId) {
  var until = events.reduce(function (latest, event) {
    return event.type === 'reply' && event.lineUserId === userId ?
      Math.max(latest, Number(event.retryNotBefore) || 0) : latest;
  }, 0);
  var remaining = until - Date.now();
  return remaining > 0 ? Object.assign(staffError_('line_rate_limited', true), {
    result: 'failed', retryAfterMs: remaining
  }) : null;
}

function staffActiveSend_(events, userId) {
  return events.find(function (event) {
    return event.lineUserId === userId && (event.status === 'pending' || event.status === 'unknown');
  });
}

function staffCases_(rows, events) {
  var byId = Object.create(null);
  events.forEach(function (event) { (byId[event.inquiryId] || (byId[event.inquiryId] = [])).push(event); });
  return rows.filter(function (row) {
    return /^INQ-\d{8}-\d{4,}$/.test(String(row['受付ID'])) && staffUserId_(String(row['LINEユーザーID']).trim());
  }).map(function (row) {
    return staffInquiry_(row, (byId[row['受付ID']] || []).filter(function (event) {
      return event.lineUserId === String(row['LINEユーザーID']).trim();
    }));
  });
}

function recordStaffInboundLocked_(ev, userId, inquiryId, rows, events) {
  var lineMessageId = staffLineMessageId_(ev.message);
  if (!ev.webhookEventId || !/^[0-9A-Z]{26}$/.test(ev.webhookEventId) || !lineMessageId) return;
  var identity = { webhookEventId: ev.webhookEventId, lineMessageId: lineMessageId };
  if (events.some(function (event) {
    return event.type === 'inbound' && event.lineUserId === userId && sameStaffInbound_(event, identity);
  }) || rows.some(function (row) {
    return sameStaffInbound_(staffIntakeIdentity_(row), identity);
  })) return;
  var entry = staffCases_(rows, events).find(function (value) { return value.item.inquiryId === inquiryId; });
  if (!entry) throw new Error('Inbound inquiry unavailable');
  var event = newStaffEvent_(entry.item, 'inbound', null);
  Object.assign(event, identity, {
    receivedAt: staffIso_(Number(ev.timestamp)) || event.at,
    verified: true, messageType: String(ev.message.type || 'message').slice(0, 30),
    text: ev.message.type === 'text' ? String(ev.message.text || '').slice(0, 5000) : ''
  });
  if (entry.item.status === 'RESOLVED' && (!entry.item.completedAt || event.receivedAt > entry.item.completedAt)) {
    event.fromStatus = 'RESOLVED';
    event.toStatus = entry.item.assigneeId ? 'IN_PROGRESS' : 'UNHANDLED';
    event.reopened = true;
  }
  writeStaffEvent_(event);
}

function staffMessage_(event) {
  var inbound = event.type === 'intake' || event.type === 'inbound';
  return {
    messageId: event.id, direction: inbound ? 'in' : 'out', type: event.messageType || 'text',
    text: event.text || '', at: event.sentAt || event.receivedAt || event.at,
    status: inbound ? (event.verified === true ? 'received' : 'received_unverified') : event.status,
    verified: event.verified === undefined ? null : event.verified,
    actor: event.actor, inquiryId: event.inquiryId, errorCode: event.errorCode || null,
    updatedAt: event.updatedAt || event.at, lineMessageId: event.lineMessageId || null,
    lineMessageIds: event.lineMessageIds || [], webhookEventId: event.webhookEventId || null,
    contentWebhookEventId: event.contentWebhookEventId || null, replyToMessageId: event.replyToMessageId || null,
    channel: inbound ? 'line' : event.type === 'external_reply' ? 'external' : 'web',
    externalRoute: event.externalRoute || null, senderIdentification: event.senderIdentification || null,
    recordedBy: event.recordedBy || null, recordedAt: event.type === 'external_reply' ? event.at : null,
    sentAt: event.sentAt || null
  };
}

function staffMessages_(entry) {
  return [entry.intake].concat(entry.events.filter(function (event) {
    return ['inbound', 'reply', 'external_reply'].indexOf(event.type) >= 0;
  })).map(staffMessage_);
}

function staffPage_(items, args, cursor, at, id) {
  var limit = args.limit === undefined ? 50 : args.limit;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) return null;
  if (cursor != null && (typeof cursor !== 'string' || cursor.length > 170)) return null;
  var key = function (item) { return at(item) + '|' + id(item); };
  var filtered = items.filter(function (item) { return !cursor || key(item) < cursor; });
  filtered.sort(function (a, b) { return key(a) < key(b) ? 1 : key(a) > key(b) ? -1 : 0; });
  var page = filtered.slice(0, limit);
  return { items: page, nextCursor: filtered.length > limit ? key(page[page.length - 1]) : null };
}

function staffConversations_(rowsByUser, entries, customers) {
  var byUser = Object.create(null);
  entries.forEach(function (entry) {
    var userId = entry.item.lineUserId;
    (byUser[userId] || (byUser[userId] = [])).push(entry);
  });
  return Object.keys(byUser).map(function (userId) {
    var cases = byUser[userId].sort(function (a, b) { return inquiryRowOrder_(a.row, b.row); });
    var mode = staffOperatorSnapshot_(userId, rowsByUser[userId]);
    var active = cases.find(function (entry) { return entry.item.inquiryId === mode.inquiryId; }) || cases[0];
    var messages = [].concat.apply([], cases.map(staffMessages_));
    var latest = staffPage_(messages, { limit: 1 }, null, function (m) { return m.at; }, function (m) { return m.messageId; }).items[0];
    var customer = customers[userId] || {};
    var statusLabels = { UNHANDLED: '未対応', IN_PROGRESS: '対応中', RESOLVED: '完了', CANCELLED: 'キャンセル・取下げ' };
    return {
      lineUserId: userId, displayName: String(customer['表示名'] || '') || null, blocked: customer['友だち状態'] === 'ブロック',
      lastMessageAt: latest.at, lastDirection: latest.direction, lastSummary: latest.text.slice(0, 120),
      lastStatus: latest.status, unansweredCount: active.item.unansweredCount, messageCount: messages.length,
      mode: mode.mode, inquiryId: active.item.inquiryId, inquiryStatus: statusLabels[active.item.status]
    };
  });
}

function staffConversationReplyVersion_(item, state) {
  return staffToken_(['conversation_reply', item.expectedUpdatedAt, state.stateToken]);
}

function staffChatRead_(args, rowsByUser, entries) {
  var page;
  if (args.op === 'list_conversations') {
    var customers = Object.create(null);
    readRows_(SHEETS.CUSTOMERS).forEach(function (row) { customers[row['LINEユーザーID']] = row; });
    page = staffPage_(staffConversations_(rowsByUser, entries, customers), args, args.cursor,
      function (item) { return item.lastMessageAt; }, function (item) { return item.lineUserId; });
    return page ? { ok: true, result: 'ok', degraded: false, conversations: page.items, nextCursor: page.nextCursor } : staffError_('bad_request');
  }
  if (args.op === 'list_inquiries') {
    page = staffPage_(entries.map(function (entry) { return entry.item; }), args, args.cursor,
      function (item) { return item.receivedAt || ''; }, function (item) { return item.inquiryId; });
    return page ? { ok: true, result: 'ok', inquiries: page.items, nextCursor: page.nextCursor } : staffError_('bad_request');
  }
  if (args.op === 'get_messages') {
    var matching = args.inquiryId ? entries.filter(function (entry) { return entry.item.inquiryId === args.inquiryId; }) : entries;
    if (args.inquiryId && !matching.length) return staffError_('conversation_not_found');
    var state = args.inquiryId ? null : staffOperatorSnapshot_(args.lineUserId, rowsByUser[args.lineUserId]);
    var activeId = args.inquiryId || state.inquiryId;
    var active = matching.find(function (entry) { return entry.item.inquiryId === activeId; });
    var messages = [].concat.apply([], matching.map(staffMessages_));
    page = staffPage_(messages, args, args.before, function (m) { return m.at; }, function (m) { return m.messageId; });
    var replyContext = active ? {
      inquiryId: active.item.inquiryId, replyToMessageId: active.item.replyToMessageId,
      expectedUpdatedAt: state ? staffConversationReplyVersion_(active.item, state) : active.item.expectedUpdatedAt
    } : null;
    return page ? { ok: true, result: 'ok', lineUserId: args.lineUserId, messages: page.items.reverse(),
      hasMore: page.nextCursor !== null, nextCursor: page.nextCursor, replyContext: replyContext } : staffError_('bad_request');
  }
  var entry = entries.find(function (candidate) { return candidate.item.inquiryId === args.inquiryId; });
  if (!entry) return staffError_('conversation_not_found');
  var events = [entry.intake].concat(entry.events).map(function (event) {
    var copy = Object.assign({}, event);
    delete copy.__row;
    delete copy.idempotencyKey;
    delete copy.leaseUntil;
    delete copy.attemptId;
    delete copy.expectedUpdatedAt;
    delete copy.retryNotBefore;
    return copy;
  });
  page = staffPage_(events, args, args.before, function (event) { return event.at; }, function (event) { return event.id; });
  return page ? { ok: true, result: 'ok', inquiry: entry.item, events: page.items.reverse(), nextCursor: page.nextCursor } : staffError_('bad_request');
}

function staffText_(text) {
  return typeof text === 'string' && text.trim().length > 0 && text.length <= 5000 &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text);
}

function staffValidSentAt_(value) {
  return value == null || (typeof value === 'string' && Date.parse(staffIso_(value)) <= Date.now());
}

function staffClosed_(item) {
  return item.status === 'RESOLVED' || item.status === 'CANCELLED';
}

function staffConflict_(item) {
  return Object.assign(staffError_('conflict'), { inquiry: item });
}

function staffReplyVersionMatches_(version, item, state) {
  return version === item.expectedUpdatedAt ||
    (state.inquiryId === item.inquiryId && version === staffConversationReplyVersion_(item, state));
}

function staffChatApi_(args) {
  var reads = ['list_conversations', 'get_messages', 'list_inquiries', 'get_inquiry'];
  var writes = ['assign_inquiry', 'complete_inquiry', 'record_external_reply', 'send_reply', 'reconcile_reply'];
  if (reads.indexOf(args.op) < 0 && writes.indexOf(args.op) < 0) return staffError_('bad_request');
  var send = args.op === 'send_reply';
  if ((args.inquiryId !== undefined && (typeof args.inquiryId !== 'string' || !/^INQ-\d{8}-\d{4,}$/.test(args.inquiryId))) ||
      (args.op === 'get_inquiry' && !args.inquiryId) ||
      (writes.indexOf(args.op) >= 0 &&
        (!args.inquiryId || typeof args.expectedUpdatedAt !== 'string' || !/^st_[0-9a-f]{18}$/.test(args.expectedUpdatedAt))) ||
      (send && (typeof args.replyToMessageId !== 'string' || !args.replyToMessageId ||
        !staffText_(args.text) || typeof args.idempotencyKey !== 'string' || !/^[A-Za-z0-9_-]{16,64}$/.test(args.idempotencyKey))) ||
      (args.op === 'assign_inquiry' && args.assigneeId !== null && !staffActorId_(args.assigneeId)) ||
      (args.op === 'record_external_reply' && ((args.text !== undefined && !staffText_(args.text)) ||
        (args.externalRoute !== undefined && ['official_account_manager', 'other'].indexOf(args.externalRoute) < 0) ||
        !staffValidSentAt_(args.sentAt)))) {
    return staffError_('bad_request');
  }
  var result = withStaffLock_(function () {
    var events = readStaffEvents_();
    var rowsByUser = args.lineUserId ? Object.create(null) : inquiryRowsByUser_();
    if (args.lineUserId) rowsByUser[args.lineUserId] = inquiryRowsOfUser_(args.lineUserId);
    var rows = [].concat.apply([], Object.keys(rowsByUser).map(function (id) { return rowsByUser[id]; }));
    var entries = staffCases_(rows, events);
    if (reads.indexOf(args.op) >= 0) return staffChatRead_(args, rowsByUser, entries);
    var previous = send && events.find(function (event) { return event.idempotencyKey === args.idempotencyKey; });
    if (previous) return staffResumeReply_(args, previous, rows, entries, events);
    var state = staffOperatorSnapshot_(args.lineUserId, rows);
    var entry = entries.find(function (candidate) {
      return candidate.item.inquiryId === args.inquiryId;
    });
    if (!entry) return staffError_('conversation_not_found');
    var item = entry.item;
    if (send ? !staffReplyVersionMatches_(args.expectedUpdatedAt, item, state) :
        args.expectedUpdatedAt !== item.expectedUpdatedAt) return staffConflict_(item);
    var active = staffActiveSend_(events, args.lineUserId);
    if (args.op === 'reconcile_reply') return staffReconcileReply_(args, entry, active);
    if (active) return staffError_('in_progress', true);
    if (args.op === 'record_external_reply') return staffRecordExternal_(args, entry);
    if (staffClosed_(item)) return staffError_('in_progress');
    if (args.op === 'assign_inquiry') return staffAssign_(args, entry);
    if (item.assigneeId && item.assigneeId !== args.actor) return staffError_('in_progress');
    if (args.op === 'complete_inquiry') return staffComplete_(args, entry);
    var target = entry.inbound[entry.inbound.length - 1];
    if (args.replyToMessageId !== target.id || staffInboundAnswered_(entries, target)) return staffConflict_(item);
    if (state.degraded) return staffError_('state_unavailable', true);
    if (state.mode !== 'operator') return staffError_('not_operator_mode');
    if (!isPushAllowed_(args.lineUserId)) return staffError_('user_blocked');
    if (!getProp_(PROP_KEYS.CHANNEL_ACCESS_TOKEN)) return staffError_('not_configured');
    return staffReplyCooldown_(events, args.lineUserId) || staffReserveReply_(args, entry, target.id);
  });
  if (!result.delivery) return result;
  try {
    return staffDeliverReply_(result.delivery, result.resent, result.previousOutcomeUnknown);
  } catch (e) {
    logWarn_('staff_api.reply_result_not_saved', {});
    return Object.assign(staffReplyResult_(result.delivery, false, result.resent), staffError_('state_unavailable', true));
  }
}

function staffMutationResult_(entry, event) {
  writeStaffEvent_(event);
  return { ok: true, result: 'changed', inquiry: staffInquiry_(entry.row, entry.events.concat(event)).item };
}

function staffAssign_(args, entry) {
  var item = entry.item;
  if (item.assigneeId === args.assigneeId) return { ok: true, result: 'unchanged', inquiry: item };
  var event = newStaffEvent_(item, 'assignment', args.actor);
  Object.assign(event, {
    from: item.assigneeId, to: args.assigneeId, fromLegacyAssignee: item.assigneeId ? null : item.legacyAssignee,
    fromStatus: item.status, toStatus: args.assigneeId ? 'IN_PROGRESS' : 'UNHANDLED'
  });
  return staffMutationResult_(entry, event);
}

function staffComplete_(args, entry) {
  var event = newStaffEvent_(entry.item, 'completion', args.actor);
  Object.assign(event, { fromStatus: entry.item.status, toStatus: 'RESOLVED' });
  return staffMutationResult_(entry, event);
}

function staffRecordExternal_(args, entry) {
  if (!entry.inbound.some(function (message) { return message.id === args.replyToMessageId; })) {
    return staffConflict_(entry.item);
  }
  var route = args.externalRoute || 'other';
  var sentAt = args.sentAt == null ? null : staffIso_(args.sentAt);
  var text = args.text || '';
  var duplicate = entry.events.some(function (record) {
    return record.type === 'external_reply' && record.replyToMessageId === args.replyToMessageId &&
      record.externalRoute === route && record.recordedBy === args.actor && record.sentAt === sentAt && record.text === text;
  });
  if (duplicate) return staffConflict_(entry.item);
  var event = newStaffEvent_(entry.item, 'external_reply', null);
  Object.assign(event, {
    channel: 'external', externalRoute: route,
    senderIdentification: 'unavailable', recordedBy: args.actor,
    sentAt: sentAt, status: 'sent', text: text,
    replyToMessageId: args.replyToMessageId
  });
  return staffMutationResult_(entry, event);
}

function staffReserveReply_(args, entry, target) {
  var item = entry.item;
  var event = newStaffEvent_(item, 'reply', args.actor);
  Object.assign(event, {
    channel: 'web', text: args.text, idempotencyKey: args.idempotencyKey,
    expectedUpdatedAt: args.expectedUpdatedAt,
    replyToMessageId: target, status: 'pending', updatedAt: event.at,
    leaseUntil: Date.now() + STAFF_SEND_LEASE_MS, attemptId: Utilities.getUuid(),
    from: item.assigneeId, to: item.assigneeId || args.actor,
    fromStatus: item.status, toStatus: 'IN_PROGRESS'
  });
  writeStaffEvent_(event);
  return { delivery: event, resent: false };
}

function staffReplyResult_(event, replayed, resent) {
  var result = {
    ok: event.status === 'sent', result: event.status === 'pending' ? 'unknown' : event.status,
    replayed: replayed, resent: resent, message: staffMessage_(event), lineMessageIds: event.lineMessageIds || []
  };
  if (!result.ok) {
    var withinRetryWindow = Date.now() - Date.parse(event.at) < STAFF_SEND_RETRY_MS;
    Object.assign(result, staffError_(event.errorCode || 'in_progress',
      event.status === 'pending' || (withinRetryWindow && (event.status === 'unknown' || event.errorCode === 'line_rate_limited'))));
    if (result.retryable && event.retryNotBefore > Date.now()) result.retryAfterMs = event.retryNotBefore - Date.now();
  }
  return result;
}

function staffResumeReply_(args, event, rows, entries, events) {
  if (event.lineUserId !== args.lineUserId || event.actor !== args.actor || event.text !== args.text ||
      event.inquiryId !== args.inquiryId || event.replyToMessageId !== args.replyToMessageId ||
      (event.expectedUpdatedAt && event.expectedUpdatedAt !== args.expectedUpdatedAt)) {
    return staffError_('idempotency_key_reused');
  }
  if (event.status === 'pending') {
    try {
      if (recoverStaffReplyOutcome_(event)) return staffReplyResult_(event, true, false);
    } catch (e) {
      return Object.assign(staffReplyResult_(event, true, false), staffError_('state_unavailable', true));
    }
    if (event.leaseUntil <= Date.now()) {
      return Object.assign(staffReplyResult_(event, true, false), staffError_('reconciliation_required'));
    }
  }
  var rateLimited = event.status === 'failed' && event.errorCode === 'line_rate_limited';
  if (event.status === 'sent' || (event.status === 'failed' && !rateLimited)) return staffReplyResult_(event, true, false);
  if (event.leaseUntil > Date.now()) return staffReplyResult_(event, true, false);
  if (Date.now() - Date.parse(event.at) >= STAFF_SEND_RETRY_MS) {
    if (rateLimited) return staffReplyResult_(event, true, false);
    return Object.assign(staffReplyResult_(event, true, false), staffError_('reconciliation_required'));
  }
  var state = staffOperatorSnapshot_(args.lineUserId, rows);
  var entry = entries.find(function (candidate) { return candidate.item.inquiryId === event.inquiryId; });
  if (rateLimited) {
    if (!entry) return staffError_('conversation_not_found');
    // LINE rejected the previous attempt. Check the original snapshot before making a new delivery attempt.
    var beforeSend = staffInquiry_(entry.row, entry.events.filter(function (candidate) { return candidate.id !== event.id; }));
    var target = entry.inbound.find(function (message) { return message.id === event.replyToMessageId; });
    if (!target || staffInboundAnswered_(entries, target) ||
        !staffReplyVersionMatches_(args.expectedUpdatedAt, beforeSend.item, state)) return staffConflict_(entry.item);
    if (staffActiveSend_(events, args.lineUserId)) return staffError_('in_progress', true);
    if (state.degraded) return staffError_('state_unavailable', true);
    if (state.mode !== 'operator') return staffError_('not_operator_mode');
    if (!isPushAllowed_(args.lineUserId)) return staffError_('user_blocked');
    if (!getProp_(PROP_KEYS.CHANNEL_ACCESS_TOKEN)) return staffError_('not_configured');
  } else if (state.degraded || state.mode !== 'operator' || !isPushAllowed_(args.lineUserId) ||
      !entry) {
    return Object.assign(staffReplyResult_(event, true, false), staffError_('reconciliation_required'));
  }
  var cooldown = staffReplyCooldown_(events, args.lineUserId);
  if (cooldown) {
    var waiting = staffReplyResult_(event, true, false);
    waiting.retryAfterMs = cooldown.retryAfterMs;
    return waiting;
  }
  event.status = 'pending';
  event.errorCode = null;
  event.retryNotBefore = 0;
  event.leaseUntil = Date.now() + STAFF_SEND_LEASE_MS;
  event.attemptId = Utilities.getUuid();
  event.updatedAt = new Date().toISOString();
  writeStaffEvent_(event);
  return { delivery: event, resent: true, previousOutcomeUnknown: !rateLimited };
}

function staffDeliverReply_(event, resent, previousOutcomeUnknown) {
  var outcome;
  try {
    var retryKey = deterministicUuid_('staff-reply:' + event.id);
    var sent = pushMessage_(event.lineUserId, event.text, retryKey, true);
    var messages = Array.isArray(sent.body.sentMessages) ? sent.body.sentMessages : [];
    outcome = {
      status: 'sent', sentAt: sent.duplicated ? null : new Date().toISOString(),
      lineRequestId: sent.acceptedId || sent.requestId || null,
      lineMessageIds: messages.map(staffLineMessageId_).filter(Boolean), errorCode: null
    };
  } catch (e) {
    var lineError = e instanceof LineApiError;
    var rateLimited = lineError && e.status === 429;
    var wait = lineError && e.retryAfterMs != null ? e.retryAfterMs : rateLimited ? STAFF_RATE_LIMIT_DELAY_MS : 0;
    var rejected = !previousOutcomeUnknown && e instanceof LineApiError && e.status >= 400 && e.status < 500 && e.status !== 409;
    outcome = {
      status: rejected ? 'failed' : 'unknown',
      errorCode: rejected ? (rateLimited ? 'line_rate_limited' : 'line_rejected') : 'line_result_unknown',
      retryNotBefore: wait > 0 ? Date.now() + wait : 0
    };
  }
  var props = PropertiesService.getScriptProperties();
  var key = 'STAFF_REPLY_OUTCOME:' + event.attemptId;
  // 結果の記録用ロックやシートが使えなくても LINE の応答を保持する。
  try { props.setProperty(key, JSON.stringify(outcome)); }
  catch (e) { logWarn_('staff_api.reply_checkpoint_failed', {}); }
  return withStaffLock_(function () {
    var recorded = readStaffEvents_().find(function (candidate) { return candidate.id === event.id; });
    if (!recorded || recorded.status !== 'pending' || recorded.attemptId !== event.attemptId) {
      return Object.assign(staffError_('state_unavailable', true), { result: 'unknown' });
    }
    commitStaffReplyOutcome_(recorded, outcome, props, key);
    return staffReplyResult_(recorded, false, resent);
  });
}

function commitStaffReplyOutcome_(event, outcome, props, key) {
  var saved = Object.assign({}, event, outcome, { updatedAt: new Date().toISOString(), leaseUntil: 0 });
  writeStaffEvent_(saved);
  SpreadsheetApp.flush();
  Object.assign(event, saved);
  try { props.deleteProperty(key); }
  catch (e) { logWarn_('staff_api.reply_checkpoint_cleanup_failed', {}); }
}

function recoverStaffReplyOutcome_(event) {
  if (!event.attemptId) return false;
  var props = PropertiesService.getScriptProperties();
  var key = 'STAFF_REPLY_OUTCOME:' + event.attemptId;
  var saved = props.getProperty(key);
  if (!saved) return false;
  commitStaffReplyOutcome_(event, JSON.parse(saved), props, key);
  return true;
}

function staffReconcileReply_(args, entry, active) {
  if (typeof args.replyMessageId !== 'string' || ['sent', 'failed'].indexOf(args.outcome) < 0 ||
      !staffValidSentAt_(args.sentAt) || (args.sentAt != null && args.outcome !== 'sent')) return staffError_('bad_request');
  if (!active || active.inquiryId !== entry.item.inquiryId || active.id !== args.replyMessageId ||
      active.leaseUntil > Date.now()) return staffConflict_(entry.item);
  if (active.status === 'pending' && recoverStaffReplyOutcome_(active)) {
    return staffConflict_(staffInquiry_(entry.row, entry.events).item);
  }
  Object.assign(active, {
    status: args.outcome, updatedAt: new Date().toISOString(), leaseUntil: 0,
    sentAt: args.sentAt == null ? null : staffIso_(args.sentAt), errorCode: args.outcome === 'failed' ? 'confirmed_not_sent' : null,
    reconciledBy: args.actor
  });
  writeStaffEvent_(active);
  return { ok: true, result: 'changed', inquiry: staffInquiry_(entry.row, entry.events).item, message: staffMessage_(active) };
}
