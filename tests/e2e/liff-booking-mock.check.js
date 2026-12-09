'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { after, test } = require('node:test');
const {
  createGasMockEnv, FIXED_TIME, ID_TOKEN, EMPTY_USER_TOKEN, EMPTY_USER_ID,
  CONTACT, RESERVATION, USER_ID, OTHER_RESERVATION_ID, UNLINKED_RESERVATION_ID
} = require('../helpers/gas-mock-env');
const { liffMockScript, LOGIN_URL } = require('../helpers/liff-mock');

const ROOT = path.join(__dirname, '..', '..', 'src', 'web', 'booking');
const ORIGIN = 'https://liff-booking.test';
const PAGE_URL = ORIGIN + '/index.html';
const API_URL = 'https://gas-booking.test/exec';
const SDK_URL = 'https://static.line-scdn.net/liff/edge/2/sdk.js';
const CONFIG = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
const BUILD = fs.readFileSync(path.join(ROOT, '../../gas/00_Config.gs'), 'utf8').match(/\bBUILD: '([^']+)'/)[1];
const ASSETS = new Map([
  [ORIGIN + '/style.css?v=' + BUILD, 'style.css'],
  [ORIGIN + '/app.js?v=' + BUILD, 'app.js']
]);
let browserPromise;

function legacyHtml() {
  // PR の変更前の参照とフォーム構造を再現し、JS は現行版を配信する。
  return fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8')
    .replaceAll('?v=' + BUILD, '')
    .replace(/ *<div class="actions">\s*<button id="btn-enter-number"[^\n]*\n\s*<\/div>/, '')
    .replace(/ *<button id="btn-number-back"[^\n]*\n/, '')
    .replace(/ id="(?:link-heading|link-submit)"/g, '')
    .replace(' id="link-contact-field" class="field" hidden', ' class="field"')
    .replace(' maxlength="254" disabled', ' maxlength="254" required')
    .replace(/ *<div id="v2-guidance" hidden>[\s\S]*?<\/div>/, '');
}

function launchBrowser() {
  let chromium;
  try {
    ({ chromium } = require('playwright'));
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    ({ chromium } = require('playwright-core'));
  }
  return chromium.launch({
    executablePath: process.env.LIFF_MOCK_CHROMIUM_PATH || chromium.executablePath(),
    proxy: { server: 'http://127.0.0.1:9', bypass: '<-loopback>' },
    args: ['--host-resolver-rules=MAP * ~NOTFOUND', '--disable-background-networking']
  });
}

after(async () => {
  const browser = await browserPromise?.catch(() => {});
  await browser?.close();
});

async function openScenario(context, scenario, gas, requests, blocked, routeErrors) {
  await context.routeWebSocket('**/*', (socket) => {
    blocked.push('WebSocket ' + new URL(socket.url()).origin);
    return socket.close();
  });
  await context.route('**/*', async (route) => {
    const request = route.request();
    const url = request.url();
    const method = request.method();

    if (method === 'GET' && url === PAGE_URL) {
      return scenario.legacyHtml
        ? route.fulfill({ contentType: 'text/html; charset=utf-8', body: legacyHtml() })
        : route.fulfill({ path: path.join(ROOT, 'index.html') });
    }
    if (method === 'GET') {
      const asset = ASSETS.get(scenario.legacyHtml ? url + '?v=' + BUILD : url);
      if (asset) return route.fulfill({ path: path.join(ROOT, asset) });
    }
    if (method === 'GET' && url === ORIGIN + '/config.json') {
      const config = scenario.config === undefined ? CONFIG : scenario.config;
      return config === null ? route.fulfill({ status: 404 }) : route.fulfill({ json: config });
    }
    if (method === 'GET' && url === SDK_URL) {
      return scenario.sdkMissing ? route.abort() : route.fulfill({
        contentType: 'application/javascript',
        body: liffMockScript({ liffId: CONFIG.liffId, ...scenario.liff })
      });
    }
    if (method === 'GET' && url === LOGIN_URL + '?redirectUri=' + encodeURIComponent(PAGE_URL)) {
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<h1>テスト用LINEログイン</h1>' });
    }
    if (method === 'POST' && url === API_URL) {
      requests.push(request);
      if (scenario.api === 'abort') return route.abort('failed');
      if (scenario.api === 'pending') return; // 接続が応答しない間の画面と期限を確認する。
      try {
        assert.match(request.headers()['content-type'], /^text\/plain\b/);
        const result = gas.doPost(request.postData());
        return route.fulfill({ headers: { 'access-control-allow-origin': ORIGIN }, json: result });
      } catch (error) {
        routeErrors.push(error);
        return route.abort('failed');
      }
    }
    blocked.push(method + ' ' + new URL(url).origin + new URL(url).pathname);
    return route.abort('blockedbyclient');
  });

  const page = await context.newPage();
  page.setDefaultTimeout(3000);
  const time = new Date(FIXED_TIME);
  await page.clock.install({ time: new Date(time.getTime() - 1000) });
  if (scenario.pauseClock) await page.clock.pauseAt(time);
  await page.goto(PAGE_URL + (scenario.fragment || ''), { timeout: 5000 });
  return page;
}

