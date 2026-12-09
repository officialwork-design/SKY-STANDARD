'use strict';

const { ID_TOKEN } = require('./gas-mock-env');
const LOGIN_URL = 'https://liff-login.test/login';

function liffMockScript({
  liffId, idToken = ID_TOKEN, init = 'ok', loggedIn = true, login = 'redirect', inClient = false
}) {
  const options = { liffId, idToken, init, loggedIn, login, inClient, loginUrl: LOGIN_URL };
  return '(' + installLiffMock.toString() + ')(' + JSON.stringify(options) + ');';
}

// Playwright の SDK レスポンスとして配信するため、ブラウザ内で完結させる。
function installLiffMock(options) {
  let loggedIn = options.loggedIn;
  const calls = window.__liffMock = { init: [], login: [], messages: [], closed: false };
  window.liff = {
    init({ liffId }) {
      calls.init.push(liffId);
      document.documentElement.dataset.liffMockInitialized = 'true';
      if (liffId !== options.liffId || options.init === 'reject') {
        return Promise.reject(new Error('Mock LIFF initialization failed'));
      }
      if (options.init === 'pending') return new Promise(() => {});
      return Promise.resolve();
    },
    isLoggedIn: () => loggedIn,
    login({ redirectUri }) {
      calls.login.push(redirectUri);
      if (options.login === 'redirect') {
        const url = new URL(options.loginUrl);
        url.searchParams.set('redirectUri', redirectUri);
        location.assign(url.href);
      }
    },
    logout() { loggedIn = false; },
    getIDToken: () => loggedIn ? options.idToken : null,
    isInClient: () => options.inClient,
    isApiAvailable: (name) => name === 'sendMessages' && options.inClient,
    sendMessages(messages) {
      calls.messages.push(...messages);
      return Promise.resolve();
    },
    closeWindow() { calls.closed = true; }
  };
}

module.exports = { liffMockScript, LOGIN_URL };
