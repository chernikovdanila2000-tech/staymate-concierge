'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { validateReminderInput, runDueReminders, MAX_TEXT } = require('../reminders');

const now = new Date('2026-12-30T10:00:00Z');
const ok = { channel: 'telegram', chatId: '555', text: 'Нагадуємо: урок завтра о 10:00', sendAt: '2026-12-31T08:00:00Z' };

test('accepts a Telegram or Viber reminder in the future', () => {
  const r = validateReminderInput(ok, now);
  assert.equal(r.ok, true);
  assert.equal(r.value.sendAt, '2026-12-31T08:00:00.000Z');
  assert.equal(validateReminderInput({ ...ok, channel: 'viber' }, now).ok, true);
});

test('refuses channels where a business may not write first', () => {
  for (const channel of ['instagram', 'messenger', 'whatsapp', 'website', '']) {
    assert.equal(validateReminderInput({ ...ok, channel }, now).ok, false, channel);
  }
});

test('refuses empty or too long text, missing client, past or far-future time', () => {
  assert.equal(validateReminderInput({ ...ok, text: '   ' }, now).ok, false);
  assert.equal(validateReminderInput({ ...ok, text: 'a'.repeat(MAX_TEXT + 1) }, now).ok, false);
  assert.equal(validateReminderInput({ ...ok, chatId: '' }, now).ok, false);
  assert.equal(validateReminderInput({ ...ok, sendAt: 'not a date' }, now).ok, false);
  assert.equal(validateReminderInput({ ...ok, sendAt: '2026-12-30T09:00:00Z' }, now).ok, false);
  assert.equal(validateReminderInput({ ...ok, sendAt: '2028-01-01T00:00:00Z' }, now).ok, false);
});

function fakeRepo(rows) {
  const state = new Map(rows.map((r) => [r.id, { ...r, status: 'scheduled' }]));
  return {
    state,
    async listDue() { return [...state.values()].filter((r) => r.status === 'scheduled'); },
    async claim(id) { const r = state.get(id); if (r.status !== 'scheduled') return false; r.status = 'sending'; return true; },
    async markSent(id) { state.get(id).status = 'sent'; },
    async markFailed(id, msg) { const r = state.get(id); r.status = 'failed'; r.error = msg; },
  };
}

test('sends due reminders once, records failures, and never double-sends', async () => {
  const repo = fakeRepo([
    { id: 1, property_id: 'p1', channel: 'telegram', chat_id: '1', text: 'a' },
    { id: 2, property_id: 'p1', channel: 'telegram', chat_id: '2', text: 'b' },
  ]);
  const sent = [];
  const send = async (pid, ch, chat, text) => { if (chat === '2') throw new Error('Forbidden: bot was blocked by the user'); sent.push(text); };
  await runDueReminders({ repo, send });
  await runDueReminders({ repo, send });
  assert.deepEqual(sent, ['a']);
  assert.equal(repo.state.get(1).status, 'sent');
  assert.equal(repo.state.get(2).status, 'failed');
  assert.match(repo.state.get(2).error, /blocked/);
});

test('a reminder claimed by another server instance is skipped', async () => {
  const repo = fakeRepo([{ id: 1, property_id: 'p1', channel: 'telegram', chat_id: '1', text: 'a' }]);
  repo.claim = async () => false;
  let calls = 0;
  await runDueReminders({ repo, send: async () => { calls += 1; } });
  assert.equal(calls, 0);
});

test('does not send for a business whose subscription is inactive', async () => {
  const repo = fakeRepo([{ id: 1, property_id: 'p1', channel: 'telegram', chat_id: '1', text: 'a' }]);
  let calls = 0;
  await runDueReminders({ repo, send: async () => { calls += 1; }, canSend: async () => false });
  assert.equal(calls, 0);
  assert.equal(repo.state.get(1).status, 'failed');
});

test('a failure while saving chat history does not undo a sent reminder', async () => {
  const repo = fakeRepo([{ id: 1, property_id: 'p1', channel: 'telegram', chat_id: '1', text: 'a' }]);
  await runDueReminders({ repo, send: async () => {}, onSent: async () => { throw new Error('db down'); } });
  assert.equal(repo.state.get(1).status, 'sent');
});