function browserCheck(name, scenario, check) {
  test('LIFF ' + name, { timeout: 20000 }, async () => {
    browserPromise ||= Promise.resolve().then(launchBrowser);
    const browser = await browserPromise;
    const context = await browser.newContext({
      viewport: { width: 375, height: 812 },
      serviceWorkers: 'block'
    });
    const gas = createGasMockEnv(scenario);
    const requests = [];
    const blocked = [];
    const routeErrors = [];
    try {
      const page = await openScenario(context, scenario, gas, requests, blocked, routeErrors);
      await check(page, gas, requests, blocked);
    } finally {
      await context.close();
      assert.deepEqual(blocked, scenario.expectedBlocked || [], 'Unexpected browser requests');
      if (routeErrors.length) throw routeErrors[0];
      gas.assertNoBlockedCalls();
      assert.equal(gas.notifications.length, 0, 'LIFF reservation flow attempted LINE reply/push');
      assert.equal(gas.mails.length, 0, 'LIFF reservation flow attempted email');
    }
  });
}

async function assertError(page, message, timeout) {
  await page.locator('#view-error').waitFor({ state: 'visible', timeout });
  assert.match(await page.locator('#error-text').textContent(), message);
  assert.equal(await page.locator('#view-loading').isHidden(), true);
}

browserCheck('本人の予約一覧と詳細を表示', { liff: { inClient: true } }, async (page, gas, requests) => {
  await page.locator('#view-list').waitFor({ state: 'visible' });
  const card = page.locator('.card');
  assert.equal(await card.count(), 1);
  assert.ok((await card.textContent()).includes(RESERVATION.reservationId));
  assert.deepEqual(await page.evaluate(() => window.__liffMock.init), [CONFIG.liffId]);
  assert.equal(requests.length, 1);
  assert.equal(requests[0].postDataJSON().action, 'list');
  assert.equal(gas.fetchCalls.length, 1);
  await card.click();
  await page.locator('#view-detail').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#d-plan').textContent(), RESERVATION.planName);
  assert.equal(await page.locator('#d-amount').textContent(), '¥98,000');
  assert.equal(await page.locator('#d-notes').textContent(), RESERVATION.notes);
  assert.equal(await page.locator('#d-notes b').count(), 0);
  await page.locator('#btn-inquiry').click();
  assert.deepEqual(await page.evaluate(() => window.__liffMock.messages), [{ type: 'text', text: 'お問い合わせ' }]);
  assert.equal(await page.evaluate(() => window.__liffMock.closed), true);
  await page.locator('#btn-back').click();
  assert.equal(await page.locator('#view-list').isVisible(), true);
});

