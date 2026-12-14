/**
 * "When did I last pray for <name>?" in Ask ToHim is answered from the database: the newest saved
 * prayer request or journal reflection for that person, on the user's own calendar day. Anything
 * ambiguous goes to the normal AI path. OpenAI, Postgres, Pinecone and auth are fakes.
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

vectorStore.isEnabled = () => false;
repo.getAllGroups = async () => [];
repo.getAllPersonData = async (userId, personId) => ({
  person: repo.persons.find((p) => p.id === personId && p.user_id === userId),
  sessions: [],
  metadata: [],
});

const queriesRouter = require('../routes/queries');
const { parseLastPrayedQuestion, findPersonForName, readableDay } = require('../utils/lastPrayed');
const { localYmd } = require('../utils/relativeDates');

const LA = 'America/Los_Angeles';
const KINDS = ['journal', 'entities', 'personInfo', 'eventLabel', 'eventSummary', 'notes', 'dates', 'other'];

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

beforeEach(() => {
  openai.reset();
  repo.reset();
  repo.getAllGroups = async () => [];
  for (const kind of KINDS) openai.responses[kind] = 'Answer from the AI path.';
});

async function ask(query, clientTimeZone = LA) {
  const response = await fetch(baseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query, ...(clientTimeZone ? { clientTimeZone } : {}) }),
  });
  return { status: response.status, body: await response.json() };
}

async function person(fullName) {
  const [first, ...rest] = fullName.split(' ');
  return repo.createPerson(1, first, rest.join(' ') || null, fullName);
}

function savedRequest(p, createdAt, notes) {
  repo.sessions.push({ id: repo.nextSessionId++, user_id: 1, person_id: p.id, transcript: notes, notes, created_at: createdAt });
}

function journalReflection(p, entryDate, createdAt, excerpt) {
  const id = repo.nextEntryId++;
  repo.journalEntries.push({ id, user_id: 1, body: excerpt, entry_date: entryDate, prompt: null, created_at: createdAt });
  repo.journalLinks.push({ entry_id: id, user_id: 1, person_id: p.id, excerpt });
}

test('a person with only saved requests: honest "saved a prayer request" wording, no AI call', async () => {
  const katie = await person('Katie');
  savedRequest(katie, '2026-11-20T17:00:00.000Z', 'Praying for Katie before her exam.');
  savedRequest(katie, '2026-12-01T18:00:00.000Z', 'Praying Katie feels calm at her checkup.');

  const res = await ask('When did I last pray for Katie?');

  assert.equal(res.status, 200);
  assert.equal(
    res.body.answer,
    'The last time you prayed for Katie was when you saved a prayer request on Tuesday, December 1, 2026.' +
      '\n\n“Praying Katie feels calm at her checkup.”'
  );
  assert.equal(res.body.personName, 'Katie');
  assert.equal(res.body.personId, katie.id);
  assert.equal(openai.calls.length, 0);
});

test('a person with only journal reflections', async () => {
  const josh = await person('Josh Miller');
  journalReflection(josh, '2026-12-03', '2026-12-04T02:00:00.000Z', 'I want to encourage Josh before his move.');

  const res = await ask('when was the last time I prayed for josh');

  assert.equal(res.status, 200);
  assert.match(res.body.answer, /^The last time you prayed for Josh Miller was a journal reflection on Thursday, December 3, 2026\./);
  assert.match(res.body.answer, /encourage Josh before his move/);
  assert.equal(openai.calls.length, 0);
});

test('both: the newest one wins, whichever kind it is', async () => {
  const katie = await person('Katie');
  savedRequest(katie, '2026-12-01T18:00:00.000Z', 'Request on Dec 1.');
  journalReflection(katie, '2026-12-03', '2026-12-03T20:00:00.000Z', 'Reflection on Dec 3.');
  let res = await ask('When did I last pray for Katie?');
  assert.match(res.body.answer, /was a journal reflection on Thursday, December 3, 2026/);

  savedRequest(katie, '2026-12-05T18:00:00.000Z', 'Request on Dec 5.');
  res = await ask('When did I last pray for Katie?');
  assert.match(res.body.answer, /was when you saved a prayer request on Saturday, December 5, 2026/);
});

test('both on the same day: the one saved later wins', async () => {
  const katie = await person('Katie');
  journalReflection(katie, '2026-12-03', '2026-12-03T16:00:00.000Z', 'Morning reflection.');
  savedRequest(katie, '2026-12-04T04:00:00.000Z', 'Evening request.'); // 8 PM Dec 3 in California

  const res = await ask('When did I last pray for Katie?');
  assert.match(res.body.answer, /saved a prayer request on Thursday, December 3, 2026/);
  assert.match(res.body.answer, /Evening request/);
});

test('an ambiguous first name goes to the AI path instead of guessing', async () => {
  const smith = await person('Katie Smith');
  await person('Katie Jones');
  savedRequest(smith, '2026-12-01T18:00:00.000Z', 'Request for Katie Smith.');

  const res = await ask('When did I last pray for Katie?');

  assert.equal(res.status, 200);
  assert.equal(res.body.answer, 'Answer from the AI path.');
  assert.ok(openai.calls.length > 0);

  // The full name is not ambiguous.
  openai.reset();
  const exact = await ask('When did I last pray for Katie Smith?');
  assert.match(exact.body.answer, /^The last time you prayed for Katie Smith was/);
  assert.equal(openai.calls.length, 0);
});

test('an evening entry in California shows the California date, not the UTC one', async () => {
  const katie = await person('Katie');
  // 8:30 PM Saturday, Nov 14 in California = 04:30 Sunday, Nov 15 in UTC.
  savedRequest(katie, '2026-11-15T04:30:00.000Z', 'Evening request.');

  const la = await ask('When did I last pray for Katie?', LA);
  assert.match(la.body.answer, /on Saturday, November 14, 2026\./);

  const utc = await ask('When did I last pray for Katie?', 'UTC');
  assert.match(utc.body.answer, /on Sunday, November 15, 2026\./, 'the zone sent by the app is what counts');

  // Older app builds send no zone: the server's own zone is used.
  const serverDay = readableDay(localYmd(new Date('2026-11-15T04:30:00.000Z'), null));
  const old = await ask('When did I last pray for Katie?', null);
  assert.ok(old.body.answer.includes(`on ${serverDay}.`));
});

test('a known person with nothing saved yet gets a plain answer', async () => {
  await person('Ana');
  const res = await ask('When did I last pray for Ana?');
  assert.equal(res.body.answer, "You haven't saved a prayer request or journal reflection for Ana yet.");
  assert.equal(openai.calls.length, 0);
});

test('an unknown name goes to the AI path', async () => {
  await person('Katie');
  const res = await ask('When did I last pray for my mom?');
  assert.equal(res.body.answer, 'Answer from the AI path.');
});

test('a name not on the prayer list gets a clear answer, with no AI call', async () => {
  await person('Kayode');
  await person('Katie Smith');

  for (const question of ['when did I pray for jack', 'When did I last pray for Jack?', 'Have I prayed for Jack?']) {
    openai.reset();
    // eslint-disable-next-line no-await-in-loop
    const res = await ask(question);
    assert.equal(res.status, 200, question);
    assert.equal(
      res.body.answer,
      "Jack isn't on your prayer list yet, so ToHim has no prayers saved for Jack. " +
        "Add Jack as a person and save a prayer request, and you'll be able to ask about it here.",
      question
    );
    assert.equal(res.body.personId, null);
    assert.equal(openai.calls.length, 0, question);
  }

  const full = await ask('when did i pray for jack miller');
  assert.match(full.body.answer, /^Jack Miller isn't on your prayer list yet/);
  const typed = await ask('When did I pray for McKenna?');
  assert.match(typed.body.answer, /^McKenna isn't on your prayer list yet/, 'capitalization as typed is kept');
});

test('names that overlap someone or a group, or are descriptions, still go to the AI path', async () => {
  await person('Katie Smith');
  await person('Katie Jones');
  repo.getAllGroups = async () => [{ id: 1, user_id: 1, name: "Jack's Team" }];

  for (const question of [
    'When did I last pray for Katie?', // two Katies: ambiguous, not unknown
    'When did I pray for Smith?', // a last name on the list
    'When did I pray for Jack?', // a word in a group name
    'When did I last pray for my mom?',
    'When did I pray for Jack and his exam?',
    'When did I pray for everyone?',
  ]) {
    openai.reset();
    for (const kind of KINDS) openai.responses[kind] = 'Answer from the AI path.';
    // eslint-disable-next-line no-await-in-loop
    const res = await ask(question);
    assert.equal(res.body.answer, 'Answer from the AI path.', question);
  }
});

test('a known person asked with the broader wording still goes to the AI path, not "not on list"', async () => {
  const katie = await person('Katie');
  savedRequest(katie, '2026-12-01T18:00:00.000Z', 'Praying for Katie.');
  const res = await ask('When did I pray for Katie?');
  assert.equal(res.body.answer, 'Answer from the AI path.');
});

test('only clear "when did I last pray for X" questions are recognized', () => {
  const recognized = {
    'When did I last pray for Katie?': 'Katie',
    'when did i last pray for katie': 'katie',
    'When did I most recently pray for Katie Smith?': 'Katie Smith',
    'When was the last time I prayed for Josh?': 'Josh',
    'When was the last time that I prayed for Josh': 'Josh',
    'When did I last save a prayer request for Mary-Ann O’Neil?': 'Mary-Ann O’Neil',
    'When did I last record a prayer request for Ella?': 'Ella',
  };
  for (const [question, name] of Object.entries(recognized)) {
    assert.equal(parseLastPrayedQuestion(question), name, question);
  }
  for (const question of [
    'How often did I pray for Katie?',
    'When did Katie last pray?',
    'When is Katie’s surgery?',
    'What did I pray for Katie about last time?',
    'When did I last pray for Katie and what was it about?',
    'When did I last pray for Katie in 2025?',
    '',
  ]) {
    const name = parseLastPrayedQuestion(question);
    // Either not recognized, or a "name" that matches no one (then the AI path answers).
    assert.ok(name === null || findPersonForName([{ full_name: 'Katie', first_name: 'Katie' }], name) === null, question);
  }
});
