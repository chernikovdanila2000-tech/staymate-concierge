const test = require('node:test');
const assert = require('node:assert/strict');
const { createOnboardingTools, getSessionProfile, buildOnboardingSystemPrompt, ONBOARDING_TOOL_DEFINITIONS, runOnboardingTurn } = require('../onboarding');

test('a question asked in the same response as a tool call reaches the owner (not just the final filler)', async (t) => {
  const responses = [
    {
      content: [
        { type: 'text', text: 'Скільки у вас постів і майстрів?' },
        { type: 'tool_use', id: 'tu1', name: 'save_business_profile', input: { business_name: 'ADEX STU', business_type: 'СТО' } },
      ],
    },
    { content: [{ type: 'text', text: 'Чекаю на відповідь.' }] },
  ];
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'test-key';
  globalThis.fetch = async () => ({ ok: true, json: async () => responses.shift() });
  t.after(() => {
    globalThis.fetch = originalFetch;
    if (originalKey === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = originalKey;
  });

  const result = await runOnboardingTurn('test-session-question', 'В мене СТО, називається ADEX STU');

  assert.match(result.replyText, /Скільки у вас постів і майстрів\?/u);
  assert.equal(result.profile.business_name, 'ADEX STU');
});

test('save_business_profile merges fields into the session profile without wiping the rest', () => {
  const session = { profile: { business_name: 'Кавʼярня "Дім"' } };
  const tools = createOnboardingTools(session);

  const result = tools.save_business_profile({ hours: 'Щодня 8:00-20:00' });

  assert.deepEqual(session.profile, {
    business_name: 'Кавʼярня "Дім"',
    hours: 'Щодня 8:00-20:00',
  });
  assert.deepEqual(result, { ok: true, saved_fields: ['hours'] });
});

test('save_business_profile tolerates being called with no fields', () => {
  const session = { profile: {} };
  const tools = createOnboardingTools(session);
  const result = tools.save_business_profile(undefined);
  assert.deepEqual(result, { ok: true, saved_fields: [] });
  assert.deepEqual(session.profile, {});
});

test('save_business_profile merges fields (jsonb) separately, without clobbering direct profile props', () => {
  const session = { profile: { business_name: 'Боксерський автомат "Удар"' } };
  const tools = createOnboardingTools(session);

  tools.save_business_profile({ business_type: 'боксерський автомат', fields: { 'Графік роботи': 'Щодня 10:00-22:00' } });
  const result = tools.save_business_profile({ fields: { 'Ціна за раунд': '50 грн' } });

  assert.deepEqual(session.profile, {
    business_name: 'Боксерський автомат "Удар"',
    business_type: 'боксерський автомат',
    fields: { 'Графік роботи': 'Щодня 10:00-22:00', 'Ціна за раунд': '50 грн' },
  });
  assert.deepEqual(result, { ok: true, saved_fields: ['Ціна за раунд'] });
});

test('save_business_profile ignores a non-object fields value instead of crashing', () => {
  const session = { profile: {} };
  const tools = createOnboardingTools(session);
  const result = tools.save_business_profile({ fields: 'not an object' });
  assert.deepEqual(result, { ok: true, saved_fields: [] });
  assert.equal(session.profile.fields, undefined);
});


test('the consultant chat has no price tool, only the quiet profile note', () => {
  assert.deepEqual(ONBOARDING_TOOL_DEFINITIONS.map((t) => t.name), ['save_business_profile']);
  const saveProfile = ONBOARDING_TOOL_DEFINITIONS.find((t) => t.name === 'save_business_profile');
  assert.deepEqual(saveProfile.input_schema.required, []);
});

test('getSessionProfile returns null for a session that was never created', () => {
  assert.equal(getSessionProfile('does-not-exist'), null);
});

test('the consultant prompt never names prices or tariffs and points to the pricing page instead', () => {
  const prompt = buildOnboardingSystemPrompt();
  assert.doesNotMatch(prompt, /\d[\d ]*\s*(грн|₴)/u);
  assert.doesNotMatch(prompt, /propose_price/u);
  assert.match(prompt, /Не називай жодних цін/u);
  assert.match(prompt, /pricing\.html/u);
});

test('the consultant prompt does not promise features StayAI lacks', () => {
  const prompt = buildOnboardingSystemPrompt();
  assert.match(prompt, /Інтеграцій з PMS, Booking\.com, CRM чи касами поки немає/u);
  assert.match(prompt, /НЕ вміє/u);
  assert.match(prompt, /save_business_profile/u);
});

test('finalized profile turns any accommodation into the hotel cabinet', () => {
  const { finalizeProfile } = require('../onboarding');
  assert.equal(finalizeProfile({ business_type: 'міні-готель' }).business_type, 'hospitality');
  assert.equal(finalizeProfile({ business_type: 'садиба', is_accommodation: true }).business_type, 'hospitality');
  assert.equal(finalizeProfile({ business_type: 'СТО', is_accommodation: false }).business_type, 'СТО');
});

test('finalized profile adds base fields and keeps the niche ones the AI made', () => {
  const { finalizeProfile } = require('../onboarding');
  const profile = finalizeProfile({ business_type: 'СТО', location: 'Львів', fields: { 'Кількість постів': '', 'Графік роботи': 'Пн-Сб 9-19' } });
  assert.equal(profile.fields['Адреса'], 'Львів');
  assert.equal(profile.fields['Графік роботи'], 'Пн-Сб 9-19');
  assert.ok('Кількість постів' in profile.fields);
  assert.ok('Способи оплати' in profile.fields);
});

test('demo never calls Sonnet or real concierge tools, caps rounds and prompt history',async(t)=>{
 const oldFetch=global.fetch,oldKey=process.env.ANTHROPIC_API_KEY;process.env.ANTHROPIC_API_KEY='mock';let requests=[];
 global.fetch=async(_url,opts)=>{
  const req=JSON.parse(opts.body);requests.push(req);
  return {ok:true,json:async()=>({content:[{type:'text',text:'Чітка відповідь'},{type:'tool_use',name:'create_booking',id:'invalid',input:{}}]})};
 };
 t.after(()=>{global.fetch=oldFetch;if(oldKey===undefined)delete process.env.ANTHROPIC_API_KEY;else process.env.ANTHROPIC_API_KEY=oldKey;});
 for(let i=0;i<8;i++) await runOnboardingTurn('demo-test-history','Повідомлення '+i);
 assert.equal(requests.length,16);
 for(const r of requests){assert.equal(r.model,'claude-haiku-5-5');assert.equal(r.max_tokens,512);assert.deepEqual(r.tools.map(x=>x.name),['save_business_profile']);assert.ok(r.messages.length<=11);}
});

test('demo bounds serialized request bytes even with maximal multibyte inputs',async(t)=>{
 const oldFetch=global.fetch,oldKey=process.env.ANTHROPIC_API_KEY;process.env.ANTHROPIC_API_KEY='mock';let requests=[];
 global.fetch=async(_url,opts)=>{
  requests.push(opts.body);return {ok:true,json:async()=>({content:[{type:'text',text:'a'.repeat(1500)}]})};
 };
 t.after(()=>{global.fetch=oldFetch;if(oldKey===undefined)delete process.env.ANTHROPIC_API_KEY;else process.env.ANTHROPIC_API_KEY=oldKey;});
 for(let i=0;i<5;i++) await runOnboardingTurn('demo-stress-history','😀'.repeat(1000));
 assert.equal(requests.length,5);
 for(const body of requests) assert.ok(Buffer.byteLength(body)<=24*1024);
 assert.equal(JSON.parse(requests.at(-1)).messages.at(-1).content,'😀'.repeat(1000));
});
