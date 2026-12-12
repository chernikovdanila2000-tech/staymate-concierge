const test = require('node:test');
const assert = require('node:assert/strict');
// Stub only module imports that would otherwise require live Supabase access.
for (const [modulePath, exports] of [
  ['../hotel-info', { getHotelInfo: async () => ({}) }],
  ['../business-info', { getBusinessInfo: async () => ({}) }],
  ['../tools', { getToolDefinitions: () => [], createTools: () => ({}) }],
]) {
  const resolved = require.resolve(modulePath);
  require.cache[resolved] = { id: resolved, filename: resolved, loaded: true, exports };
}
const { runConciergeTurn } = require('../claude-client');
const { toApiMessages } = require('../message-alternation');

async function withFakeClaude(responses, callback) {
  const previousFetch = global.fetch;
  const previousKey = process.env.ANTHROPIC_API_KEY;
  const budgets = [];
  process.env.ANTHROPIC_API_KEY = 'unit-test-only';
  global.fetch = async (_url, options) => {
    const request = JSON.parse(options.body);
    budgets.push(request.max_tokens);
    const next = responses.shift();
    assert.ok(next, 'unexpected extra Claude call');
    return { ok: true, json: async () => next };
  };
  try { await callback(budgets); }
  finally {
    global.fetch = previousFetch;
    if (previousKey === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = previousKey;
  }
}

test('retries a thinking-only max_tokens response and returns actual text', async () => {
  await withFakeClaude([
    { content: [{ type: 'thinking', thinking: '', signature: 'sig' }], stop_reason: 'max_tokens' },
    { content: [{ type: 'text', text: 'Hello from Test hotel' }], stop_reason: 'end_turn' },
  ], async budgets => {
    const result = await runConciergeTurn([{ role: 'user', content: 'Hello' }], {
      propertyId: 'test-hotel-x8ok', propertyName: 'Test hotel'
    });
    assert.equal(result.replyText, 'Hello from Test hotel');
    assert.deepEqual(budgets, [4096, 8192]);
    assert.equal(result.updatedHistory.at(-1).role, 'assistant');
    assert.ok(result.updatedHistory.at(-1).content.some(b => b.type === 'text'));
  });
});

test('does not save an invisible thinking-only reply after retry exhaustion', async () => {
  await withFakeClaude([
    { content: [{ type: 'thinking', thinking: '', signature: 'sig1' }], stop_reason: 'max_tokens' },
    { content: [{ type: 'thinking', thinking: '', signature: 'sig2' }], stop_reason: 'max_tokens' }
  ], async budgets => {
    const result = await runConciergeTurn([{ role: 'user', content: 'Hello' }], {
      propertyId: 'test-hotel-x8ok', propertyName: 'Test hotel'
    });
    assert.ok(result.replyText.length > 20);
    assert.equal(typeof result.updatedHistory.at(-1).content, 'string');
    assert.deepEqual(budgets, [4096, 8192]);
  });
});

test('removes old invalid thinking-only turns from future API requests', () => {
  const messages = toApiMessages([
    { role: 'user', content: 'first' },
    { role: 'assistant', content: [{ type: 'thinking', thinking: '', signature: 'sig' }] },
    { role: 'user', content: 'second' },
  ]);
  assert.deepEqual(messages, [{ role: 'user', content: 'first\nsecond' }]);
});
