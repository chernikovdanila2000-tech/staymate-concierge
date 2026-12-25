const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeBusinessType,
  buildFields,
  suggestBusinessSetup,
  looksLikeAccommodation,
} = require('../business-profile');

test('every kind of accommodation becomes the hotel cabinet', () => {
  for (const type of ['готель', 'Міні-готель', 'хостел', 'апартаменти', 'квартири подобово', 'база відпочинку', 'Glamping', 'гостьовий будинок', 'котеджі', 'hotel']) {
    assert.equal(normalizeBusinessType({ businessType: type }), 'hospitality', type);
  }
});

test('non-accommodation businesses keep their own type', () => {
  assert.equal(normalizeBusinessType({ businessType: 'СТО' }), 'СТО');
  assert.equal(normalizeBusinessType({ businessType: 'салон краси' }), 'салон краси');
  assert.equal(normalizeBusinessType({ businessType: '' }), 'generic');
  assert.equal(normalizeBusinessType({}), 'generic');
});

test('an explicit flag from the AI wins over keywords', () => {
  assert.equal(normalizeBusinessType({ businessType: 'садиба', isAccommodation: true }), 'hospitality');
  // A restaurant inside a hotel is still a restaurant when the AI says so.
  assert.equal(normalizeBusinessType({ businessType: 'ресторан при готелі', isAccommodation: false }), 'ресторан при готелі');
});

test('the description alone can reveal accommodation', () => {
  assert.equal(normalizeBusinessType({ businessType: 'Panorama', description: 'здаємо 5 апартаментів подобово' }), 'hospitality');
  assert.equal(looksLikeAccommodation('ремонт авто, 3 пости'), false);
});

test('base fields come first, filled with what the owner already wrote', () => {
  const fields = buildFields(['Кількість постів', 'Майстри'], { description: 'СТО, 3 пости', address: 'Київ, вул. Січова 1' });
  const labels = Object.keys(fields);
  assert.deepEqual(labels.slice(0, 7), ['Про бізнес', 'Адреса', 'Графік роботи', 'Контакти', 'Послуги та ціни', 'Як записатися або замовити', 'Способи оплати']);
  assert.deepEqual(labels.slice(7), ['Кількість постів', 'Майстри']);
  assert.equal(fields['Про бізнес'], 'СТО, 3 пости');
  assert.equal(fields['Адреса'], 'Київ, вул. Січова 1');
  assert.equal(fields['Майстри'], '');
});

test('duplicate niche fields are dropped and existing values kept', () => {
  const fields = buildFields(['графік роботи', 'Майстри'], {
    existing: { 'Майстри': 'Іван, Петро', 'Своє поле': 'так' },
  });
  assert.equal(Object.keys(fields).filter((k) => k.toLowerCase() === 'графік роботи').length, 1);
  assert.equal(fields['Майстри'], 'Іван, Петро');
  assert.equal(fields['Своє поле'], 'так');
});

test('english cabinet gets english base fields', () => {
  const fields = buildFields([], { lang: 'en', description: 'Car repair shop' });
  assert.equal(fields['About the business'], 'Car repair shop');
  assert.ok('Opening hours' in fields);
});

function fakeClaude(input, { ok = true } = {}) {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    calls.push(JSON.parse(opts.body));
    return {
      ok,
      status: ok ? 200 : 500,
      text: async () => 'boom',
      json: async () => ({ content: [{ type: 'tool_use', name: 'set_business_setup', input }] }),
    };
  };
  return { fetchImpl, calls };
}

test('AI answer becomes a generic cabinet with niche fields for a car service', async () => {
  const { fetchImpl, calls } = fakeClaude({ is_accommodation: false, business_type: 'СТО', niche_fields: ['Кількість постів', 'Марки авто', 'Гарантія'] });
  const result = await suggestBusinessSetup({ name: 'Мотор', description: 'СТО на 3 пости' }, { fetchImpl, apiKey: 'k' });
  assert.equal(result.source, 'ai');
  assert.equal(result.businessType, 'СТО');
  assert.ok('Марки авто' in result.fields);
  assert.equal(result.fields['Про бізнес'], 'СТО на 3 пости');
  assert.equal(calls[0].tool_choice.name, 'set_business_setup');
});

test('AI answer for apartments becomes the hotel cabinet', async () => {
  const { fetchImpl } = fakeClaude({ is_accommodation: true, business_type: 'апартаменти', niche_fields: [] });
  const result = await suggestBusinessSetup({ name: 'Panorama', description: '6 квартир подобово' }, { fetchImpl, apiKey: 'k' });
  assert.equal(result.businessType, 'hospitality');
});

test('falls back to keywords and base fields when the AI fails', async () => {
  const { fetchImpl } = fakeClaude({}, { ok: false });
  const garage = await suggestBusinessSetup({ name: 'Мотор', description: 'ремонт авто' }, { fetchImpl, apiKey: 'k' });
  assert.equal(garage.source, 'fallback');
  assert.equal(garage.businessType, 'generic');
  assert.equal(garage.fields['Про бізнес'], 'ремонт авто');

  const hostel = await suggestBusinessSetup({ name: 'Хостел Львів', description: '20 ліжок' }, { fetchImpl: null, apiKey: '' });
  assert.equal(hostel.businessType, 'hospitality');
});
