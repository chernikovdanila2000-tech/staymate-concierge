/* ============================================================
   StayAI — визначення типу бізнесу й полів кабінету з короткого
   опису власника ("СТО на 3 пости, 2 майстри" -> загальний кабінет
   з полями під СТО; "міні-готель на 8 номерів" -> готельний кабінет
   з номерами й бронюваннями).

   Готельний кабінет вмикається лише при business_type === 'hospitality'
   (cabinet/index.html, tools.js, claude-client.js), тому все
   проживання тут зводиться саме до цього значення — інакше готель,
   що описав себе як "міні-готель", отримав би кабінет без номерів.
   ============================================================ */

const ANTHROPIC_API_URL = 'https://api.anthropic.com/v1/messages';
const MODEL = 'claude-sonnet-5';

const HOSPITALITY = 'hospitality';
const GENERIC = 'generic';

// Слова, з яких видно, що бізнес — проживання гостей. Перевіряються
// як запасний варіант, коли ШІ недоступний або не виставив прапорець.
const ACCOMMODATION_PATTERNS = [
  /готел/i, /отел/i, /гостиниц/i, /hotel/i, /хостел/i, /hostel/i,
  /апартамент/i, /apartment/i, /апарт-/i, /подобов/i, /посуточ/i,
  /гостьов\S*\s+будин/i, /гостев\S*\s+дом/i, /guest\s*house/i,
  /база\s+відпочинку/i, /база\s+отдыха/i, /глемпінг/i, /глэмпинг/i, /glamping/i,
  /котедж/i, /коттедж/i, /cottage/i, /садиб/i, /усадьб/i, /мотел/i, /motel/i,
  /санатор/i, /пансіонат/i, /пансионат/i, /\bb&b\b/i, /bed\s*and\s*breakfast/i,
  /вілл[аи]\b/i, /вилл[аы]\b/i, /\bvilla/i, /хатинк/i, /шале/i, /chalet/i,
];

const BASE_FIELDS = {
  uk: ['Про бізнес', 'Адреса', 'Графік роботи', 'Контакти', 'Послуги та ціни', 'Як записатися або замовити', 'Способи оплати'],
  en: ['About the business', 'Address', 'Opening hours', 'Contacts', 'Services and prices', 'How to book or order', 'Payment methods'],
};

function looksLikeAccommodation(...texts) {
  const joined = texts.filter(Boolean).join(' ');
  return ACCOMMODATION_PATTERNS.some((re) => re.test(joined));
}

/**
 * Зводить тип бізнесу до значення, яке розуміє решта системи:
 * 'hospitality' для будь-якого проживання, інакше — коротка назва
 * бізнесу як є (або 'generic', якщо її немає).
 */
function normalizeBusinessType({ businessType, isAccommodation, description } = {}) {
  if (isAccommodation === true) return HOSPITALITY;
  const type = String(businessType || '').trim();
  if (type === HOSPITALITY) return HOSPITALITY;
  if (isAccommodation !== false && looksLikeAccommodation(type, description)) return HOSPITALITY;
  return type ? type.slice(0, 80) : GENERIC;
}

function baseFieldLabels(lang) {
  return BASE_FIELDS[lang === 'en' ? 'en' : 'uk'];
}

/**
 * Базові поля (є в кожного бізнесу) + поля під нішу, без дублікатів.
 * "Про бізнес" і "Адреса" одразу заповнюються тим, що власник уже
 * написав, щоб бот мав що відповідати ще до того, як власник заповнить
 * решту.
 */
function buildFields(nicheLabels, { description, address, lang, existing } = {}) {
  const [aboutLabel, addressLabel] = baseFieldLabels(lang);
  const fields = {};
  const seen = new Set();
  const add = (label, value) => {
    const clean = String(label || '').trim().slice(0, 60);
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    fields[clean] = value == null ? '' : String(value);
  };

  for (const label of baseFieldLabels(lang)) {
    let value = '';
    if (label === aboutLabel) value = String(description || '').trim();
    if (label === addressLabel) value = String(address || '').trim();
    add(label, value);
  }
  for (const label of Array.isArray(nicheLabels) ? nicheLabels : []) add(label, '');

  // Значення, які вже були збережені (напр. з AI-розмови), не стираємо.
  if (existing && typeof existing === 'object') {
    for (const [label, value] of Object.entries(existing)) {
      const match = Object.keys(fields).find((k) => k.toLowerCase() === String(label).trim().toLowerCase());
      if (match) {
        if (value && !fields[match]) fields[match] = String(value);
      } else {
        add(label, value);
      }
    }
  }
  return fields;
}

