/**
 * DELETE /api/calendar/:eventId through the real route and the real postgres.deleteCalendarEvent.
 * Only pg's pool.query is replaced, with a tiny in-memory calendar_events table, so the test
 * checks the SQL's user scoping without a database.
 */
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const mocks = require('./helpers/mocks');

process.env.DATABASE_URL = process.env.DATABASE_URL || 'postgres://test:test@127.0.0.1:1/test';
mocks.installFakeAuth(1);
mocks.silenceConsole();
const db = require('../postgres');
const calendarRouter = require('../routes/calendar');

let rows = [];
let queries = [];

// Supports only the statement deleteCalendarEvent sends; anything else fails the test loudly.
db.pool.query = async (sql, params) => {
  queries.push({ sql, params });
  const match = /DELETE FROM calendar_events WHERE id = \$1 AND user_id = \$2 RETURNING id/.test(sql);
  if (!match) throw new Error(`Unexpected query in test: ${sql}`);
  const [id, userId] = params;
  const removed = rows.filter((r) => r.id === id && r.user_id === userId);
  rows = rows.filter((r) => !(r.id === id && r.user_id === userId));
  return { rowCount: removed.length, rows: removed.map((r) => ({ id: r.id })) };
};

let server;
let baseUrl;

before(async () => {
  const app = express();
  app.use(express.json());
  app.use('/api/calendar', calendarRouter);
  server = app.listen(0);
  await new Promise((resolve) => server.once('listening', resolve));
  baseUrl = `http://127.0.0.1:${server.address().port}/api/calendar`;
});

after(() => new Promise((resolve) => server.close(resolve)));

beforeEach(() => {
  rows = [
    { id: 1, user_id: 1, summary: 'Mine' },
    { id: 2, user_id: 2, summary: 'Someone else' },
  ];
  queries = [];
});

async function del(eventId, userId = 1) {
  const response = await fetch(`${baseUrl}/${eventId}`, {
    method: 'DELETE',
    headers: { 'x-test-user': String(userId) },
  });
  return { status: response.status, body: await response.json() };
}

test('deleteCalendarEvent is exported', () => {
  assert.equal(typeof db.deleteCalendarEvent, 'function');
});

test('deleteCalendarEvent deletes the user\'s own event and reports it', async () => {
  assert.deepEqual(await db.deleteCalendarEvent(1, '1'), { deleted: true });
  assert.deepEqual(rows.map((r) => r.id), [2]);
  assert.deepEqual(queries[0].params, [1, 1]);
});

test('deleteCalendarEvent will not delete another user\'s event', async () => {
  assert.deepEqual(await db.deleteCalendarEvent(1, 2), { deleted: false });
  assert.deepEqual(rows.map((r) => r.id), [1, 2]);
});

test('deleteCalendarEvent returns deleted: false for a missing id', async () => {
  assert.deepEqual(await db.deleteCalendarEvent(1, 999), { deleted: false });
});

test('deleteCalendarEvent rejects a non-numeric id without querying', async () => {
  assert.deepEqual(await db.deleteCalendarEvent(1, 'abc'), { deleted: false });
  assert.equal(queries.length, 0);
});

test('DELETE /api/calendar/:id returns 200 and removes the event', async () => {
  const res = await del(1);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { success: true, message: 'Event deleted' });
  assert.deepEqual(rows.map((r) => r.id), [2]);
});

test('DELETE /api/calendar/:id returns 404 for another user\'s event, not 500', async () => {
  const res = await del(2, 1);
  assert.equal(res.status, 404);
  assert.deepEqual(rows.map((r) => r.id), [1, 2]);
});

test('DELETE /api/calendar/:id returns 404 for a non-numeric id', async () => {
  const res = await del('not-a-number');
  assert.equal(res.status, 404);
});
