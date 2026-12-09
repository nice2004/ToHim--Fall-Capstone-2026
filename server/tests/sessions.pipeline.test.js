/**
 * Tests for POST /api/sessions: turning a prayer-request description into a person + stored
 * note. OpenAI, Postgres, Pinecone and JWT auth are all replaced with in-memory fakes.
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
const sessionsRouter = require('../routes/sessions');

let server;
let baseUrl;

before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/sessions', sessionsRouter);
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}/api/sessions`;
});

after(() => new Promise((resolve) => server.close(resolve)));

beforeEach(() => {
  openai.reset();
  repo.reset();
  vectorStore.reset();
});

async function postSession(body) {
  const response = await fetch(baseUrl, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return { status: response.status, body: await response.json() };
}

/** Background note generation runs after the response; vector indexing is its last step. */
function waitForBackgroundProcessing(count = 1) {
  return mocks.waitFor(() => vectorStore.indexed.length >= count);
}

function entityReply(...entities) {
  return JSON.stringify({ entities });
}

const katie = {
  personName: 'Katie',
  firstName: 'Katie',
  lastName: null,
  segment: 'Please pray for Katie, she has been really stressed about her exams.',
  facts: ['Katie is stressed about her exams'],
  dates: [],
  summary: 'Katie is stressed about exams',
};

test('creates a new person from a prayer request description', async () => {
  openai.responses.entities = entityReply(katie);
  openai.responses.notes = 'Praying that Katie finds peace as she studies for her exams.';

  const { status, body } = await postSession({ transcript: katie.segment });

  assert.equal(status, 200);
  assert.equal(body.success, true);
  assert.equal(repo.persons.length, 1);
  assert.deepEqual(
    { first: repo.persons[0].first_name, last: repo.persons[0].last_name, full: repo.persons[0].full_name },
    { first: 'Katie', last: null, full: 'Katie' }
  );
  assert.equal(body.person.id, repo.persons[0].id);
  assert.equal(repo.sessions.length, 1);
  assert.equal(repo.sessions[0].person_id, body.person.id);
  assert.equal(repo.sessions[0].transcript, katie.segment);
  await waitForBackgroundProcessing();
});

test('splits a first and last name when creating a person', async () => {
  openai.responses.entities = entityReply({
    ...katie,
    personName: 'Katie   Smith',
    firstName: 'Katie',
    lastName: 'Smith',
  });

  await postSession({ transcript: 'Pray for Katie Smith' });

  assert.equal(repo.persons.length, 1);
  assert.equal(repo.persons[0].full_name, 'Katie Smith');
  assert.equal(repo.persons[0].first_name, 'Katie');
  assert.equal(repo.persons[0].last_name, 'Smith');
  await waitForBackgroundProcessing();
});

test('matches an existing person across multiple prayer requests', async () => {
  openai.responses.entities = entityReply(katie);
  const first = await postSession({ transcript: katie.segment });
  await waitForBackgroundProcessing(1);

  openai.responses.entities = entityReply({
    ...katie,
    segment: 'Katie’s exam went well, praying she rests this weekend.',
  });
  const second = await postSession({ transcript: 'Katie’s exam went well, praying she rests this weekend.' });
  await waitForBackgroundProcessing(2);

  assert.equal(repo.persons.length, 1, 'no duplicate person is created');
  assert.equal(second.body.person.id, first.body.person.id);
  assert.deepEqual(
    repo.sessions.map((s) => s.person_id),
    [first.body.person.id, first.body.person.id]
  );
});

test('asks the user to disambiguate when a similar (but not identical) name already exists', async () => {
  await repo.createPerson(1, 'Katie', 'Smith', 'Katie Smith');
  openai.responses.entities = entityReply(katie);

  const { status, body } = await postSession({ transcript: katie.segment });

  assert.equal(status, 200);
  assert.equal(body.needsDisambiguation, true);
  assert.equal(body.extractedName, 'Katie');
  assert.deepEqual(
    body.similarPersons.map((p) => p.full_name),
    ['Katie Smith']
  );
  assert.equal(repo.persons.length, 1, 'nothing is created until the user chooses');
  assert.equal(repo.sessions.length, 0);
});

test('uses the chosen existing person without creating a new one', async () => {
  const existing = await repo.createPerson(1, 'Katie', 'Smith', 'Katie Smith');
  openai.responses.entities = entityReply(katie);

  const { body } = await postSession({ transcript: katie.segment, useExistingPersonId: existing.id });
  await waitForBackgroundProcessing();

  assert.equal(body.person.id, existing.id);
  assert.equal(repo.persons.length, 1);
  assert.equal(repo.sessions[0].person_id, existing.id);
});