browserCheck('予約APIで本人確認し、再取得とシート同期', {
  source: 'api', liff: { idToken: EMPTY_USER_TOKEN }
}, async (page, gas, requests) => {
  await page.locator('#view-empty').waitFor({ state: 'visible' });
  await page.locator('#link-id').fill(UNLINKED_RESERVATION_ID);
  await page.locator('#link-form button').click();
  await page.getByText(/予約番号と電話番号またはメールアドレスを入力してください/).waitFor();
  assert.equal(requests.length, 1);
  await page.locator('#link-contact').fill('wrong@example.test');
  await page.locator('#link-form button').click();
  await page.getByText(/一致するご予約が見つかりません/).waitFor();
  await page.locator('#link-contact').fill(CONTACT);
  await page.locator('#link-form button').click();
  await page.locator('#view-list').waitFor({ state: 'visible' });
  assert.equal(await page.locator('.card').count(), 1);
  const text = await page.locator('.card').textContent();
  assert.ok(text.includes(UNLINKED_RESERVATION_ID));
  assert.ok(!text.includes(OTHER_RESERVATION_ID));
  assert.deepEqual(requests.map((request) => request.postDataJSON().action), ['list', 'link', 'link', 'list']);
  assert.ok(gas.rows('予約管理').some((row) =>
    row['予約ID'] === UNLINKED_RESERVATION_ID && row['LINEユーザーID'] === EMPTY_USER_ID));
});

const v2ConfirmUrl = 'https://v2-booking.test/reservations/confirm';
const v2Config = { v2ConfirmUrl, v2AllowedHost: 'v2-booking.test' };
const v2Number = 'SS-20300101-AB2CD3';

browserCheck('既存の予約一覧から別の予約番号を入力し、SS- の案内へ進める', v2Config, async (page, gas, requests) => {
  await page.locator('#view-list').waitFor({ state: 'visible' });
  assert.match(await page.locator('.card').textContent(), /SKY-/);
  const rows = gas.rows('予約管理');
  const enter = page.getByRole('button', { name: '別の予約番号を入力する' });
  await enter.click();
  await page.getByRole('heading', { name: '予約番号で確認する' }).waitFor();
  await page.locator('#link-id').fill(v2Number);
  assert.equal(await page.locator('#link-contact').isHidden(), true);
  await page.locator('#link-form button').click();
  const link = page.getByRole('link', { name: 'V2 予約確認画面を開く' });
  await link.waitFor();
  assert.equal(await link.getAttribute('href'), v2ConfirmUrl);
  assert.deepEqual(requests.map((request) => request.postDataJSON().action), ['list', 'link']);
  assert.deepEqual(requests[1].postDataJSON(), {
    kind: 'liff_api', action: 'link', idToken: ID_TOKEN, reservationId: v2Number
  });
  assert.deepEqual(gas.rows('予約管理'), rows);
  await page.getByRole('button', { name: '‹ 一覧に戻る' }).click();
  assert.equal(await enter.isVisible(), true);
  assert.equal(await page.locator('.card').isVisible(), true);
});

browserCheck('旧 HTML と現行 JS の組み合わせでも起動し、SS- の案内を表示', {
  ...v2Config, legacyHtml: true, liff: { idToken: EMPTY_USER_TOKEN }
}, async (page, gas, requests) => {
  await page.locator('#view-empty').waitFor({ state: 'visible' });
  assert.equal(await page.locator('#link-contact-field, #link-submit, #v2-guidance').count(), 0);
  assert.equal(requests[0].postDataJSON().action, 'list');
  await page.locator('#link-id').fill(UNLINKED_RESERVATION_ID);
  assert.equal(await page.locator('#link-contact').isEnabled(), true);
  await page.locator('#link-id').fill(v2Number);
  assert.equal(await page.locator('#link-contact').isHidden(), true);
  await page.locator('#link-form button').click();
  const link = page.getByRole('link', { name: 'V2 予約確認画面を開く' });
  await link.waitFor();
  assert.equal(await link.getAttribute('href'), v2ConfirmUrl);
  assert.equal(requests.length, 2);
});

