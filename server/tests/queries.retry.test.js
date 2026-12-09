/**
 * Ask ToHim (POST /api/queries): a busy or slow OpenAI is retried once, and the app gets a clear
 * message instead of "Failed to process query". OpenAI, Postgres, Pinecone and auth are fakes.
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const mocks = require('./helpers/mocks');

const openai = mocks.installFakeOpenAI();
const repo = mocks.installFakeRepo();
const vectorStore = mocks.installFakeVectorStore();
mocks.installFakeAuth(1);
mocks.silenceConsole();

repo.getAllGroups = async () => [];
repo.getAllPersonData = async (userId, personId) => ({
  person: repo.persons.find((p) => p.id === personId && p.user_id === userId),
  sessions: [],
  metadata: [],
});

let searchCalls = 0;
let legacyLoads = 0;
const realGetAllPersons = repo.getAllPersons;
repo.getAllPersons = async (userId) => {
  legacyLoads += 1;
  return realGetAllPersons(userId);
};
vectorStore.enabled = true;
vectorStore.isEnabled = () => vectorStore.enabled;
vectorStore.search = async () => {
  searchCalls += 1;
  return [{ score: 0.9, metadata: { personId: 1, text: 'I prayed for Katie on November 14, 2026.' } }];
};

const queriesRouter = require('../routes/queries');
const { isRetryableAiError } = require('../utils/aiErrors');

const KINDS = ['journal', 'entities', 'personInfo', 'eventLabel', 'eventSummary', 'notes', 'dates', 'other'];
/** Every OpenAI chat call answers with `reply(callNumber)` (1-based). */
function openaiReplies(reply) {
  let n = 0;
  const handler = () => {
    n += 1;
    return reply(n);
  };
  for (const kind of KINDS) openai.responses[kind] = handler;
}
const rateLimited = () => Object.assign(new Error('Rate limit reached for requests'), { status: 429 });
const timedOut = () => new Error('Request timed out.');

let server;
let baseUrl;

before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/queries', queriesRouter);
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}/api/queries`;
});

after(() => new Promise((resolve) => server.close(resolve)));

beforeEach(async () => {
  openai.reset();
  repo.reset();
  searchCalls = 0;
  legacyLoads = 0;
  vectorStore.enabled = true;
  queriesRouter.retrySettings.delayMs = 0;
  queriesRouter.retrySettings.retryIfStartedWithinMs = 45000;
  await repo.createPerson(1, 'Katie', null, 'Katie');
});

async function ask(query) {
  const response = await fetch(baseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query }),
  });
  return { status: response.status, body: await response.json() };
}

test('a busy OpenAI is retried once and the user gets the answer', async () => {
  openaiReplies((n) => (n === 1 ? rateLimited() : 'You last prayed for Katie on November 14, 2026.'));

  const res = await ask('When did I last pray for Katie?');

  assert.equal(res.status, 200);
  assert.equal(res.body.answer, 'You last prayed for Katie on November 14, 2026.');
  assert.equal(res.body.personName, 'Katie');
  assert.equal(openai.calls.length, 2, 'one failed call, one retry');
  assert.equal(searchCalls, 2, 'the whole question is retried');
  assert.equal(legacyLoads, 0, 'a busy AI does not fall into the heavier legacy path');
});

test('a timed-out answer is retried once too', async () => {
  openaiReplies((n) => (n === 1 ? timedOut() : 'Answer after a timeout.'));

  const res = await ask('When did I last pray for Katie?');

  assert.equal(res.status, 200);
  assert.equal(res.body.answer, 'Answer after a timeout.');
});

test('still busy after the retry: a clear "try again" message, not "Failed to process query"', async () => {
  openaiReplies(() => rateLimited());

  const res = await ask('When did I last pray for Katie?');

  assert.equal(res.status, 503);
  assert.equal(res.body.code, 'ai_busy');
  assert.match(res.body.error, /busy right now.*try again in a few seconds/);
  assert.notEqual(res.body.error, 'Failed to process query');
  assert.equal(openai.calls.length, 2, 'only one retry');
});

test('no retry when there is not enough time left for a second attempt', async () => {
  queriesRouter.retrySettings.retryIfStartedWithinMs = 0;
  openaiReplies((n) => (n === 1 ? rateLimited() : 'too late'));

  const res = await ask('When did I last pray for Katie?');

  assert.equal(res.status, 503);
  assert.equal(openai.calls.length, 1);
});

test('other errors are not retried and get a plain "please try again" message', async () => {
  vectorStore.enabled = false; // legacy path: person match, then the answer
  openaiReplies(() => new Error('Unexpected model output'));

  const res = await ask('When did I last pray for Katie?');

  assert.equal(res.status, 500);
  assert.equal(res.body.code, 'query_failed');
  assert.match(res.body.error, /Something went wrong.*try again/);
  assert.equal(legacyLoads, 1, 'answered once, not retried');
});

test('recognizes which AI errors are worth retrying', () => {
  for (const error of [
    { status: 429 },
    { status: 503 },
    { status: 500 },
    new Error('OpenAI API rate limit exceeded. Please wait a moment and try again.'),
    new Error('OpenAI API request timed out. The service may be slow or unavailable. Please try again.'),
    new Error('Request timed out.'),
    Object.assign(new Error('socket hang up'), { code: 'ECONNRESET' }),
  ]) {
    assert.equal(isRetryableAiError(error), true, error.message || JSON.stringify(error));
  }
  for (const error of [
    null,
    { status: 400 },
    { status: 401 },
    new Error('Invalid OpenAI API key. Please check your .env file.'),
    new Error("Cannot read properties of undefined (reading 'full_name')"),
  ]) {
    assert.equal(isRetryableAiError(error), false, error?.message || JSON.stringify(error));
  }
});