test('creates one prayer request per person when a description mentions several people', async () => {
  const josef = {
    personName: 'Josef',
    firstName: 'Josef',
    lastName: null,
    segment: 'I also want to pray for Josef as he moves to Denver.',
    facts: ['Josef is moving to Denver'],
    dates: [],
    summary: 'Josef is moving',
  };
  openai.responses.entities = entityReply(katie, josef);

  const { body } = await postSession({ transcript: `${katie.segment} ${josef.segment}` });
  await waitForBackgroundProcessing(2);

  assert.equal(body.multiEntity, true);
  assert.equal(body.createdCount, 2);
  assert.deepEqual(
    repo.persons.map((p) => p.full_name),
    ['Katie', 'Josef']
  );
  const transcriptsByPerson = Object.fromEntries(
    repo.sessions.map((s) => [repo.persons.find((p) => p.id === s.person_id).full_name, s.transcript])
  );
  assert.deepEqual(transcriptsByPerson, { Katie: katie.segment, Josef: josef.segment });
});

test('stores the AI-generated note on the prayer request after background processing', async () => {
  openai.responses.entities = entityReply(katie);
  openai.responses.notes = 'Here are the notes:\n\nPraying that Katie finds peace as she studies for her exams.';
  openai.responses.eventSummary = 'Prayer request for Katie about exam stress.';

  const { body } = await postSession({ transcript: katie.segment });
  // The response is sent before the note exists; the transcript is the placeholder note.
  assert.equal(body.session.notes, katie.segment);
  assert.equal(body.processing, true);

  await waitForBackgroundProcessing();

  const stored = repo.sessions[0];
  assert.equal(
    stored.notes,
    'Praying that Katie finds peace as she studies for her exams.',
    'model preamble is stripped before saving'
  );
  assert.equal(stored.transcript, katie.segment, 'the original words are kept unchanged');

  const [notesCall] = openai.callsOf('notes');
  assert.match(notesCall.params.messages.at(-1).content, /about Katie/);
  assert.match(notesCall.params.messages.at(-1).content, /stressed about her exams/);

  assert.deepEqual(
    repo.metadata.filter((m) => m.key === 'fact').map((m) => m.value),
    ['Katie is stressed about her exams']
  );
  assert.equal(repo.calendarEvents.length, 1);
  assert.equal(repo.calendarEvents[0].eventType, 'session');
  assert.equal(repo.calendarEvents[0].summary, 'Prayer request for Katie about exam stress.');
});

// The user is in California at 8:30 PM on Saturday, Nov 14 (already Nov 15 in UTC).
const californiaEvening = {
  clientLocalNow: '2026-11-15T04:30:00.000Z',
  clientTimeZone: 'America/Los_Angeles',
};
const examTomorrow = 'Katie has an exam tomorrow. Please pray that she feels calm and prepared.';

test('"exam tomorrow" lands on tomorrow\'s date even when every AI date step misses it', async () => {
  // The entity extraction keeps the exam only as a fact, the fallback extraction fails,
  // and date normalization fails too.
  openai.responses.entities = entityReply({
    ...katie,
    segment: examTomorrow,
    facts: ['Katie has an exam tomorrow'],
    dates: [],
  });
  openai.responses.personInfo = new Error('OpenAI is down');
  openai.responses.dates = new Error('OpenAI is down');

  await postSession({ transcript: examTomorrow, ...californiaEvening });
  await waitForBackgroundProcessing();

  const referenced = repo.calendarEvents.filter((e) => e.eventType === 'referenced');
  assert.equal(referenced.length, 1);
  assert.equal(referenced[0].eventDate, '2026-11-15', 'tomorrow in the user\'s time zone');
});

test('a wrong AI date for "tomorrow" is corrected', async () => {
  openai.responses.entities = entityReply({
    ...katie,
    segment: examTomorrow,
    dates: [{ dateString: 'tomorrow', context: "Katie's exam" }],
  });
  // Model resolves against UTC (Nov 15) instead of the user's day (Nov 14).
  openai.responses.dates = JSON.stringify({
    normalizedDates: [{ original: 'tomorrow', normalized: '2026-11-16', context: "Katie's exam" }],
  });

  await postSession({ transcript: examTomorrow, ...californiaEvening });
  await waitForBackgroundProcessing();

  const referenced = repo.calendarEvents.filter((e) => e.eventType === 'referenced');
  assert.deepEqual(referenced.map((e) => e.eventDate), ['2026-11-15']);
});

