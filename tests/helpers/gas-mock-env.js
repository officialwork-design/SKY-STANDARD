'use strict';

const assert = require('node:assert/strict');
const { createGasEnv } = require('./gas-env');

const FIXED_TIME = '2026-12-04T00:00:00.000Z';
const CHANNEL_ID = '1000000000';
const SHEET_ID = 'mock-booking-spreadsheet';
const BOOKING_API = 'https://reservation-api.test';
const LINE_API = 'https://api.line.me';
const API_KEY = 'mock-booking-api-key';
const BOT_TOKEN = 'mock-bot-token';
const USER_ID = 'U' + '1'.repeat(32);
const OTHER_USER_ID = 'U' + '2'.repeat(32);
const EMPTY_USER_ID = 'U' + '3'.repeat(32);
const ID_TOKEN = 'mock-liff-token';
const EMPTY_USER_TOKEN = 'mock-empty-user-token';
const CONTACT = 'guest@example.test';

const RESERVATION = Object.freeze({
  reservationId: 'SKY-20261225-MOCK01',
  lineUserId: USER_ID,
  planId: 'mock-plan',
  planName: 'テスト遊覧フライト',
  flightDate: '2026-12-25',
  timeSlot: '14:00',
  passengers: 2,
  amount: 98000,
  status: 'confirmed',
  paymentStatus: 'paid',
  meetingPoint: 'テスト集合場所',
  notes: '<b>集合15分前</b>'
});
const OTHER_RESERVATION_ID = 'SKY-20261225-MOCK02';
const UNLINKED_RESERVATION_ID = 'SKY-20261225-MOCK03';
const RESERVATION_COLUMNS = {
  '予約ID': 'reservationId', 'LINEユーザーID': 'lineUserId', 'プランID': 'planId', 'プラン名': 'planName',
  '搭乗日': 'flightDate', '時間帯': 'timeSlot', '人数': 'passengers', '金額': 'amount',
  '予約状態': 'status', '決済状態': 'paymentStatus', '集合場所': 'meetingPoint', '注意事項': 'notes'
};

function createGasMockEnv({ source = 'sheet', v2ConfirmUrl = '', v2AllowedHost = '' } = {}) {
  assert.ok(['sheet', 'api'].includes(source), 'Unknown reservation source');
  const reservations = [
    { ...RESERVATION },
    { ...RESERVATION, reservationId: OTHER_RESERVATION_ID, lineUserId: OTHER_USER_ID },
    { ...RESERVATION, reservationId: UNLINKED_RESERVATION_ID, lineUserId: '' }
  ];
  const tokens = new Map([[ID_TOKEN, USER_ID], [EMPTY_USER_TOKEN, EMPTY_USER_ID]]);
  const recognizedUsers = new Set(tokens.values());
  const notifications = [];
  const blockedCalls = [];
  const response = (code, body = {}) => ({ code, body });

  function mockFetch(url, params) {
    const method = (params.method || 'get').toLowerCase();
    const authorization = params.headers?.Authorization;
    if (method === 'post' && url === LINE_API + '/oauth2/v2.1/verify') {
      const sub = tokens.get(params.payload?.id_token);
      if (!sub || params.payload.client_id !== CHANNEL_ID) return response(400);
      return response(200, {
        sub, aud: CHANNEL_ID, iss: 'https://access.line.me',
        exp: Date.parse(FIXED_TIME) / 1000 + 3600
      });
    }

    const type = ['reply', 'push'].find((name) => url === LINE_API + '/v2/bot/message/' + name);
    if (method === 'post' && type) {
      if (authorization !== 'Bearer ' + BOT_TOKEN) return response(401);
      notifications.push({ type, payload: JSON.parse(params.payload) });
      return response(200);
    }

    const listPath = BOOKING_API + '/line/reservations?lineUserId=';
    if (method === 'get' && url.startsWith(listPath) && recognizedUsers.has(url.slice(listPath.length))) {
      if (authorization !== 'Bearer ' + API_KEY) return response(401);
      const userId = url.slice(listPath.length);
      return response(200, {
        // 混入した別ユーザーの予約が GAS 側で除外されることも検証する。
        reservations: reservations.filter((row) => row.lineUserId === userId || row.lineUserId === OTHER_USER_ID)
      });
    }
    if (method === 'post' && url === BOOKING_API + '/line/link') {
      if (authorization !== 'Bearer ' + API_KEY) return response(401);
      const { reservationId, contact, lineUserId } = JSON.parse(params.payload);
      const reservation = reservations.find((row) => row.reservationId === reservationId && !row.lineUserId);
      if (!reservation || contact !== CONTACT || !recognizedUsers.has(lineUserId)) return response(404);
      reservation.lineUserId = lineUserId;
      return response(200, { linked: true, reservation });
    }

    // GAS が例外を処理した場合も、呼び出し元で失敗として検出する。
    blockedCalls.push(method.toUpperCase());
    throw new Error('Unexpected UrlFetchApp request');
  }

  const env = createGasEnv({
    scriptId: 'mock-booking-script',
    props: {
      SPREADSHEET_ID: SHEET_ID,
      LINE_CHANNEL_ACCESS_TOKEN: BOT_TOKEN,
      RESERVATION_API_ALLOWED_HOST: new URL(BOOKING_API).hostname,
      RESERVATION_API_KEY: API_KEY,
      V2_RESERVATION_CONFIRM_ALLOWED_HOST: v2AllowedHost
    },
    sheets: {
      'ID管理': [
        ['設定キー', '設定値'],
        ['LINE_LOGIN_CHANNEL_ID', CHANNEL_ID],
        ['RESERVATION_API_BASE_URL', source === 'api' ? BOOKING_API : ''],
        ['V2_RESERVATION_CONFIRM_URL', v2ConfirmUrl]
      ],
      '予約管理': [
        Object.keys(RESERVATION_COLUMNS),
        ...reservations.filter((row) => row.lineUserId)
          .map((row) => Object.values(RESERVATION_COLUMNS).map((key) => row[key]))
      ]
    },
    fetch: mockFetch
  });
  env.ctx.Date = class MockDate extends Date {
    constructor(...args) {
      super(...(args.length ? args : [FIXED_TIME]));
    }
    static now() { return Date.parse(FIXED_TIME); }
  };

  const spreadsheet = env.ctx.SpreadsheetApp.getActiveSpreadsheet();
  spreadsheet.getId = () => SHEET_ID;
  spreadsheet.getUrl = () => 'https://spreadsheet.test/' + SHEET_ID;
  env.ctx.SpreadsheetApp.openById = (id) => {
    if (id === SHEET_ID) return spreadsheet;
    blockedCalls.push('SpreadsheetApp.openById');
    throw new Error('Unexpected spreadsheet ID');
  };

  function assertNoBlockedCalls() {
    assert.deepEqual(blockedCalls, [], 'Unexpected requests in GAS mock');
  }

  return {
    ctx: env.ctx, rows: env.rows, fetchCalls: env.fetchCalls, mails: env.mails, notifications,
    assertNoBlockedCalls,
    doPost(body) {
      try {
        return env.doPost(body);
      } finally {
        assertNoBlockedCalls();
      }
    }
  };
}

module.exports = {
  createGasMockEnv, FIXED_TIME, ID_TOKEN, EMPTY_USER_TOKEN, USER_ID, EMPTY_USER_ID,
  CONTACT, RESERVATION, OTHER_RESERVATION_ID, UNLINKED_RESERVATION_ID
};