for (const [name, config, hasLink] of [
  ['SS- を承認済みの V2 画面へ案内', v2Config, true],
  ['SS- の V2 案内先が未設定なら問い合わせへ案内', {}, false],
  ['SS- の V2 案内先が許可ホストと異なる場合も問い合わせへ案内', { v2ConfirmUrl, v2AllowedHost: 'other.test' }, false]
]) {
  browserCheck(name, { ...config, source: 'api', liff: { idToken: EMPTY_USER_TOKEN, inClient: true } }, async (page, gas, requests) => {
    const number = 'ｓｓー２０３００１０１－ＡＢ２ＣＤ３';
    await page.locator('#view-empty').waitFor({ state: 'visible' });
    const existingRows = gas.rows('予約管理');
    const contact = page.locator('#link-contact');
    assert.equal(await contact.isHidden(), true);
    if (hasLink) {
      await page.locator('#link-id').fill(UNLINKED_RESERVATION_ID);
      await contact.fill(CONTACT);
    }
    await page.locator('#link-id').fill(number);
    assert.equal(await contact.isHidden(), true);
    await page.locator('#link-form button').click();
    await page.locator('#v2-guidance').waitFor({ state: 'visible' });
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1].postDataJSON(), {
      kind: 'liff_api', action: 'link', idToken: EMPTY_USER_TOKEN, reservationId: number
    });
    assert.equal(gas.fetchCalls.some((call) => call.url.endsWith('/line/link')), false);
    assert.deepEqual(gas.rows('予約管理'), existingRows);
    const link = page.getByRole('link', { name: 'V2 予約確認画面を開く' });
    if (hasLink) {
      assert.equal(await link.getAttribute('href'), v2ConfirmUrl);
      await page.locator('#link-id').fill(UNLINKED_RESERVATION_ID);
      assert.equal(await link.isHidden(), true);
      assert.equal(await contact.isVisible(), true);
    } else {
      assert.equal(await link.count(), 0);
      assert.match(await page.locator('#v2-guidance-text').textContent(), /オペレーターにご相談/);
      await page.getByRole('button', { name: 'LINEで問い合わせる' }).click();
      assert.deepEqual(await page.evaluate(() => window.__liffMock.messages), [{ type: 'text', text: 'お問い合わせ' }]);
    }
  });
}

browserCheck('未ログイン時にテスト用ログインへ遷移', {
  liff: { loggedIn: false }, fragment: '#fixture'
}, async (page, gas, requests) => {
  await page.waitForURL(LOGIN_URL + '?redirectUri=' + encodeURIComponent(PAGE_URL));
  await page.getByRole('heading', { name: 'テスト用LINEログイン' }).waitFor();
  assert.equal(requests.length, 0);
});

browserCheck('ログイン遷移の待機表示と失敗案内', {
  liff: { loggedIn: false, login: 'stay' }, pauseClock: true
}, async (page, gas, requests) => {
  await page.getByText('LINEログイン画面へ移動しています…').waitFor();
  assert.deepEqual(await page.evaluate(() => window.__liffMock.login), [PAGE_URL]);
  await page.clock.fastForward(8000);
  await assertError(page, /ログイン画面に移動できませんでした/);
  assert.equal(await page.locator('#btn-relogin').isVisible(), true);
  assert.equal(requests.length, 0);
});

for (const [name, scenario, message, wait] of [
  ['設定ファイルが見つからない', { config: null }, /設定未完了/],
  ['設定値が不足している', { config: { liffId: CONFIG.liffId } }, /設定未完了/],
  ['SDK読み込み失敗', { sdkMissing: true }, /LINEの読み込みに失敗/],
  ['初期化エラー', { liff: { init: 'reject' } }, /LINEの初期化に失敗/],
  ['初期化タイムアウト', { liff: { init: 'pending' }, pauseClock: true }, /LINEの起動に時間/, 10000],
  ['IDトークンが取得できない', { liff: { idToken: null } }, /本人確認情報を取得できません/],
  ['認証失敗', { liff: { idToken: 'mock-invalid-token' } }, /本人確認ができませんでした/],
  ['API通信失敗', { api: 'abort' }, /通信に失敗しました/]
]) {
  browserCheck(name, scenario, async (page) => {
    if (wait) {
      await page.locator('#view-loading').waitFor({ state: 'visible' });
      await page.locator('html[data-liff-mock-initialized]').waitFor({ state: 'attached' });
      await page.clock.fastForward(wait);
    }
    await assertError(page, message, scenario.sdkMissing ? 14000 : undefined);
    if (scenario.liff && 'idToken' in scenario.liff) {
      assert.equal(await page.locator('#btn-relogin').isVisible(), true);
    }
  });
}