test('saves a short label for the upcoming event', async () => {
  openai.responses.entities = entityReply({
    ...katie,
    segment: examTomorrow,
    dates: [{ dateString: 'tomorrow', context: "Katie's exam" }],
  });
  openai.responses.eventLabel = JSON.stringify({ label: 'Exam' });

  await postSession({ transcript: examTomorrow, ...californiaEvening });
  await waitForBackgroundProcessing();

  const referenced = repo.calendarEvents.filter((e) => e.eventType === 'referenced');
  assert.equal(referenced[0].label, 'Exam');
  assert.equal(
    repo.calendarEvents.find((e) => e.eventType === 'session').label,
    null,
    'the hidden "recorded on" event needs no label'
  );
});

test('the date is saved before the slow AI steps, then refined', async () => {
  openai.responses.entities = entityReply({
    ...katie,
    segment: examTomorrow,
    dates: [{ dateString: 'tomorrow', context: "Katie's exam" }],
  });
  // When note generation starts, the exam should already be on the calendar.
  let savedBeforeNotes = null;
  openai.responses.notes = () => {
    savedBeforeNotes = repo.calendarEvents.filter((e) => e.eventType === 'referenced').map((e) => ({ ...e }));
    return 'Praying Katie feels calm for her exam.';
  };
  openai.responses.eventSummary = 'Katie has her exam; praying she feels calm.';
  openai.responses.eventLabel = JSON.stringify({ label: 'Exam' });

  await postSession({ transcript: examTomorrow, ...californiaEvening });
  await waitForBackgroundProcessing();

  assert.equal(savedBeforeNotes.length, 1, 'saved before the notes call');
  assert.equal(savedBeforeNotes[0].eventDate, '2026-11-15');
  assert.equal(savedBeforeNotes[0].label, 'Exam', 'starts with a rule-based label');
  const [event] = repo.calendarEvents.filter((e) => e.eventType === 'referenced');
  assert.equal(event.summary, 'Katie has her exam; praying she feels calm.', 'AI summary replaces the placeholder');
  assert.equal(openai.callsOf('dates').length, 0, '"tomorrow" is resolved without a model call');
});

test('the label falls back to the date context when the AI label fails', async () => {
  openai.responses.entities = entityReply({
    ...katie,
    segment: examTomorrow,
    dates: [{ dateString: 'tomorrow', context: "Katie's exam" }],
  });
  openai.responses.eventLabel = new Error('OpenAI is down');

  await postSession({ transcript: examTomorrow, ...californiaEvening });
  await waitForBackgroundProcessing();

  const referenced = repo.calendarEvents.filter((e) => e.eventType === 'referenced');
  assert.equal(referenced[0].label, 'Exam');
});

test('the AI\'s answer is kept for dates the safety net does not handle', async () => {
  openai.responses.entities = entityReply({
    ...katie,
    segment: 'Katie graduates on March 3.',
    dates: [{ dateString: 'March 3', context: "Katie's graduation" }],
  });
  openai.responses.dates = JSON.stringify({
    normalizedDates: [{ original: 'March 3', normalized: '2027-03-03', context: "Katie's graduation" }],
  });

  await postSession({ transcript: 'Katie graduates on March 3.', ...californiaEvening });
  await waitForBackgroundProcessing();

  const referenced = repo.calendarEvents.filter((e) => e.eventType === 'referenced');
  assert.deepEqual(referenced.map((e) => e.eventDate), ['2027-03-03']);
});

// 9:00 AM on Tuesday, Nov 17 in California: "Friday" and "in 3 days" are both Nov 20.
const californiaTuesday = {
  clientLocalNow: '2026-11-17T17:00:00.000Z',
  clientTimeZone: 'America/Los_Angeles',
};
const samTestAndMove = 'Please pray for Sam. He has his driving test on Friday and he moves in 3 days.';
const sam = { personName: 'Sam', firstName: 'Sam', lastName: null, facts: [], summary: 'Sam has a busy week' };

test('two different events on the same day are both saved', async () => {
  openai.responses.entities = entityReply({
    ...sam,
    segment: samTestAndMove,
    dates: [
      { dateString: 'on Friday', context: "Sam's driving test" },
      { dateString: 'in 3 days', context: 'Sam moves into his new apartment' },
    ],
  });
  openai.responses.eventLabel = new Error('OpenAI is down'); // keep the rule-based labels

  await postSession({ transcript: samTestAndMove, ...californiaTuesday });
  await waitForBackgroundProcessing();

  const referenced = repo.calendarEvents.filter((e) => e.eventType === 'referenced');
  assert.deepEqual(
    referenced.map((e) => [e.eventDate, e.label]),
    [['2026-11-20', 'Driving test'], ['2026-11-20', 'Moves']]
  );
});

