/**
 * Sign-up and "add an email" never tell users a code was sent when the server can't send email
 * (no Resend configured). With Resend configured, sign-up asks for the emailed code as designed.
 * Postgres and Resend are in-memory fakes.
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const mocks = require('./helpers/mocks');

const repo = mocks.installFakeRepo();
mocks.installFakeAuth(1);
mocks.silenceConsole();
require('../middleware/auth').JWT_SECRET = 'test-secret'; // the fake auth module has no secret

let users = [];
let codes = [];
repo.ensureAuthSchema = async () => {};
repo.getUserByUsername = async (username) => users.find((u) => u.username === username) || null;
repo.getUserByEmail = async (email) => users.find((u) => u.email === email) || null;
repo.getUserById = async (id) => users.find((u) => u.id === id) || null;
repo.createUser = async (username, passwordHash, email) => {
  const user = { id: users.length + 1, username, password_hash: passwordHash, email, email_verified: false, name: null };
  users.push(user);
  return user;
};
repo.markUserEmailVerified = async (id) => {
  users.find((u) => u.id === id).email_verified = true;
};
repo.updateUserEmail = async (id, email) => {
  const user = users.find((u) => u.id === id);
  user.email = email;
  return user;
};
repo.pool = {
  async query(sql, params) {
    if (/INSERT INTO email_verification_codes/.test(sql)) codes.push(params);
    return { rows: [], rowCount: 1 };
  },
};

const authRouter = require('../routes/auth');

const realFetch = global.fetch;
const sentEmails = [];
global.fetch = async (url, options) => {
  if (String(url).startsWith('https://api.resend.com/')) {
    sentEmails.push(JSON.parse(options.body));
    return { ok: true, status: 200, text: async () => '' };
  }
  return realFetch(url, options);
};

const ENV_KEYS = ['RESEND_API_KEY', 'RESEND_FROM_EMAIL', 'SKIP_EMAIL_VERIFICATION'];
const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
let server;
let baseUrl;

before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/auth', authRouter);
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}/api/auth`;
});

after(() => {
  global.fetch = realFetch;
  for (const key of ENV_KEYS) {
    if (savedEnv[key] === undefined) delete process.env[key];
    else process.env[key] = savedEnv[key];
  }
  return new Promise((resolve) => server.close(resolve));
});

beforeEach(() => {
  users = [];
  codes = [];
  sentEmails.length = 0;
  for (const key of ENV_KEYS) delete process.env[key];
});

function configureResend() {
  process.env.RESEND_API_KEY = 're_test';
  process.env.RESEND_FROM_EMAIL = 'ToHim <no-reply@example.com>';
}

async function post(path, body) {
  const response = await realFetch(baseUrl + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

const signUp = (username) =>
  post('/register', { username, email: `${username}@example.com`, password: 'password123', privacyConsentAccepted: true });

test('sign-up without an email provider skips the code, even if SKIP_EMAIL_VERIFICATION is not set', async () => {
  const res = await signUp('katie');
  assert.equal(res.status, 201);
  assert.equal(res.body.verificationRequired, false);
  assert.ok(res.body.token, 'signed in right away');
  assert.equal(users[0].email_verified, true);
  assert.equal(codes.length, 0, 'no code that could never arrive');
});

test('sign-up with Resend configured asks for the emailed code', async () => {
  configureResend();
  const res = await signUp('josh');
  assert.equal(res.status, 201);
  assert.equal(res.body.verificationRequired, true);
  assert.equal(res.body.token, undefined);
  assert.equal(users[0].email_verified, false);
  assert.equal(codes.length, 1);
  assert.equal(sentEmails.length, 1);
  assert.deepEqual(sentEmails[0].to, ['josh@example.com']);
  assert.match(sentEmails[0].text, /verification code is \d{6}/);
});

test('SKIP_EMAIL_VERIFICATION=true still skips the code when Resend is configured', async () => {
  configureResend();
  process.env.SKIP_EMAIL_VERIFICATION = 'true';
  const res = await signUp('ella');
  assert.equal(res.body.verificationRequired, false);
  assert.equal(sentEmails.length, 0);
});

test('"Resend verification code" without an email provider says so instead of "code sent"', async () => {
  const res = await post('/register/resend-code', { email: 'katie@example.com' });
  assert.equal(res.status, 503);
  assert.equal(res.body.code, 'email_unavailable');
  assert.match(res.body.error, /isn't set up yet.*keep using ToHim/);
});

test('adding an email at sign-in without a provider says so and does not save the email', async () => {
  users.push({ id: 1, username: 'legacy', email: null, email_verified: false });
  const res = await post('/email-upgrade/request-code', { email: 'legacy@example.com' });
  assert.equal(res.status, 503);
  assert.match(res.body.error, /Skip for now/);
  assert.equal(users[0].email, null);
});

test('adding an email at sign-in with Resend configured saves it and sends a code', async () => {
  configureResend();
  users.push({ id: 1, username: 'legacy', email: null, email_verified: false });
  const res = await post('/email-upgrade/request-code', { email: 'legacy@example.com' });
  assert.equal(res.status, 200);
  assert.equal(users[0].email, 'legacy@example.com');
  assert.equal(sentEmails.length, 1);
});
