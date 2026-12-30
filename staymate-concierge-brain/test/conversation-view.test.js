'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { visibleMessages, summarizeConversations, PREVIEW_LENGTH } = require('../conversation-view');

const stored = [
  { role: 'user', content: 'Скільки коштує урок?' },
  { role: 'assistant', content: [{ type: 'thinking', thinking: 'secret' }, { type: 'text', text: 'Урок — 400 грн.' }, { type: 'tool_use', id: 't1', name: 'escalate_to_human', input: {} }] },
  { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
  { role: 'assistant', content: 'Передав менеджеру.' },
  { role: 'assistant', content: 'Добрий день, це Данило.', from_owner: true },
];

test('shows only the words the customer, the bot and the owner actually wrote', () => {
  assert.deepEqual(visibleMessages(stored), [
    { from: 'guest', text: 'Скільки коштує урок?' },
    { from: 'bot', text: 'Урок — 400 грн.' },
    { from: 'bot', text: 'Передав менеджеру.' },
    { from: 'owner', text: 'Добрий день, це Данило.' },
  ]);
});

test('never leaks tool calls, tool results or hidden reasoning', () => {
  const all = JSON.stringify(visibleMessages(stored));
  assert.ok(!all.includes('secret'));
  assert.ok(!all.includes('escalate_to_human'));
  assert.ok(!all.includes('"ok"'));
});

test('summaries carry channel, chat, time, count and a short preview of the last message', () => {
  const long = 'а'.repeat(500);
  const [s] = summarizeConversations([{ channel: 'telegram', chat_id: 42, updated_at: '2026-12-30T10:00:00Z', messages: [{ role: 'user', content: long }] }]);
  assert.equal(s.channel, 'telegram');
  assert.equal(s.chatId, '42');
  assert.equal(s.count, 1);
  assert.equal(s.lastFrom, 'guest');
  assert.equal(s.preview.length, PREVIEW_LENGTH);
  assert.ok(s.preview.endsWith('…'));
});

test('drops conversations with nothing a person wrote', () => {
  const rows = [
    { channel: 'website', chat_id: 'a', messages: [] },
    { channel: 'website', chat_id: 'b', messages: [{ role: 'user', content: [{ type: 'tool_result', tool_use_id: 'x', content: '' }] }] },
    { channel: 'website', chat_id: 'c', messages: null },
  ];
  assert.deepEqual(summarizeConversations(rows), []);
});