test('two different events on the same day are both saved when only the safety net finds them', async () => {
  openai.responses.entities = entityReply({ ...sam, segment: samTestAndMove, dates: [] });
  openai.responses.personInfo = new Error('OpenAI is down');
  openai.responses.eventLabel = new Error('OpenAI is down');

  await postSession({ transcript: samTestAndMove, ...californiaTuesday });
  await waitForBackgroundProcessing();

  const referenced = repo.calendarEvents.filter((e) => e.eventType === 'referenced');
  assert.deepEqual(
    referenced.map((e) => [e.eventDate, e.label]).sort(),
    [['2026-11-20', 'Driving test'], ['2026-11-20', 'Moves']]
  );
});

const surgeryAndCheckup = 'She had surgery last Friday and has a checkup Friday';

test('a past date ("last Friday") gets no calendar event; the upcoming one does', async () => {
  openai.responses.entities = entityReply({
    ...katie,
    segment: surgeryAndCheckup,
    dates: [
      { dateString: 'last Friday', context: surgeryAndCheckup },
      { dateString: 'Friday', context: surgeryAndCheckup },
    ],
  });
  openai.responses.dates = JSON.stringify({
    normalizedDates: [
      { original: 'last Friday', normalized: '2026-11-13' },
      { original: 'Friday', normalized: '2026-11-20' },
    ],
  });
  openai.responses.eventLabel = new Error('OpenAI is down');
  openai.responses.notes = 'Katie had surgery last Friday and has a checkup Friday.';

  // Saturday Nov 14 in California: last Friday was yesterday.
  await postSession({ transcript: `Katie: ${surgeryAndCheckup}.`, ...californiaEvening });
  await waitForBackgroundProcessing();

  const referenced = repo.calendarEvents.filter((e) => e.eventType === 'referenced');
  assert.deepEqual(referenced.map((e) => [e.eventDate, e.label]), [['2026-11-20', 'Checkup']]);
  assert.match(repo.sessions[0].notes, /November 13/, 'the past date is still in the note');
});

test('"past" means before the user\'s own today, not the server\'s (UTC) today', async () => {
  // 8:30 PM Saturday in California is already Sunday in UTC; Saturday's event must still be saved.
  openai.responses.entities = entityReply({
    ...katie,
    segment: 'Katie has a recital this evening.',
    dates: [{ dateString: 'this evening', context: "Katie's recital" }],
  });

  await postSession({ transcript: 'Katie has a recital this evening.', ...californiaEvening });
  await waitForBackgroundProcessing();

  const referenced = repo.calendarEvents.filter((e) => e.eventType === 'referenced');
  assert.deepEqual(referenced.map((e) => e.eventDate), ['2026-11-14']);
});

const newJobNextWeek = 'Katie starts her new job next week. Pray it goes well.';

test('"next week" makes no calendar event, and the note keeps the words', async () => {
  openai.responses.entities = entityReply({
    ...katie,
    segment: newJobNextWeek,
    dates: [{ dateString: 'next week', context: "Katie's new job" }],
  });
  openai.responses.notes = 'Praying Katie settles in well as she starts her new job next week.';

  await postSession({ transcript: newJobNextWeek, ...californiaEvening });
  await waitForBackgroundProcessing();

  assert.deepEqual(repo.calendarEvents.filter((e) => e.eventType === 'referenced'), []);
  assert.match(repo.sessions[0].notes, /new job next week\./);
  assert.equal(openai.callsOf('dates').length, 0, 'decided without a model call');
});

test('a vague date gets no event even if the model picks a day for it', async () => {
  const text = 'Katie starts her new job next month and graduates on March 3.';
  openai.responses.entities = entityReply({
    ...katie,
    segment: text,
    dates: [
      { dateString: 'next month', context: "Katie's new job" },
      { dateString: 'March 3', context: "Katie's graduation" },
    ],
  });
  // An old-style answer: "next month" -> the 1st.
  openai.responses.dates = JSON.stringify({
    normalizedDates: [
      { original: 'next month', normalized: '2026-12-01' },
      { original: 'March 3', normalized: '2027-03-03' },
    ],
  });
  openai.responses.notes = text;

  await postSession({ transcript: text, ...californiaEvening });
  await waitForBackgroundProcessing();

  const referenced = repo.calendarEvents.filter((e) => e.eventType === 'referenced');
  assert.deepEqual(referenced.map((e) => e.eventDate), ['2027-03-03']);
  assert.match(repo.sessions[0].notes, /new job next month/);
  const [datesCall] = openai.callsOf('dates');
  const prompt = datesCall.params.messages.map((m) => m.content).join('\n');
  assert.doesNotMatch(prompt, /Monday of next week|first day of next month/);
});

