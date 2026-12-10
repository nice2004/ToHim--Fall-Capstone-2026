/**
 * Auth rate limits are per user (per client IP), not shared by everyone behind Render's proxy,
 * and still stop one client that keeps trying. Requests reach the test server the way they reach
 * Render: from the proxy, with the user's address in X-Forwarded-For.
 */
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const mocks = require('./helpers/mocks');

const repo = mocks.installFakeRepo();
mocks.installFakeAuth(1);
mocks.silenceConsole();
repo.ensureAuthSchema = async () => {};
repo.getUserByUsernameOrEmail = async () => null;

delete process.env.RESEND_API_KEY; // reset requests answer 503 once past the rate limit
const authRouter = require('../routes/auth');
const { trustProxySetting, configureTrustProxy } = require('../utils/trustProxy');

const RESET_REQUEST_LIMIT = 8; // matches routes/auth.js

let server;
let baseUrl;

before(async () => {
  const app = express();
  configureTrustProxy(app, {}); // the production default
  app.use(express.json());
  app.use('/api/auth', authRouter);
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}/api/auth`;
});

after(() => new Promise((resolve) => server.close(resolve)));

/** A reset request as Render's proxy forwards it: client address appended to X-Forwarded-For. */
async function resetRequestFrom(forwardedFor) {
  const response = await fetch(`${baseUrl}/password-reset/request`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': forwardedFor },
    body: JSON.stringify({ identifier: 'someone' }),
  });
  return response.status;
}

test('one user hitting the limit does not lock out other users', async () => {
  for (let i = 0; i < RESET_REQUEST_LIMIT; i += 1) {
    assert.notEqual(await resetRequestFrom('203.0.113.10'), 429, `request ${i + 1} is allowed`);
  }
  assert.equal(await resetRequestFrom('203.0.113.10'), 429, 'the same user is now limited');
  assert.notEqual(await resetRequestFrom('203.0.113.11'), 429, 'a different user is not');
});

test('a client cannot dodge the limit by sending its own X-Forwarded-For', async () => {
  // The client fakes a new address each time; the proxy appends the real one (198.51.100.7).
  for (let i = 0; i < RESET_REQUEST_LIMIT; i += 1) {
    await resetRequestFrom(`10.0.0.${i}, 198.51.100.7`);
  }
  assert.equal(await resetRequestFrom('10.0.0.99, 198.51.100.7'), 429);
});

test('TRUST_PROXY defaults to one hop and can be changed', () => {
  assert.equal(trustProxySetting({}), 1);
  assert.equal(trustProxySetting({ TRUST_PROXY: '' }), 1);
  assert.equal(trustProxySetting({ TRUST_PROXY: '2' }), 2);
  assert.equal(trustProxySetting({ TRUST_PROXY: '0' }), false);
  assert.equal(trustProxySetting({ TRUST_PROXY: 'false' }), false);
  assert.equal(trustProxySetting({ TRUST_PROXY: 'true' }), true);
  assert.equal(trustProxySetting({ TRUST_PROXY: 'loopback' }), 'loopback');
});