const SETUP_TOOL = {
  name: 'set_business_setup',
  description: 'Зберегти тип бізнесу і список полів для його кабінету.',
  input_schema: {
    type: 'object',
    properties: {
      is_accommodation: {
        type: 'boolean',
        description: 'true, якщо бізнес здає житло гостям: готель, міні-готель, хостел, апартаменти, квартири подобово, гостьовий будинок, база відпочинку, глемпінг, котеджі, санаторій. Інакше false.',
      },
      business_type: {
        type: 'string',
        description: 'Коротка категорія бізнесу мовою власника, 1-3 слова, напр. "СТО", "салон краси", "стоматологія".',
      },
      niche_fields: {
        type: 'array',
        items: { type: 'string' },
        description: '4-7 назв полів, потрібних саме цьому бізнесу, щоб ШІ-асистент міг відповідати клієнтам (напр. для СТО: "Кількість постів", "Майстри", "Марки авто", "Тривалість робіт", "Гарантія"). Без базових полів: про бізнес, адреса, графік роботи, контакти, послуги та ціни, як записатися, способи оплати — вони додаються автоматично.',
      },
    },
    required: ['is_accommodation', 'business_type', 'niche_fields'],
  },
};

function buildSetupPrompt({ name, description, lang }) {
  const language = lang === 'en' ? 'англійською' : 'тією мовою, якою написаний опис (українська за замовчуванням)';
  return `Власник бізнесу підключає ШІ-асистента, який відповідатиме його клієнтам у месенджерах.
Назва бізнесу: ${name || '(не вказано)'}
Опис від власника: ${description}

Визнач тип бізнесу і підбери поля для його кабінету через set_business_setup.
Назви полів пиши ${language}, коротко (до 4 слів), без прикладів значень.`;
}

/**
 * Питає Claude, що це за бізнес і які поля йому потрібні. Якщо ШІ
 * недоступний — повертає запасний варіант за ключовими словами з
 * базовими полями, щоб власник ніколи не застрягав на цьому кроці.
 * @returns {Promise<{ businessType: string, fields: object, source: 'ai'|'fallback' }>}
 */
async function suggestBusinessSetup({ name, description, address, lang } = {}, { fetchImpl = fetch, apiKey = process.env.ANTHROPIC_API_KEY } = {}) {
  const fallback = () => {
    const businessType = normalizeBusinessType({ businessType: '', description: `${name || ''} ${description || ''}` });
    return { businessType, fields: buildFields([], { description, address, lang }), source: 'fallback' };
  };

  if (!apiKey) return fallback();

  try {
    const response = await fetchImpl(ANTHROPIC_API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': apiKey,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: 1024,
        tools: [SETUP_TOOL],
        tool_choice: { type: 'tool', name: SETUP_TOOL.name },
        messages: [{ role: 'user', content: buildSetupPrompt({ name, description, lang }) }],
      }),
    });
    if (!response.ok) {
      console.error('[business-setup] Anthropic', response.status, (await response.text()).slice(0, 300));
      return fallback();
    }
    const data = await response.json();
    const block = (data.content || []).find((b) => b.type === 'tool_use' && b.name === SETUP_TOOL.name);
    if (!block || !block.input) return fallback();

    const input = block.input;
    const businessType = normalizeBusinessType({
      businessType: input.business_type,
      isAccommodation: input.is_accommodation,
      description: `${name || ''} ${description || ''}`,
    });
    const niche = Array.isArray(input.niche_fields) ? input.niche_fields.slice(0, 8) : [];
    return { businessType, fields: buildFields(niche, { description, address, lang }), source: 'ai' };
  } catch (error) {
    console.error('[business-setup]', error.message);
    return fallback();
  }
}

module.exports = {
  HOSPITALITY,
  GENERIC,
  looksLikeAccommodation,
  normalizeBusinessType,
  buildFields,
  baseFieldLabels,
  suggestBusinessSetup,
  SETUP_TOOL,
};