browserCheck('API応答待ちのローディング表示とタイムアウト', { api: 'pending', pauseClock: true }, async (page) => {
  await page.getByText('ご予約を確認しています…').waitFor();
  await page.clock.fastForward(19999);
  assert.equal(await page.locator('#view-loading').isVisible(), true);
  await page.clock.fastForward(1);
  await assertError(page, /通信に失敗しました/);
});

browserCheck('許可リスト外の通信を遮断', {
  expectedBlocked: ['GET https://unlisted.test/probe']
}, async (page) => {
  await page.locator('#view-list').waitFor({ state: 'visible' });
  await assert.rejects(page.evaluate(() => fetch('https://unlisted.test/probe')), /Failed to fetch/);
});

test('GAS IDトークンを検証し、シートから本人の予約だけを返す', () => {
  const gas = createGasMockEnv();
  const list = (idToken) => gas.doPost({ kind: 'liff_api', action: 'list', idToken });
  const response = list(ID_TOKEN);
  assert.equal(response.source, 'sheet');
  assert.deepEqual(response.reservations.map((row) => row.reservationId), [RESERVATION.reservationId]);
  assert.deepEqual(list(EMPTY_USER_TOKEN).reservations, []);
  assert.deepEqual(list('mock-invalid-token'), { ok: false, error: 'auth_failed' });
});

test('GAS 予約APIで本人確認し、結果をメモリのシートへ同期', () => {
  const gas = createGasMockEnv({ source: 'api' });
  const call = (action, extra) => gas.doPost({ kind: 'liff_api', action, idToken: EMPTY_USER_TOKEN, ...extra });
  assert.deepEqual(call('list'), { ok: true, source: 'api', reservations: [] });
  const reservationId = UNLINKED_RESERVATION_ID;
  assert.deepEqual(call('link', { reservationId, contact: 'wrong@example.test' }), {
    ok: false, error: 'not_matched'
  });
  assert.equal(call('link', { reservationId, contact: CONTACT }).ok, true);
  assert.deepEqual(call('list').reservations.map((row) => row.reservationId), [reservationId]);
  assert.equal(gas.rows('予約管理').find((row) => row['予約ID'] === reservationId)['LINEユーザーID'], EMPTY_USER_ID);
});

test('GAS reply・push・メールをメモリに記録', () => {
  const gas = createGasMockEnv();
  gas.ctx.replyMessage_('mock-reply', '応答テスト');
  gas.ctx.pushMessage_(USER_ID, '通知テスト');
  gas.ctx.MailApp.sendEmail({ to: 'operator@example.test', subject: 'メールテスト' });
  assert.deepEqual(gas.notifications, [
    { type: 'reply', payload: { replyToken: 'mock-reply', messages: [{ type: 'text', text: '応答テスト' }] } },
    { type: 'push', payload: { to: USER_ID, messages: [{ type: 'text', text: '通知テスト' }] } }
  ]);
  assert.equal(gas.mails.length, 1);
  gas.assertNoBlockedCalls();
});

test('GAS 許可リスト外の通信を遮断し、後から失敗を検出', () => {
  const gas = createGasMockEnv();
  assert.throws(() => gas.ctx.UrlFetchApp.fetch('https://unlisted.test/probe'), /Unexpected UrlFetchApp/);
  assert.throws(gas.assertNoBlockedCalls, /Unexpected requests/);
});
