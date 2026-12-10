/**
 * POST /api/auth/password-reset/request must not claim a code was sent when the server has no
 * email provider (Resend) configured. Postgres and Resend are replaced with in-memory fakes.
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const mocks = require('./helpers/mocks');

const repo = mocks.installFakeRepo();
mocks.installFakeAuth(1);
mocks.silenceConsole();

const users = [{ id: 1, username: 'katie', email: 'katie@example.com' }];
const insertedCodes = [];
repo.ensureAuthSchema = async () => {};
repo.getUserByUsernameOrEmail = async (identifier) =>
  users.find((u) => u.username === identifier || u.email === identifier) || null;
repo.pool = {
  async query(sql, params) {
    if (/INSERT INTO password_reset_codes/.test(sql)) insertedCodes.push(params);
    return { rows: [], rowCount: 1 };
  },
};

const authRouter = require('../routes/auth');

// Resend is reached with fetch; record those calls instead of sending email.
const realFetch = global.fetch;
const sentEmails = [];
global.fetch = async (url, options) => {
  if (String(url).startsWith('https://api.resend.com/')) {
    sentEmails.push(JSON.parse(options.body));
    return { ok: true, status: 200, text: async () => '' };
  }
  return realFetch(url, options);
};

let server;
let baseUrl;
const savedEnv = {};

before(async () => {
  for (const key of ['RESEND_API_KEY', 'RESEND_FROM_EMAIL']) savedEnv[key] = process.env[key];
  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRouter);
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}/api/auth`;
});

after(() => {
  global.fetch = realFetch;
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  return new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  sentEmails.length = 0;
  insertedCodes.length = 0;
  delete process.env.RESEND_API_KEY;
  delete process.env.RESEND_FROM_EMAIL;
});

async function requestReset(identifier) {
  const response = await realFetch(`${baseUrl}/password-reset/request`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ identifier }),
  });
  return { status: response.status, body: await response.json() };
}

test('with no email provider, the user is told reset is unavailable (not "code sent")', async () => {
  const res = await requestReset('katie');
  assert.equal(res.status, 503);
  assert.equal(res.body.code, 'email_unavailable');
  assert.match(res.body.error, /isn't set up yet/);
  assert.doesNotMatch(res.body.error, /has been sent/);
  assert.equal(insertedCodes.length, 0, 'no unusable code is stored');
  assert.equal(sentEmails.length, 0);
});

test('with only half the Resend settings, reset is still reported unavailable', async () => {
  process.env.RESEND_API_KEY = 're_test';
  const res = await requestReset('katie');
  assert.equal(res.status, 503);
});

test('with an email provider, the code is stored and emailed', async () => {
  process.env.RESEND_API_KEY = 're_test';
  process.env.RESEND_FROM_EMAIL = 'ToHim <no-reply@example.com>';
  const res = await requestReset('katie');
  assert.equal(res.status, 200);
  assert.match(res.body.message, /reset code has been sent/);
  assert.equal(insertedCodes.length, 1);
  assert.equal(sentEmails.length, 1);
  assert.deepEqual(sentEmails[0].to, ['katie@example.com']);
  assert.match(sentEmails[0].text, /password reset code is \d{6}/);
});

test('with an email provider, an unknown account gets the same reply and no email', async () => {
  process.env.RESEND_API_KEY = 're_test';
  process.env.RESEND_FROM_EMAIL = 'ToHim <no-reply@example.com>';
  const res = await requestReset('nobody');
  assert.equal(res.status, 200);
  assert.equal(sentEmails.length, 0);
});