const surgeryTodayTonight = 'Katie has surgery today. Please pray for her tonight as she recovers.';

test('"today" and "tonight" for the same thing stay one event', async () => {
  openai.responses.entities = entityReply({
    ...katie,
    segment: surgeryTodayTonight,
    dates: [
      { dateString: 'today', context: "Katie's surgery" },
      { dateString: 'tonight', context: 'praying for Katie as she recovers' },
    ],
  });
  openai.responses.eventLabel = new Error('OpenAI is down');

  await postSession({ transcript: surgeryTodayTonight, ...californiaEvening });
  await waitForBackgroundProcessing();

  const referenced = repo.calendarEvents.filter((e) => e.eventType === 'referenced');
  assert.deepEqual(referenced.map((e) => [e.eventDate, e.label]), [['2026-11-14', 'Surgery']]);
});

test('"today" and "tonight" stay one event when only the safety net finds them', async () => {
  openai.responses.entities = entityReply({ ...katie, segment: surgeryTodayTonight, dates: [] });
  openai.responses.personInfo = new Error('OpenAI is down');
  openai.responses.eventLabel = new Error('OpenAI is down');

  await postSession({ transcript: surgeryTodayTonight, ...californiaEvening });
  await waitForBackgroundProcessing();

  const referenced = repo.calendarEvents.filter((e) => e.eventType === 'referenced');
  assert.deepEqual(referenced.map((e) => [e.eventDate, e.label]), [['2026-11-14', 'Surgery']]);
});

test('falls back to the original words as the note when note generation fails', async () => {
  openai.responses.entities = entityReply(katie);
  openai.responses.notes = new Error('OpenAI is down');

  await postSession({ transcript: katie.segment });
  await waitForBackgroundProcessing();

  assert.equal(repo.sessions[0].notes, katie.segment);
});

test('asks for the person’s name when the AI reply is malformed', async () => {
  openai.responses.entities = 'this is not json';
  openai.responses.personInfo = '{"personName": "Kat'; // truncated JSON

  const { status, body } = await postSession({ transcript: 'Please pray for my roommate' });

  assert.equal(status, 400);
  assert.equal(body.needsClarification, true);
  assert.equal(repo.persons.length, 0);
  assert.equal(repo.sessions.length, 0);
});

test('asks for the person’s name when the AI reply is empty', async () => {
  openai.responses.entities = { choices: [] };
  openai.responses.personInfo = { choices: [] };

  const { status, body } = await postSession({ transcript: 'Please pray for my roommate' });

  assert.equal(status, 400);
  assert.equal(body.needsClarification, true);
  assert.equal(repo.persons.length, 0);
});

test('still saves the request when the AI fails but the user typed the name', async () => {
  openai.responses.entities = new Error('OpenAI is down');
  openai.responses.personInfo = new Error('OpenAI is down');

  const { status, body } = await postSession({ transcript: 'Please pray for her', personName: 'Katie' });
  await waitForBackgroundProcessing();

  assert.equal(status, 200);
  assert.equal(body.person.full_name, 'Katie');
  assert.equal(repo.sessions.length, 1);
});

test('the server keeps serving requests after a malformed AI response', async () => {
  openai.responses.entities = 'garbage';
  openai.responses.personInfo = 'garbage';
  const failed = await postSession({ transcript: 'Pray for my roommate' });
  assert.equal(failed.status, 400);

  openai.responses.entities = entityReply(katie);
  openai.responses.personInfo = undefined;
  const ok = await postSession({ transcript: katie.segment });
  await waitForBackgroundProcessing();

  assert.equal(ok.status, 200);
  assert.equal(ok.body.person.full_name, 'Katie');
});

test('rejects a request with no description', async () => {
  const { status, body } = await postSession({});

  assert.equal(status, 400);
  assert.equal(body.error, 'Transcript is required');
  assert.equal(openai.calls.length, 0, 'no AI call is made');
});
