const http = require('http');
const crypto = require('crypto');

const { runConciergeTurn } = require('./claude-client');
const {
  parseTelegramUpdate,
  downloadTelegramFile,
  sendTelegramMessage,
  setWebhook: setTelegramWebhook,
} = require('./telegram');
const {
  verifyViberSignature,
  parseViberUpdate,
  sendViberMessage,
  setViberWebhook,
} = require('./viber');
const {
  safeEqual,
  verifyMessengerSignature,
  parseMessengerEvents,
  prepareMessengerIncomingText,
  sendMessengerMessage,
  VOICE_PROCESSING_FALLBACK: MESSENGER_VOICE_PROCESSING_FALLBACK,
} = require('./messenger');
const {
  verifyInstagramSignature,
  parseInstagramEvents,
  prepareInstagramIncomingText,
  sendInstagramMessage,
} = require('./instagram');
const {
  verifyWhatsAppSignature,
  parseWhatsAppEvents,
  downloadWhatsAppMedia,
  sendWhatsAppMessage,
  VOICE_PROCESSING_FALLBACK,
} = require('./whatsapp');
const { serveLegalPage } = require('./legal-pages');
const {
  getTelegramToken,
  getViberToken,
  invalidateChannel,
} = require('./channels');
const { getHistory, saveHistory } = require('./conversations');
const { summarizeConversations, visibleMessages } = require('./conversation-view');
const { REMINDER_CHANNELS, MISSING_TABLE: REMINDERS_MISSING_TABLE, validateReminderInput, runDueReminders, createSupabaseReminderRepo } = require('./reminders');
const { isConversationTakenOver, resolveConversationEscalations } = require('./takeover');
const { MAX_AUDIO_BYTES, transcribeAudio } = require('./transcription');
const { runOnboardingTurn } = require('./onboarding');
const { MAX_TEXT_BYTES, MAX_VOICE_BYTES, MAX_VOICE_BODY_BYTES, UNAVAILABLE, validateDemoWav, admitDemo, rejectAdmission, readBoundedBody } = require('./demo-quota');
const { suggestBusinessSetup } = require('./business-profile');
const {
  verifyMonobankToken,
  fetchMonobankStatement,
  findMatchingTransaction,
} = require('./monobank');
const { verifyIpnSignature: verifyNowPaymentsIpn } = require('./nowpayments');
const {
  createSubscriptionInvoice,
  createCryptoSubscriptionInvoice,
  cancelRegularPayment,
} = require('./tools');
const {
  extractRoomsFromFile,
  markDuplicates,
  MAX_FILE_SIZE_BYTES: ROOMS_MAX_FILE_SIZE_BYTES,
} = require('./rooms-import');
const busboy = require('busboy');
const {
  encryptCredentials,
  decryptCredentials,
  encryptCredentialsPartial,
  decryptCredentialsPartial,
} = require('./channel-crypto');
const {
  verifyWhatsAppCredentials,
  verifyInstagramCredentials,
  verifyMessengerCredentials,
} = require('./meta-verify');
const {
  isValidMetaSdkRedirectUri,
  exchangeCodeForToken: exchangeMetaCodeForToken,
  exchangeEmbeddedSignupCodeForToken,
  exchangeForLongLivedToken: exchangeMetaLongLivedToken,
  listPages: listMetaPages,
  getPageInstagramAccount,
  subscribePageWebhooks,
  registerWhatsAppNumber,
  subscribeWabaWebhooks,
  listWabaPhoneNumbers,
  getPhoneMode,
} = require('./meta-oauth');
const { parseCoexistenceEvents, requestBusinessAppSync } = require('./whatsapp-coexistence');
const { createTokenMaintenanceCycle } = require('./whatsapp-token-maintenance');
const { createClient } = require('@supabase/supabase-js');

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_KEY
);

const WFP_MERCHANT_SECRET =
  process.env.WAYFORPAY_MERCHANT_SECRET ||
  'flk3409refn54t54t*FNJRET';

const API_BASE_URL =
  process.env.API_BASE_URL || 'http://localhost:3000';

const RESEND_API_KEY =
  process.env.RESEND_API_KEY || '';

const RESEND_FROM_EMAIL =
  process.env.RESEND_FROM_EMAIL ||
  'StayAI <noreply@stayai.online>';

// Бот і чат для сайтового contact-form (сторінка "Контакти") — окремий від
// ботів окремих готелів (ті зберігаються в таблиці channels per-property).
// STAYAI_SUPPORT_TELEGRAM_CHAT_ID — id чату/каналу @StayAI_support, куди
// падають звернення з сайту.
const STAYAI_SUPPORT_TELEGRAM_BOT_TOKEN =
  process.env.STAYAI_SUPPORT_TELEGRAM_BOT_TOKEN || '';

const STAYAI_SUPPORT_TELEGRAM_CHAT_ID =
  process.env.STAYAI_SUPPORT_TELEGRAM_CHAT_ID || '';

const STAYAI_SUPPORT_EMAIL =
  process.env.STAYAI_SUPPORT_EMAIL || 'stayaiproject@gmail.com';

const META_MESSENGER_PAGE_ACCESS_TOKEN =
  process.env.META_MESSENGER_PAGE_ACCESS_TOKEN || '';

const META_MESSENGER_APP_SECRET =
  process.env.META_MESSENGER_APP_SECRET || '';

const META_MESSENGER_VERIFY_TOKEN =
  process.env.META_MESSENGER_VERIFY_TOKEN || '';

const META_MESSENGER_PAGE_ID =
  process.env.META_MESSENGER_PAGE_ID || '';

const META_MESSENGER_PROPERTY_ID =
  process.env.META_MESSENGER_PROPERTY_ID || '';

const META_MESSENGER_PAGE_TO_PROPERTY_MAP =
  process.env.META_MESSENGER_PAGE_TO_PROPERTY_MAP || '';

const META_GRAPH_VERSION =
  process.env.META_GRAPH_VERSION || 'v24.0';

// Meta OAuth ("Увійти через Facebook") для самостійного підключення
// Messenger/Instagram/WhatsApp власником — App Secret той самий один на
// весь застосунок, що й для перевірки підписів вебхуків, тому свідомо не
// заводимо окрему змінну під нього.
const META_APP_ID = process.env.META_APP_ID || '';
const META_APP_SECRET = META_MESSENGER_APP_SECRET;
const META_LOGIN_CONFIG_ID_PAGES = process.env.META_LOGIN_CONFIG_ID_PAGES || '';
const META_LOGIN_CONFIG_ID_WHATSAPP = process.env.META_LOGIN_CONFIG_ID_WHATSAPP || '';
const WHATSAPP_TOKEN_CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const runWhatsAppTokenMaintenance = createTokenMaintenanceCycle({
  supabase, config: {appId:META_APP_ID, appSecret:META_APP_SECRET, graphVersion:META_GRAPH_VERSION},
});

// Короткоживучий кеш незавершених OAuth-підключень Pages/Instagram: крок 1
// (обмін коду, список сторінок) і крок 2 (власник обирає сторінку) — два
// окремі запити з паузою на вибір користувача, тому проміжний стан
// зберігається тут, а не передається токеном через браузер.
const pendingMetaConnections = new Map();
const META_PENDING_CONNECTION_TTL_MS = 10 * 60 * 1000;

function storePendingMetaConnection(propertyId, pages) {
  const pendingId = crypto.randomBytes(16).toString('hex');
  pendingMetaConnections.set(pendingId, { propertyId, pages, createdAt: Date.now() });
  setTimeout(() => pendingMetaConnections.delete(pendingId), META_PENDING_CONNECTION_TTL_MS).unref?.();
  return pendingId;
}

const PROPERTY_ID =
  process.env.PROPERTY_ID || '';

const META_INSTAGRAM_VERIFY_TOKEN =
  process.env.META_INSTAGRAM_VERIFY_TOKEN || '';

const META_INSTAGRAM_ACCESS_TOKEN =
  process.env.META_INSTAGRAM_ACCESS_TOKEN || '';

const META_INSTAGRAM_ACCOUNT_ID =
  process.env.META_INSTAGRAM_ACCOUNT_ID || '';

const META_INSTAGRAM_PROPERTY_ID =
  process.env.META_INSTAGRAM_PROPERTY_ID || '';

const META_WHATSAPP_VERIFY_TOKEN =
  process.env.META_WHATSAPP_VERIFY_TOKEN || '';

const META_WHATSAPP_ACCESS_TOKEN =
  process.env.META_WHATSAPP_ACCESS_TOKEN || '';

const META_WHATSAPP_PHONE_NUMBER_ID =
  process.env.META_WHATSAPP_PHONE_NUMBER_ID || '';

const META_WHATSAPP_PROPERTY_ID =
  process.env.META_WHATSAPP_PROPERTY_ID || '';

const PORT = process.env.PORT || 3000;

const propertyCache = new Map();
const PROPERTY_CACHE_TTL_MS = 60 * 1000;

const invalidPropertyCache = new Map();
const MESSENGER_INVALID_PROPERTY_TTL_MS = 5 * 60 * 1000;

let fallbackPropertyId = '';

let parsedMetaPagePropertyMap = {};

try {
  if (META_MESSENGER_PAGE_TO_PROPERTY_MAP) {
    const parsedMap =
      JSON.parse(META_MESSENGER_PAGE_TO_PROPERTY_MAP);

    if (
      parsedMap &&
      typeof parsedMap === 'object' &&
      !Array.isArray(parsedMap)
    ) {
      parsedMetaPagePropertyMap =
        Object.fromEntries(
          Object.entries(parsedMap).map(
            ([pageId, propertyId]) => [
              String(pageId),
              String(propertyId),
            ]
          )
        );
    }
  }
} catch (error) {
  console.error(
    '[messenger] Failed to parse page map:',
    error.message
  );
}

async function getProperty(propertyId) {
  const id = String(propertyId || '').trim();

  if (!id) return null;

  const cached = propertyCache.get(id);

  if (
    cached &&
    cached.expiresAt > Date.now()
  ) {
    return cached.data;
  }

  const { data, error } =
    await supabase
      .from('properties')
      .select(
        'property_id, hotel_name, business_type, telegram_bot_token, subscription_status, trial_ends_at, subscription_active_until'
      )
      .eq('property_id', id)
      .maybeSingle();

  if (error) {
    console.error(
      '[getProperty] Supabase error:',
      error
    );

    return null;
  }

  if (!data) return null;

  propertyCache.set(id, {
    data,
    expiresAt:
      Date.now() + PROPERTY_CACHE_TTL_MS,
  });

  return data;
}

// Once an employee has taken a conversation, new guest messages are still
// preserved in its history, but the AI must stay silent until that employee
// resolves the escalation in the cabinet.  A failed status lookup must not
// take a production channel down, so it is logged and the normal flow stays
// available.
async function isTakenOverConversation(propertyId, channel, chatId) {
  try {
    return await isConversationTakenOver({ supabase, propertyId, channel, chatId });
  } catch (error) {
    console.error('[takeover] status check failed:', error.message);
    return false;
  }
}

// While a conversation is taken over, every new guest message is recorded
// but the AI never gets a turn to reply — so consecutive messages would
// otherwise stack up as back-to-back "user" entries. The Anthropic API
// requires strictly alternating user/assistant turns, so once the
// escalation is resolved and the AI resumes, that broken history would
// make every single next call fail (or badly confuse the model). Folding
// them into one turn keeps the history valid no matter how many messages
// piled up while nobody was answering.
function appendGuestMessage(history, text) {
  const last = history[history.length - 1];
  if (last && last.role === 'user' && typeof last.content === 'string') {
    last.content += '\n' + text;
  } else {
    history.push({ role: 'user', content: text });
  }
}

/**
 * Перевіряє, що запит несе дійсний Supabase-токен власника готелю
 * propertyId (заголовок Authorization: Bearer <jwt>), а не просто довіряє
 * propertyId із тіла запиту — інакше будь-хто, хто вгадає/підгляне чужий
 * property_id, міг би читати чи змінювати дані іншого готелю через backend
 * API (на відміну від прямих запитів кабінету до Supabase, які й так
 * захищені RLS-політиками за owner_id). Повертає рядок properties або
 * кидає Error з полем .status для однакової обробки в усіх новых роутах.
 */
function hasActiveMetaReviewGrant(user, propertyId) {
  const grant = user && user.app_metadata;
  const expiresAt = Date.parse(grant && grant.meta_review_expires_at || '');
  return Boolean(
    grant &&
    typeof grant.meta_review_property_id === 'string' &&
    grant.meta_review_property_id === String(propertyId || '').trim() &&
    Number.isFinite(expiresAt) &&
    expiresAt > Date.now()
  );
}

// Лише перевірка входу (без готелю): для кроків, коли акаунт ще не
// має жодного бізнесу, напр. підбір полів кабінету при першому вході.
async function requireSignedInUser(req) {
  const authHeader = req.headers['authorization'] || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!token) {
    const err = new Error('Потрібна авторизація.');
    err.status = 401;
    throw err;
  }
  const { data: { user }, error } = await supabase.auth.getUser(token);
  if (error || !user) {
    const err = new Error('Недійсна сесія — увійдіть у кабінет ще раз.');
    err.status = 401;
    throw err;
  }
  return user;
}

async function requireOwnedProperty(req, propertyId, { allowMetaReview = false } = {}) {
  const authHeader = req.headers['authorization'] || '';
  const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
  if (!token) {
    const err = new Error('Потрібна авторизація.');
    err.status = 401;
    throw err;
  }

  const { data: { user }, error: userError } = await supabase.auth.getUser(token);
  if (userError || !user) {
    const err = new Error('Недійсна сесія — увійдіть у кабінет ще раз.');
    err.status = 401;
    throw err;
  }

  const { data: property, error: propError } = await supabase
    .from('properties')
    .select('property_id, owner_id, hotel_name')
    .eq('property_id', String(propertyId || '').trim())
    .maybeSingle();

  if (propError || !property) {
    const err = new Error('Бізнес не знайдено.');
    err.status = 404;
    throw err;
  }

  const isMetaReviewer = property.owner_id !== user.id &&
    allowMetaReview && hasActiveMetaReviewGrant(user, property.property_id);
  if (property.owner_id !== user.id && !isMetaReviewer) {
    const err = new Error('Немає доступу до цього бізнесу.');
    err.status = 403;
    throw err;
  }

  req.metaReviewAccess = Boolean(isMetaReviewer);
  return property;
}

async function resolveMessengerPropertyId(
  entryPageId
) {
  const candidates = [];

  const addCandidate = (
    source,
    propertyId
  ) => {
    if (!propertyId) return;

    const id =
      String(propertyId).trim();

    if (!id) return;

    if (
      !candidates.some(
        item => item.propertyId === id
      )
    ) {
      candidates.push({
        source,
        propertyId: id,
      });
    }
  };

  if (
    entryPageId &&
    parsedMetaPagePropertyMap[
      String(entryPageId)
    ]
  ) {
    addCandidate(
      `page:${entryPageId}`,
      parsedMetaPagePropertyMap[
        String(entryPageId)
      ]
    );
  }

  addCandidate(
    'META_MESSENGER_PROPERTY_ID',
    META_MESSENGER_PROPERTY_ID
  );

  addCandidate(
    'PROPERTY_ID',
    PROPERTY_ID
  );

  for (const candidate of candidates) {
    const {
      propertyId,
      source,
    } = candidate;

    const invalidUntil =
      invalidPropertyCache.get(propertyId);

    if (
      invalidUntil &&
      invalidUntil > Date.now()
    ) {
      continue;
    }

    const property =
      await getProperty(propertyId);

    if (property) {
      return propertyId;
    }

    invalidPropertyCache.set(
      propertyId,
      Date.now() +
        MESSENGER_INVALID_PROPERTY_TTL_MS
    );

    console.error(
      `[messenger] Property "${propertyId}" from ${source} not found`
    );
  }

  if (
    fallbackPropertyId &&
    await getProperty(fallbackPropertyId)
  ) {
    return fallbackPropertyId;
  }

  const result =
    await supabase
      .from('properties')
      .select('property_id')
      .order('created_at', {
        ascending: true,
      })
      .limit(2);

  if (
    !result.error &&
    Array.isArray(result.data) &&
    result.data.length === 1
  ) {
    fallbackPropertyId =
      String(
        result.data[0].property_id || ''
      );

    return fallbackPropertyId;
  }

  if (
    !result.error &&
    Array.isArray(result.data) &&
    result.data.length > 0
  ) {
    fallbackPropertyId =
      String(
        result.data[0].property_id || ''
      );

    return fallbackPropertyId;
  }

  return '';
}

async function resolveInstagramConnection(
  instagramAccountId
) {
  const accountId =
    String(instagramAccountId || '').trim();

  if (!accountId) return null;

  const { data, error } =
    await supabase
      .from('channels')
      .select(
        'property_id, credentials, connected'
      )
      .eq(
        'channel_type',
        'instagram'
      )
      .eq(
        'connected',
        true
      )
      .contains(
        'credentials',
        {
          instagram_account_id:
            accountId,
        }
      )
      .limit(1)
      .maybeSingle();

  if (error) {
    console.error(
      '[instagram] Channel lookup error:',
      error
    );
  }

  if (data && data.credentials) {
    data.credentials = decryptCredentialsPartial(data.credentials, 'access_token');
  }

  if (
    data &&
    data.credentials &&
    data.credentials.access_token
  ) {
    let propertyId =
      String(data.property_id || '').trim();

    if (
      !propertyId ||
      !(await getProperty(propertyId))
    ) {
      propertyId =
        await resolveMessengerPropertyId('');
    }

    if (!propertyId) {
      return null;
    }

    return {
      propertyId,

      accessToken:
        String(
          data.credentials.access_token
        ),

      instagramAccountId:
        accountId,
    };
  }

  if (
    META_INSTAGRAM_ACCESS_TOKEN &&
    META_INSTAGRAM_ACCOUNT_ID &&
    String(
      META_INSTAGRAM_ACCOUNT_ID
    ) === accountId
  ) {
    let propertyId =
      String(
        META_INSTAGRAM_PROPERTY_ID ||
        META_MESSENGER_PROPERTY_ID ||
        PROPERTY_ID ||
        ''
      ).trim();

    if (
      !propertyId ||
      !(await getProperty(propertyId))
    ) {
      console.log(
        '[instagram] Configured property not found, using property fallback:',
        propertyId
      );

      propertyId =
        await resolveMessengerPropertyId('');
    }

    if (!propertyId) {
      console.error(
        '[instagram] No valid property resolved'
      );

      return null;
    }

    console.log(
      '[instagram] Resolved property:',
      propertyId
    );

    return {
      propertyId,

      accessToken:
        META_INSTAGRAM_ACCESS_TOKEN,

      instagramAccountId:
        accountId,
    };
  }

  return null;
}

async function resolveWhatsAppConnection(phoneNumberId) {
  const id = String(phoneNumberId || '').trim();
  if (!id) return null;

  const { data, error } = await supabase
    .from('channels')
    .select('property_id, credentials, connected')
    .eq('channel_type', 'whatsapp')
    .contains('credentials', { phone_number_id: id })
    .limit(2)
    .maybeSingle();
  if (error) {
    console.error('[whatsapp] Channel lookup failed or phone is assigned ambiguously');
    return null;
  }
  if (data) {
    // Never fall back to another business when a tenant channel is disabled,
    // has unreadable credentials, or is missing its token.
    if (!data.connected || !data.credentials) return null;
    const credentials = decryptCredentialsPartial(data.credentials, 'access_token');
    const propertyId = String(data.property_id || '').trim();
    if (!credentials?.access_token || !propertyId || !(await getProperty(propertyId))) return null;
    return {propertyId, accessToken: String(credentials.access_token), phoneNumberId:id};
  }

  // Legacy single-tenant configuration may be used only with an explicit
  // property AND matching phone ID. Never infer a hotel from other channels.
  if (META_WHATSAPP_ACCESS_TOKEN && META_WHATSAPP_PHONE_NUMBER_ID &&
      String(META_WHATSAPP_PHONE_NUMBER_ID) === id && META_WHATSAPP_PROPERTY_ID) {
    const propertyId = String(META_WHATSAPP_PROPERTY_ID).trim();
    if (!propertyId || !(await getProperty(propertyId))) return null;
    return {propertyId, accessToken:META_WHATSAPP_ACCESS_TOKEN, phoneNumberId:id};
  }
  return null;
}

/**
 * Per-tenant пошук Facebook Page Access Token за page_id (Блок 4) — той
 * самий патерн, що й resolveInstagramConnection/resolveWhatsAppConnection.
 * Раніше Messenger надсилав відповіді ЛИШЕ через один спільний
 * META_MESSENGER_PAGE_ACCESS_TOKEN незалежно від того, якому готелю
 * належить сторінка — це працювало тільки для одного готелю одразу.
 */
async function resolveMessengerConnection(pageId) {
  const id = String(pageId || '').trim();
  if (!id) return null;

  const { data, error } = await supabase
    .from('channels')
    .select('property_id, credentials, connected')
    .eq('channel_type', 'messenger')
    .eq('connected', true)
    .contains('credentials', { page_id: id })
    .limit(1)
    .maybeSingle();
  if (error) {
    console.error('[messenger] Channel lookup error:', error);
  }

  if (data && data.credentials) {
    data.credentials = decryptCredentialsPartial(data.credentials, 'access_token');
  }

  if (data && data.credentials && data.credentials.access_token) {
    let propertyId = String(data.property_id || '').trim();
    if (!propertyId || !(await getProperty(propertyId))) {
      propertyId = await resolveMessengerPropertyId(id);
    }
    if (!propertyId) return null;
    return { propertyId, accessToken: String(data.credentials.access_token), pageId: id };
  }

  // Резерв: старий однотенантний шлях через env vars (лишається робочим,
  // поки хоча б один готель підключений тільки так).
  if (META_MESSENGER_PAGE_ACCESS_TOKEN) {
    const propertyId = await resolveMessengerPropertyId(id);
    if (!propertyId) return null;
    return { propertyId, accessToken: META_MESSENGER_PAGE_ACCESS_TOKEN, pageId: id };
  }

  return null;
}

// Names of customers who wrote to the bot, so the owner can tell who is who
// in the cabinet. Best-effort: never blocks or breaks a reply.
let chatContactsUnavailable = false;
function rememberChatContact(propertyId, channel, chatId, name) {
  const clean = String(name || '').trim().slice(0, 120);
  if (!clean || chatContactsUnavailable || !propertyId || chatId == null) return;
  supabase
    .from('chat_contacts')
    .upsert({ property_id: propertyId, channel, chat_id: String(chatId), name: clean, updated_at: new Date().toISOString() },
      { onConflict: 'property_id,channel,chat_id' })
    .then(({ error }) => {
      if (error && error.code === REMINDERS_MISSING_TABLE) chatContactsUnavailable = true;
      else if (error) console.error('[chat_contacts] save failed:', error.code || 'DATABASE_ERROR');
    }, () => {});
}

const REMINDER_CHECK_INTERVAL_MS = 60 * 1000;
let remindersUnavailableLogged = false;
async function runReminderChecks() {
  try {
    const results = await runDueReminders({
      repo: createSupabaseReminderRepo(supabase),
      send: (propertyId, channel, chatId, text) => sendReplyThroughChannel(propertyId, channel, chatId, text),
      canSend: async (propertyId) => {
        const property = await getProperty(propertyId);
        return Boolean(property && computeAccess(property).allowed);
      },
      onSent: async (reminder) => {
        const history = await getHistory(reminder.property_id, reminder.channel, reminder.chat_id);
        history.push({ role: 'assistant', content: reminder.text, from_owner: true, reminder: true });
        await saveHistory(reminder.property_id, reminder.channel, reminder.chat_id, history);
      },
    });
    if (results.length) console.log('[reminders] processed:', results.map((r) => r.status).join(','));
  } catch (error) {
    if (error && error.code === REMINDERS_MISSING_TABLE) {
      if (!remindersUnavailableLogged) console.warn('[reminders] table missing — run reminders-migration.sql in Supabase');
      remindersUnavailableLogged = true;
      return;
    }
    console.error('[reminders] check failed:', error?.code || error?.message || 'UNEXPECTED_ERROR');
  }
}

/**
 * Надсилає повідомлення гостю назад через той самий канал, яким власник
 * готелю зайшов у розмову з кабінету (розділ "Ескалації"). На відміну від
 * resolveInstagramConnection/resolveWhatsAppConnection/resolveMessengerConnection
 * вище (які шукають властивість ЗА зовнішнім account/phone/page id — вхідний
 * вебхук), тут property_id вже відомий (власник автентифікований і працює у
 * своєму кабінеті), тому шукаємо канал напряму за property_id + channel_type.
 */
async function sendReplyThroughChannel(propertyId, channel, chatId, text) {
  if (channel === 'telegram') {
    const property = await getProperty(propertyId);
    const botToken = await getTelegramToken(propertyId, property);
    if (!botToken) throw new Error('Telegram не підключено для цього бізнесу.');
    return sendTelegramMessage(botToken, chatId, text);
  }

  if (channel === 'viber') {
    const botToken = await getViberToken(propertyId);
    if (!botToken) throw new Error('Viber не підключено для цього бізнесу.');
    return sendViberMessage(botToken, chatId, text);
  }

  if (channel === 'whatsapp') {
    const { data, error } = await supabase
      .from('channels')
      .select('credentials, connected')
      .eq('property_id', propertyId)
      .eq('channel_type', 'whatsapp')
      .maybeSingle();
    if (error) throw new Error('Не вдалося завантажити WhatsApp канал.');
    let accessToken = null;
    let phoneNumberId = null;
    if (data && data.connected && data.credentials) {
      const creds = decryptCredentialsPartial(data.credentials, 'access_token');
      accessToken = creds.access_token || null;
      phoneNumberId = creds.phone_number_id || null;
    } else if (!data && META_WHATSAPP_PROPERTY_ID &&
        String(propertyId) === String(META_WHATSAPP_PROPERTY_ID).trim()) {
      accessToken = META_WHATSAPP_ACCESS_TOKEN || null;
      phoneNumberId = META_WHATSAPP_PHONE_NUMBER_ID || null;
    }
    if (!accessToken || !phoneNumberId) throw new Error('WhatsApp не підключено для цього бізнесу.');
    return sendWhatsAppMessage(accessToken, phoneNumberId, chatId, text, META_GRAPH_VERSION);
  }

  if (channel === 'instagram') {
    const { data } = await supabase
      .from('channels')
      .select('credentials, connected')
      .eq('property_id', propertyId)
      .eq('channel_type', 'instagram')
      .maybeSingle();
    let accessToken = null;
    let instagramAccountId = null;
    if (data && data.connected && data.credentials) {
      const creds = decryptCredentialsPartial(data.credentials, 'access_token');
      accessToken = creds.access_token || null;
      instagramAccountId = creds.instagram_account_id || null;
    }
    if (!accessToken) {
      accessToken = META_INSTAGRAM_ACCESS_TOKEN || null;
      instagramAccountId = META_INSTAGRAM_ACCOUNT_ID || null;
    }
    if (!accessToken) throw new Error('Instagram не підключено для цього бізнесу.');
    return sendInstagramMessage(accessToken, instagramAccountId, chatId, text, META_GRAPH_VERSION);
  }

  if (channel === 'messenger') {
    const { data } = await supabase
      .from('channels')
      .select('credentials, connected')
      .eq('property_id', propertyId)
      .eq('channel_type', 'messenger')
      .maybeSingle();
    let accessToken = null;
    if (data && data.connected && data.credentials) {
      const creds = decryptCredentialsPartial(data.credentials, 'access_token');
      accessToken = creds.access_token || null;
    }
    if (!accessToken) {
      accessToken = META_MESSENGER_PAGE_ACCESS_TOKEN || null;
    }
    if (!accessToken) throw new Error('Messenger не підключено для цього бізнесу.');
    return sendMessengerMessage(accessToken, chatId, text, META_GRAPH_VERSION);
  }

  if (channel === 'website') {
    // Немає push-API до гостя (лише HTTP-запит/відповідь) — "надсилання"
    // тут означає лише дописати повідомлення в conversations (робить
    // виклик нижче, у /api/escalations/reply). Віджет сам підхоплює нове
    // повідомлення через періодичний GET /api/website-chat/:propertyId/:sessionId,
    // поки в гостя відкрита вкладка з сайтом готелю.
    return { ok: true };
  }

  if (channel === 'test') {
    // Внутрішній dev-чат (/chat) — немає жодного віджету чи клієнта, який
    // міг би підхопити відповідь пізніше.
    throw new Error('Цей канал не підтримує відповідь із кабінету.');
  }

  throw new Error('Невідомий канал: ' + channel);
}

function computeAccess(property) {
  const now = new Date();

  if (
    property.subscription_status ===
    'active'
  ) {
    if (
      !property.subscription_active_until ||
      new Date(
        property.subscription_active_until
      ) > now
    ) {
      return {
        allowed: true,
      };
    }

    return {
      allowed: false,
    };
  }

  if (
    property.trial_ends_at &&
    new Date(
      property.trial_ends_at
    ) > now
  ) {
    return {
      allowed: true,
    };
  }

  return {
    allowed: false,
  };
}

const PAUSED_MESSAGE =
  'Вибачте, наразі цей чат тимчасово недоступний. Будь ласка, зверніться до готелю напряму або спробуйте пізніше.';

function sendJson(
  res,
  status,
  payload,
  extraHeaders
) {
  res.writeHead(
    status,
    Object.assign(
      {
        'Content-Type':
          'application/json; charset=utf-8',
      },
      extraHeaders || {}
    )
  );

  res.end(
    JSON.stringify(payload)
  );
}

function readBody(req) {
  return new Promise(
    (resolve, reject) => {
      let body = '';

      req.on(
        'data',
        chunk => {
          body += chunk;
        }
      );

      req.on(
        'end',
        () => resolve(body)
      );

      req.on(
        'error',
        reject
      );
    }
  );
}

async function sendSignInNotification(
  email
) {
  if (
    !RESEND_API_KEY ||
    !email
  ) {
    return;
  }

  const html = `
<div style="font-family:Arial,sans-serif;max-width:480px;margin:0 auto;padding:32px 24px;color:#17181b">
  <h2>StayAI</h2>
  <h3>Новий вхід в акаунт</h3>
  <p>Хтось щойно увійшов у ваш акаунт StayAI (${email}).</p>
  <p>Якщо це були ви — нічого робити не потрібно. Якщо ні — негайно змініть пароль.</p>
</div>`;

  try {
    const response =
      await fetch(
        'https://api.resend.com/emails',
        {
          method: 'POST',

          headers: {
            Authorization:
              `Bearer ${RESEND_API_KEY}`,

            'Content-Type':
              'application/json',
          },

          body:
            JSON.stringify({
              from:
                RESEND_FROM_EMAIL,

              to: [email],

              subject:
                'Новий вхід в акаунт — StayAI',

              html,
            }),
        }
      );

    if (!response.ok) {
      console.error(
        '[signin-email]',
        response.status,
        await response.text()
      );
    }
  } catch (error) {
    console.error(
      '[signin-email]',
      error.message
    );
  }
}

// Звернення з форми на сторінці "Контакти" сайту — надсилаємо в Telegram
// @StayAI_support (основний канал, за замовчуванням) і, якщо налаштовано
// Resend, дублюємо на пошту stayaiproject@gmail.com. Обидва канали
// best-effort і незалежні один від одного: збій одного не має блокувати
// інший чи ламати відповідь для гостя, який просто хоче написати нам.
async function sendContactFormNotification(name, email, message) {
  const result = { telegramSent: false, emailSent: false };

  if (STAYAI_SUPPORT_TELEGRAM_BOT_TOKEN && STAYAI_SUPPORT_TELEGRAM_CHAT_ID) {
    try {
      const text = `📩 Нове звернення з сайту StayAI\n\nІм'я: ${name}\nEmail: ${email}\n\n${message}`;
      await sendTelegramMessage(STAYAI_SUPPORT_TELEGRAM_BOT_TOKEN, STAYAI_SUPPORT_TELEGRAM_CHAT_ID, text);
      result.telegramSent = true;
    } catch (error) {
      console.error('[contact-form][telegram]', error.message);
    }
  }

  if (RESEND_API_KEY) {
    try {
      const html = `
<div style="font-family:Arial,sans-serif;max-width:480px;margin:0 auto;padding:32px 24px;color:#17181b">
  <h2>StayAI — нове звернення з сайту</h2>
  <p><b>Ім'я:</b> ${name}</p>
  <p><b>Email:</b> ${email}</p>
  <p><b>Повідомлення:</b></p>
  <p style="white-space:pre-wrap">${message}</p>
</div>`;
      const response = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${RESEND_API_KEY}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: RESEND_FROM_EMAIL,
          to: [STAYAI_SUPPORT_EMAIL],
          reply_to: email,
          subject: `Нове звернення з сайту — ${name}`,
          html,
        }),
      });
      if (response.ok) {
        result.emailSent = true;
      } else {
        console.error('[contact-form][email]', response.status, await response.text());
      }
    } catch (error) {
      console.error('[contact-form][email]', error.message);
    }
  }

  return result;
}

function wfpAcceptResponse(
  orderReference
) {
  const time =
    Math.floor(
      Date.now() / 1000
    );

  const signature =
    crypto
      .createHmac(
        'md5',
        WFP_MERCHANT_SECRET
      )
      .update(
        `${orderReference};accept;${time}`
      )
      .digest('hex');

  return {
    orderReference,
    status: 'accept',
    time,
    signature,
  };
}

const server =
  http.createServer(
    (req, res) => {
      const requestUrl =
        new URL(
          req.url,
          'http://localhost'
        );

      if (
        req.method === 'GET' &&
        serveLegalPage(
          requestUrl.pathname,
          res
        )
      ) {
        return;
      }

      // =========================
      // MESSENGER VERIFY
      // =========================

      if (
        requestUrl.pathname ===
          '/webhook/messenger' &&
        req.method === 'GET'
      ) {
        const mode =
          requestUrl.searchParams.get(
            'hub.mode'
          );

        const token =
          requestUrl.searchParams.get(
            'hub.verify_token'
          );

        const challenge =
          requestUrl.searchParams.get(
            'hub.challenge'
          );

        if (
          mode === 'subscribe' &&
          challenge &&
          safeEqual(
            token,
            META_MESSENGER_VERIFY_TOKEN
          )
        ) {
          res.writeHead(
            200,
            {
              'Content-Type':
                'text/plain; charset=utf-8',
            }
          );

          return res.end(
            challenge
          );
        }

        return sendJson(
          res,
          403,
          {
            error:
              'Webhook verification failed.',
          }
        );
      }

      // =========================
      // MESSENGER MESSAGE
      // =========================

      if (
        requestUrl.pathname ===
          '/webhook/messenger' &&
        req.method === 'POST'
      ) {
        readBody(req)
          .then(rawBody => {
            if (
              !verifyMessengerSignature(
                rawBody,
                req.headers[
                  'x-hub-signature-256'
                ],
                META_MESSENGER_APP_SECRET
              )
            ) {
              return sendJson(
                res,
                401,
                {
                  error:
                    'Invalid webhook signature.',
                }
              );
            }

            let payload;

            try {
              payload =
                JSON.parse(
                  rawBody || '{}'
                );
            } catch {
              return sendJson(
                res,
                400,
                {
                  error:
                    'Invalid JSON.',
                }
              );
            }

            // Без expectedPageId — payload може містити повідомлення для
            // кількох готелів одразу (кожен зі своєю Facebook-сторінкою),
            // тому кожна подія несе власний pageId і роутиться окремо
            // нижче через resolveMessengerConnection (Блок 4: multi-tenant).
            const events =
              parseMessengerEvents(payload);

            sendJson(
              res,
              200,
              {
                ok: true,
              }
            );

            setImmediate(
              async () => {
                for (
                  const event of events
                ) {
                  try {
                    const connection =
                      await resolveMessengerConnection(
                        event.pageId
                      );

                    if (!connection) {
                      console.error(
                        '[messenger] No channel connected for page',
                        event.pageId
                      );
                      continue;
                    }

                    const property =
                      await getProperty(
                        connection.propertyId
                      );

                    if (!property) continue;

                    let incomingText;
                    try {
                      incomingText = await prepareMessengerIncomingText({
                        event,
                        accessToken: connection.accessToken,
                      });
                      if (event.audio) console.log('[messenger] Voice transcribed');
                    } catch (error) {
                      // A temporary Meta media URL or transcription outage
                      // must not leave the guest with apparent silence.
                      console.error('[messenger] Voice processing failed:', {
                        code: error.code || 'VOICE_PROCESSING_ERROR',
                        ...(error.providerStatus ? { providerStatus: error.providerStatus } : {}),
                        ...(error.providerReason ? { providerReason: error.providerReason } : {}),
                      });
                      await sendMessengerMessage(
                        connection.accessToken,
                        event.senderId,
                        MESSENGER_VOICE_PROCESSING_FALLBACK,
                        META_GRAPH_VERSION
                      );
                      continue;
                    }
                    if (!incomingText) continue;

                    const history =
                      await getHistory(
                        connection.propertyId,
                        'messenger',
                        event.senderId
                      );

                    appendGuestMessage(history, incomingText);

                    if (await isTakenOverConversation(connection.propertyId, 'messenger', event.senderId)) {
                      await saveHistory(connection.propertyId, 'messenger', event.senderId, history);
                      continue;
                    }

                    const {
                      replyText,
                      updatedHistory,
                    } =
                      await runConciergeTurn(
                        history,
                        {
                          propertyId: connection.propertyId,
                          propertyName:
                            property.hotel_name,
                          businessType: property.business_type,
                          channel: 'messenger',
                          chatId: event.senderId,
                        }
                      );

                    await saveHistory(
                      connection.propertyId,
                      'messenger',
                      event.senderId,
                      updatedHistory
                    );

                    await sendMessengerMessage(
                      connection.accessToken,
                      event.senderId,
                      replyText,
                      META_GRAPH_VERSION
                    );
                  } catch (error) {
                    console.error(
                      '[messenger]',
                      error.message
                    );
                  }
                }
              }
            );
          })
          .catch(
            error =>
              sendJson(
                res,
                500,
                {
                  error:
                    error.message,
                }
              )
          );

        return;
      }

      // =========================
      // INSTAGRAM VERIFY
      // =========================

      if (
        requestUrl.pathname ===
          '/webhook/instagram' &&
        req.method === 'GET'
      ) {
        const mode =
          requestUrl.searchParams.get(
            'hub.mode'
          );

        const token =
          requestUrl.searchParams.get(
            'hub.verify_token'
          );

        const challenge =
          requestUrl.searchParams.get(
            'hub.challenge'
          );

        if (
          mode === 'subscribe' &&
          challenge &&
          safeEqual(
            token,
            META_INSTAGRAM_VERIFY_TOKEN
          )
        ) {
          res.writeHead(
            200,
            {
              'Content-Type':
                'text/plain; charset=utf-8',
            }
          );

          return res.end(
            challenge
          );
        }

        return sendJson(
          res,
          403,
          {
            error:
              'Instagram webhook verification failed.',
          }
        );
      }

      // =========================
      // INSTAGRAM MESSAGE
      // =========================

      if (
        requestUrl.pathname ===
          '/webhook/instagram' &&
        req.method === 'POST'
      ) {
        readBody(req)
          .then(rawBody => {
            if (
              !verifyInstagramSignature(
                rawBody,
                req.headers[
                  'x-hub-signature-256'
                ],
                META_MESSENGER_APP_SECRET
              )
            ) {
              return sendJson(
                res,
                401,
                {
                  error:
                    'Invalid Instagram signature.',
                }
              );
            }

            let payload;

            try {
              payload =
                JSON.parse(
                  rawBody || '{}'
                );
            } catch {
              return sendJson(
                res,
                400,
                {
                  error:
                    'Invalid JSON.',
                }
              );
            }

            const events =
              parseInstagramEvents(
                payload
              );

            console.log(
              '[instagram] PARSED:',
              {
                eventsCount:
                  events.length,
                accountIds: [
                  ...new Set(
                    events.map(
                      event => event.accountId
                    )
                  ),
                ],
              }
            );

            sendJson(
              res,
              200,
              {
                ok: true,
              }
            );

            if (events.length === 0) {
              console.error(
                '[instagram] Nothing to process:',
                {
                  eventsCount:
                    events.length,
                }
              );

              return;
            }

            setImmediate(
              async () => {
                try {
                  for (const event of events) {
                    try {
                      const connection =
                        await resolveInstagramConnection(
                          event.accountId
                        );

                      if (!connection) {
                        console.error(
                          '[instagram] No connected channel for account'
                        );
                        continue;
                      }

                      const property =
                        await getProperty(
                          connection.propertyId
                        );

                      if (!property) {
                        console.error(
                          '[instagram] Resolved property was not found'
                        );
                        continue;
                      }

                      const access = computeAccess(property);

                      console.log(
                        '[instagram] EVENT START:',
                        {
                          senderId:
                            event.senderId,
                          accountId: event.accountId,
                        }
                      );

                      if (
                        !access.allowed
                      ) {
                        console.log(
                          '[instagram] BEFORE PAUSED SEND'
                        );

                        await sendInstagramMessage(
                          connection.accessToken,
                          connection.instagramAccountId,
                          event.senderId,
                          PAUSED_MESSAGE,
                          META_GRAPH_VERSION
                        );

                        console.log(
                          '[instagram] AFTER PAUSED SEND'
                        );

                        continue;
                      }

                      console.log(
                        '[instagram] BEFORE HISTORY'
                      );

                      let incomingText;
                      try {
                        incomingText = await prepareInstagramIncomingText({
                          event,
                          accessToken: connection.accessToken,
                          graphVersion: META_GRAPH_VERSION,
                        });
                        if (event.audio) console.log('[instagram] Voice transcribed');
                      } catch (error) {
                        // Do not leave a guest without feedback when Meta's
                        // short-lived media URL or transcription fails.
                        console.error('[instagram] Voice processing failed:', {
                          code: error.code || 'VOICE_PROCESSING_ERROR',
                          ...(error.providerStatus ? { providerStatus: error.providerStatus } : {}),
                          ...(error.providerReason ? { providerReason: error.providerReason } : {}),
                        });
                        await sendInstagramMessage(
                          connection.accessToken,
                          connection.instagramAccountId,
                          event.senderId,
                          VOICE_PROCESSING_FALLBACK,
                          META_GRAPH_VERSION
                        );
                        continue;
                      }

                      if (!incomingText) continue;

                      const history =
                        await getHistory(
                          connection.propertyId,
                          'instagram',
                          event.senderId
                        );

                      console.log(
                        '[instagram] HISTORY LOADED:',
                        {
                          length:
                            Array.isArray(
                              history
                            )
                              ? history.length
                              : null,
                        }
                      );

                      appendGuestMessage(history, incomingText);

                      if (await isTakenOverConversation(connection.propertyId, 'instagram', event.senderId)) {
                        await saveHistory(connection.propertyId, 'instagram', event.senderId, history);
                        continue;
                      }

                      console.log(
                        '[instagram] BEFORE AI'
                      );

                      const {
                        replyText,
                        updatedHistory,
                      } =
                        await runConciergeTurn(
                          history,
                          {
                            propertyId:
                              connection.propertyId,

                            propertyName:
                              property.hotel_name,

                            businessType:
                              property.business_type,

                            channel:
                              'instagram',

                            chatId:
                              event.senderId,
                          }
                        );

                      console.log(
                        '[instagram] AFTER AI:',
                        {
                          replyLength:
                            String(
                              replyText || ''
                            ).length,

                          historyLength:
                            Array.isArray(
                              updatedHistory
                            )
                              ? updatedHistory.length
                              : null,
                        }
                      );

                      console.log(
                        '[instagram] BEFORE SAVE HISTORY'
                      );

                      await saveHistory(
                        connection.propertyId,
                        'instagram',
                        event.senderId,
                        updatedHistory
                      );

                      console.log(
                        '[instagram] AFTER SAVE HISTORY'
                      );

                      console.log(
                        '[instagram] BEFORE SEND'
                      );

                      await sendInstagramMessage(
                        connection.accessToken,
                        connection.instagramAccountId,
                        event.senderId,
                        replyText,
                        META_GRAPH_VERSION
                      );

                      console.log(
                        '[instagram] AFTER SEND'
                      );
                    } catch (
                      error
                    ) {
                      console.error(
                        '[instagram] EVENT ERROR:',
                        error &&
                        error.stack
                          ? error.stack
                          : error
                      );
                    }
                  }
                } catch (error) {
                  console.error(
                    '[instagram] PROCESS ERROR:',
                    error &&
                    error.stack
                      ? error.stack
                      : error
                  );
                }
              }
            );
          })
          .catch(
            error => {
              console.error(
                '[instagram] WEBHOOK ERROR:',
                error &&
                error.stack
                  ? error.stack
                  : error
              );

              return sendJson(
                res,
                500,
                {
                  error:
                    error.message,
                }
              );
            }
          );

        return;
      }

      // =========================
      // WHATSAPP VERIFY
      // =========================

      if (
        requestUrl.pathname === '/webhook/whatsapp' &&
        req.method === 'GET'
      ) {
        const mode = requestUrl.searchParams.get('hub.mode');
        const token = requestUrl.searchParams.get('hub.verify_token');
        const challenge = requestUrl.searchParams.get('hub.challenge');

        if (mode === 'subscribe' && challenge &&
            META_WHATSAPP_VERIFY_TOKEN &&
            safeEqual(token, META_WHATSAPP_VERIFY_TOKEN)) {
          res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8' });
          return res.end(challenge);
        }

        return sendJson(res, 403, { error: 'WhatsApp webhook verification failed.' });
      }

      // =========================
      // WHATSAPP MESSAGE
      // =========================
      if (
        requestUrl.pathname === '/webhook/whatsapp' &&
        req.method === 'POST'
      ) {
        readBody(req).then(rawBody => {
          if (!verifyWhatsAppSignature(
            rawBody,
            req.headers['x-hub-signature-256'],
            META_MESSENGER_APP_SECRET
          )) {
            console.warn('[whatsapp] Rejected webhook with invalid signature');
            return sendJson(res, 401, { error: 'Invalid WhatsApp signature.' });
          }

          let payload;
          try {
            payload = JSON.parse(rawBody || '{}');
          } catch {
            return sendJson(res, 400, { error: 'Invalid JSON.' });
          }

           const events = parseWhatsAppEvents(payload);
           const mirrorEvents = parseCoexistenceEvents(payload);
           console.log('[whatsapp] Webhook received:', {
             messageEvents: events.length, mirrorEvents: mirrorEvents.length,
           });
           sendJson(res, 200, { ok: true });
           if (events.length === 0 && mirrorEvents.length === 0) return;

           setImmediate(async () => {
             for (const item of mirrorEvents) {
               try {
                 const connection = await resolveWhatsAppConnection(item.phoneNumberId);
                 if (!connection) continue;
                 if (item.kind === 'message') {
                   const { error } = await supabase
                     .from('whatsapp_coexistence_messages')
                     .upsert({
                       property_id: connection.propertyId, phone_number_id: item.phoneNumberId,
                       message_id: item.messageId, chat_id: item.chatId,
                       direction: item.direction, message_type: item.messageType,
                       body: item.text, source: item.source, sent_at: item.sentAt,
                     }, {onConflict:'property_id,phone_number_id,message_id', ignoreDuplicates:true});
                   if (error) throw error;
                 } else if (item.kind === 'contact') {
                   const { error } = await supabase
                     .from('whatsapp_coexistence_contacts')
                     .upsert({
                       property_id: connection.propertyId, phone_number_id: item.phoneNumberId,
                       contact_id: item.contactId, contact_name: item.contactName,
                       action: item.action, updated_at:new Date().toISOString(),
                     }, {onConflict:'property_id,phone_number_id,contact_id'});
                   if (error) throw error;
                 } else if (item.kind === 'history_status') {
                   const { error } = await supabase.from('whatsapp_coexistence_sync')
                     .upsert({
                       property_id: connection.propertyId, phone_number_id: item.phoneNumberId,
                       sync_type:'history', status:item.status,
                       updated_at:new Date().toISOString(),
                     }, {onConflict:'property_id,phone_number_id,sync_type'});
                   if (error) throw error;
                 }
               } catch(error) {
                 console.error('[whatsapp] Coexistence sync event error:', error.message);
               }
             }

            for (const event of events) {
              try {
                const connection = await resolveWhatsAppConnection(event.phoneNumberId);
                if (!connection) {
                  console.error('[whatsapp] No channel for phone number id');
                  continue;
                }
                const property = await getProperty(connection.propertyId);
                if (!property) {
                  console.error('[whatsapp] Property not found');
                  continue;
                }

                const access = computeAccess(property);
                if (!access.allowed) {
                  await sendWhatsAppMessage(
                    connection.accessToken,
                    connection.phoneNumberId,
                    event.senderId,
                    PAUSED_MESSAGE,
                    META_GRAPH_VERSION
                  );
                  continue;
                }

                let incomingText = event.text;
                if (event.audio) {
                  console.log('[whatsapp] Voice received');
                  try {
                    const media = await downloadWhatsAppMedia(
                      connection.accessToken,
                      event.audio.mediaId,
                      connection.phoneNumberId,
                      META_GRAPH_VERSION
                    );
                    if (media.audio.length > MAX_AUDIO_BYTES || (media.fileSize && media.fileSize > MAX_AUDIO_BYTES)) {
                      await sendWhatsAppMessage(
                        connection.accessToken,
                        connection.phoneNumberId,
                        event.senderId,
                        'Голосове повідомлення занадто велике. Надішліть, будь ласка, коротше.',
                        META_GRAPH_VERSION
                      );
                      continue;
                    }
                    incomingText = await transcribeAudio({
                      audio: media.audio,
                      mediaType: media.mediaType || event.audio.mediaType,
                      filename: 'whatsapp-voice.ogg',
                    });
                    console.log('[whatsapp] Voice transcribed');
                  } catch (error) {
                    // The webhook was accepted, but a temporary media or
                    // transcription failure must not look like silence to a guest.
                    console.error('[whatsapp] Voice processing failed:', {
                      code: (error && error.code) || 'VOICE_PROCESSING_ERROR',
                      ...(error && error.providerStatus ? { providerStatus: error.providerStatus } : {}),
                      ...(error && error.providerReason ? { providerReason: error.providerReason } : {}),
                    });
                    await sendWhatsAppMessage(
                      connection.accessToken,
                      connection.phoneNumberId,
                      event.senderId,
                      VOICE_PROCESSING_FALLBACK,
                      META_GRAPH_VERSION
                    );
                    continue;
                  }
                }
                if (!incomingText) continue;

                const history = await getHistory(
                  connection.propertyId,
                  'whatsapp',
                  event.senderId
                );
                appendGuestMessage(history, incomingText);

                if (await isTakenOverConversation(connection.propertyId, 'whatsapp', event.senderId)) {
                  await saveHistory(connection.propertyId, 'whatsapp', event.senderId, history);
                  continue;
                }

                const { replyText, updatedHistory } = await runConciergeTurn(
                  history,
                  { propertyId: connection.propertyId, propertyName: property.hotel_name, businessType: property.business_type, channel: 'whatsapp', chatId: event.senderId }
                );

                await saveHistory(
                  connection.propertyId,
                  'whatsapp',
                  event.senderId,
                  updatedHistory
                );

                await sendWhatsAppMessage(
                  connection.accessToken,
                  connection.phoneNumberId,
                  event.senderId,
                  replyText,
                  META_GRAPH_VERSION
                );
                console.log('[whatsapp] Reply sent');
              } catch (error) {
                console.error('[whatsapp] EVENT ERROR:', error && error.stack ? error.stack : error);
              }
            }
          });
        }).catch(error => {
          console.error('[whatsapp] WEBHOOK ERROR:', error && error.stack ? error.stack : error);
          if (!res.headersSent) sendJson(res, 500, { error: error.message });
        });

        return;
      }

      // =========================
      // ONBOARDING (AI-інтерв'ю для нового бізнесу — ще без акаунту)
      // =========================

      if (req.method === 'POST' && req.url === '/api/onboarding-chat') {
        const corsHeaders = { 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'no-store' };
        readBoundedBody(req, MAX_TEXT_BYTES).then(async (body) => {
          let parsed;
          try { parsed = JSON.parse(body.toString('utf8')); }
          catch { return sendJson(res, 400, { error: 'Некоректний JSON.' }, corsHeaders); }
          if (!parsed || typeof parsed !== 'object' || typeof parsed.message !== 'string'
              || !parsed.message.trim() || parsed.message.length > 2000 || typeof parsed.sessionId !== 'string') {
            return sendJson(res, 400, { error: 'Потрібне коректне повідомлення до 2000 символів та sessionId.' }, corsHeaders);
          }
          const admitted = await admitDemo({ req, visitorId:parsed.visitorId, sessionId:parsed.sessionId, kind:'text', supabase });
          if (admitted.status !== 200) return rejectAdmission(res,sendJson,corsHeaders,admitted);
          const { replyText, profile } = await runOnboardingTurn(admitted.sessionKey, parsed.message.trim());
          return sendJson(res, 200, { reply:replyText, profile, remaining:admitted.remaining,voiceRemaining:admitted.voiceRemaining }, corsHeaders);
        }).catch(error => {
          console.error('[onboarding-chat] Request failed');
          if (!res.headersSent) sendJson(res,error.status || 503,{error:error.status===413?'Повідомлення занадто довге.':UNAVAILABLE},corsHeaders);
        });
        return;
      }

      // =========================
      // ПІДБІР ТИПУ БІЗНЕСУ Й ПОЛІВ КАБІНЕТУ (перший вхід, форма
      // "Опишіть свій бізнес" у cabinet/index.html)
      // =========================

      if (req.method === 'POST' && req.url === '/api/business-setup/suggest') {
        const corsHeaders = { 'Access-Control-Allow-Origin': '*' };

        readBody(req).then(async (body) => {
          let parsed;
          try {
            parsed = JSON.parse(body || '{}');
          } catch {
            return sendJson(res, 400, { error: 'Некоректний JSON.' }, corsHeaders);
          }

          try {
            await requireSignedInUser(req);
          } catch (error) {
            return sendJson(res, error.status || 401, { error: error.message }, corsHeaders);
          }

          const name = String(parsed.name || '').trim().slice(0, 120);
          const description = String(parsed.description || '').trim();
          const address = String(parsed.address || '').trim().slice(0, 200);
          const lang = parsed.lang === 'en' ? 'en' : 'uk';
          if (!description) {
            return sendJson(res, 400, { error: 'Опишіть свій бізнес.' }, corsHeaders);
          }
          if (description.length > 1500) {
            return sendJson(res, 400, { error: 'Опис занадто довгий.' }, corsHeaders);
          }

          const setup = await suggestBusinessSetup({ name, description, address, lang });
          return sendJson(res, 200, setup, corsHeaders);
        });

        return;
      }

      // The old quote/profile shortcut is no longer used by the cabinet.
      // Public session IDs cannot be used to retrieve a visitor's profile.
      if (req.method === 'GET' && req.url.startsWith('/api/onboarding-profile/')) {
        return sendJson(res, 404, { error: 'Сесію не знайдено або ціну ще не запропоновано.' },
          { 'Access-Control-Allow-Origin':'*','Cache-Control':'no-store' });
      }

      if (req.method === 'POST' && req.url === '/api/onboarding-voice') {
        const corsHeaders = { 'Access-Control-Allow-Origin':'*','Cache-Control':'no-store' };
        readBoundedBody(req,MAX_VOICE_BODY_BYTES).then(body => {
          let bb;
          try {
            bb = busboy({ headers:req.headers, limits:{fileSize:MAX_VOICE_BYTES,files:1,
              fields:3,fieldSize:128,parts:5} });
          } catch {
            return sendJson(res,400,{error:'Некоректний запит завантаження аудіо.'},corsHeaders);
          }
          let mediaType='',fileChunks=[],invalid=false,sawFile=false,language,visitorId,sessionId;
          const fields = new Set();
          for(const event of ['filesLimit','fieldsLimit','partsLimit']) bb.on(event,()=>{invalid=true;});
          bb.on('field',(name,value,info)=>{
            if (fields.has(name) || info.valueTruncated || info.nameTruncated) invalid=true;
            fields.add(name);
            if(name==='language' && ['uk','ru','en'].includes(value)) language=value;
            else if(name==='visitorId') visitorId=value;
            else if(name==='sessionId') sessionId=value;
          });
          bb.on('file',(name,stream,info)=>{
            if(name!=='audio'||sawFile) invalid=true;
            sawFile=true;
            mediaType=info?.mimeType||'';
            stream.on('data',chunk=>fileChunks.push(chunk));
            stream.on('limit',()=>{invalid=true;});
          });
          bb.on('error',()=>{
            if(!res.headersSent) sendJson(res,400,{error:'Не вдалося прочитати аудіо.'},corsHeaders);
          });
          bb.on('close',async()=>{
            if(res.headersSent) return;
            try {
              if(invalid) return sendJson(res,413,{error:'Аудіо завелике або формат запиту некоректний (максимум 1 МБ).'},corsHeaders);
              const audio=Buffer.concat(fileChunks);
              const durationSeconds=validateDemoWav(audio);
              if(!sawFile||durationSeconds===null) {
                return sendJson(res,400,{error:'Потрібен аудіозапис до 30 секунд. Оновіть сторінку демочату і спробуйте знову.'},corsHeaders);
              }
              const admitted=await admitDemo({req,visitorId,sessionId,kind:'voice',supabase});
              if(admitted.status!==200) return rejectAdmission(res,sendJson,corsHeaders,admitted);
              // A demo-only multilingual hint keeps recognition on the spoken language,
              // independent of the browser locale. An explicit user choice takes priority.
              const text=await transcribeAudio({audio,mediaType:'audio/wav',filename:'onboarding-voice.wav',language,durationSeconds,demo:true});
              return sendJson(res,200,{text,remaining:admitted.remaining,voiceRemaining:admitted.voiceRemaining},corsHeaders);
            } catch {
              console.error('[onboarding-voice] Processing failed');
              if(!res.headersSent) sendJson(res,503,{error:UNAVAILABLE},corsHeaders);
            }
          });
          bb.end(body);
        }).catch(error=>{
          if(!res.headersSent) sendJson(res,error.status||400,{error:'Аудіо завелике або не вдалося його прочитати (максимум 1 МБ).'},corsHeaders);
        });
        return;
      }

      // =========================
      // CORS
      // =========================

      if (
        req.method === 'OPTIONS' &&
        req.url.startsWith(
          '/webhook/website/'
        )
      ) {
        res.writeHead(
          204,
          {
            'Access-Control-Allow-Origin':
              '*',

            'Access-Control-Allow-Methods':
              'POST, OPTIONS',

            'Access-Control-Allow-Headers':
              'Content-Type',
          }
        );

        return res.end();
      }

      if (
        req.method === 'OPTIONS' &&
        [
          '/api/create-subscription-invoice',
          '/api/create-subscription-invoice-crypto',
          '/api/connect-channel',
          '/api/connect-meta-pages',
          '/api/connect-meta-finalize',
          '/api/connect-whatsapp-embedded',
          '/api/notify-signin',
          '/api/create-trial-invoice',
          '/api/cancel-auto-renew',
          '/api/rooms/parse-upload',
          '/api/disconnect-channel',
          '/api/contact',
          '/api/escalations/reply',
          '/api/escalations/status',
          '/api/onboarding-chat',
          '/api/onboarding-voice',
          '/api/business-setup/suggest',
        ].includes(req.url)
      ) {
        res.writeHead(
          204,
          {
            'Access-Control-Allow-Origin':
              '*',

            'Access-Control-Allow-Methods':
              'POST, OPTIONS',

            'Access-Control-Allow-Headers':
              'Content-Type, Authorization',
          }
        );

        return res.end();
      }

      // A time-limited Meta reviewer may inspect only the test property's
      // non-secret details and channel statuses. Never return credentials,
      // guest data, payment data, or any channel management capability.
      if (req.method === 'OPTIONS' && requestUrl.pathname === '/api/meta-review/bootstrap') {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, OPTIONS',
          'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        });
        return res.end();
      }

      if (req.method === 'GET' && requestUrl.pathname === '/api/meta-review/bootstrap') {
        const cors = { 'Access-Control-Allow-Origin': '*' };
        (async () => {
          const propertyId = requestUrl.searchParams.get('propertyId');
          if (!propertyId) return sendJson(res, 400, { error: 'Missing propertyId.' }, cors);
          try {
            await requireOwnedProperty(req, propertyId, { allowMetaReview: true });
          } catch (authError) {
            return sendJson(res, authError.status || 401, { error: authError.message }, cors);
          }

          const [propertyResult, channelsResult] = await Promise.all([
            supabase.from('properties')
              .select('property_id, hotel_name, address, business_type, subscription_status, trial_ends_at, subscription_active_until, subscription_plan, auto_renew, webhook_connected')
              .eq('property_id', propertyId).maybeSingle(),
            supabase.from('channels')
              .select('channel_type, connected, status')
              .eq('property_id', propertyId)
              .in('channel_type', ['instagram', 'messenger']),
          ]);
          if (propertyResult.error || !propertyResult.data || channelsResult.error) {
            return sendJson(res, 500, { error: 'Unable to load the Meta review demo.' }, cors);
          }
          return sendJson(res, 200, {
            property: propertyResult.data,
            channels: channelsResult.data || [],
            reviewOnly: Boolean(req.metaReviewAccess),
          }, cors);
        })().catch(error => {
          console.error('[meta-review] bootstrap failed:', error?.code || 'UNEXPECTED_ERROR');
          if (!res.headersSent) sendJson(res, 500, { error: 'Unable to load the Meta review demo.' }, cors);
        });
        return;
      }

      // Escalation owner read APIs: use the same authenticated owner check
      // as /api/escalations/reply. Never return another business's tickets.
      if (req.method === 'OPTIONS' && ['/api/escalations', '/api/escalations/history'].includes(requestUrl.pathname)) {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, OPTIONS',
          'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        });
        return res.end();
      }

      if (req.method === 'GET' && ['/api/escalations', '/api/escalations/history'].includes(requestUrl.pathname)) {
        const cors = { 'Access-Control-Allow-Origin': '*' };
        (async () => {
          const propertyId = requestUrl.searchParams.get('propertyId');
          if (!propertyId) return sendJson(res, 400, { error: 'Потрібен propertyId.' }, cors);
          try {
            await requireOwnedProperty(req, propertyId, { allowMetaReview: true });
          } catch (authError) {
            return sendJson(res, authError.status || 401, { error: authError.message }, cors);
          }

          if (requestUrl.pathname === '/api/escalations') {
            let query = supabase
              .from('escalations')
              .select('*')
              .eq('property_id', propertyId);
            if (req.metaReviewAccess) query = query.in('channel', ['instagram', 'messenger']);
            const { data, error } = await query.order('created_at', { ascending: false });
            if (error) {
              console.error('[escalations] list failed:', error.code || 'DATABASE_ERROR');
              return sendJson(res, 500, { error: 'Не вдалося завантажити ескалації.' }, cors);
            }
            return sendJson(res, 200, { escalations: data || [] }, cors);
          }

          const escalationId = requestUrl.searchParams.get('escalationId');
          if (!escalationId) return sendJson(res, 400, { error: 'Потрібен escalationId.' }, cors);
          const { data: escalation, error } = await supabase
            .from('escalations')
            .select('id, channel, chat_id')
            .eq('property_id', propertyId)
            .eq('id', escalationId)
            .maybeSingle();
          if (error || !escalation) return sendJson(res, 404, { error: 'Ескалацію не знайдено.' }, cors);
          if (req.metaReviewAccess && !['instagram', 'messenger'].includes(escalation.channel)) {
            return sendJson(res, 403, { error: 'Review access is limited to Instagram and Messenger.' }, cors);
          }
          const messages = escalation.channel && escalation.chat_id
            ? await getHistory(propertyId, escalation.channel, escalation.chat_id)
            : [];
          return sendJson(res, 200, { messages }, cors);
        })().catch(error => {
          console.error('[escalations] read failed:', error?.code || 'UNEXPECTED_ERROR');
          if (!res.headersSent) {
            sendJson(res, 500, { error: 'Не вдалося завантажити дані звернення.' }, { 'Access-Control-Allow-Origin': '*' });
          }
        });
        return;
      }

      // All of the owner's conversations with the bot, read-only. Same owner
      // check as the escalation APIs: never another business's chats, and
      // only the words people wrote (no tool calls or hidden reasoning).
      if (req.method === 'OPTIONS' && ['/api/conversations', '/api/conversations/history'].includes(requestUrl.pathname)) {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, OPTIONS',
          'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        });
        return res.end();
      }

      if (req.method === 'GET' && ['/api/conversations', '/api/conversations/history'].includes(requestUrl.pathname)) {
        const cors = { 'Access-Control-Allow-Origin': '*' };
        (async () => {
          const propertyId = requestUrl.searchParams.get('propertyId');
          if (!propertyId) return sendJson(res, 400, { error: 'Потрібен propertyId.' }, cors);
          try {
            await requireOwnedProperty(req, propertyId, { allowMetaReview: true });
          } catch (authError) {
            return sendJson(res, authError.status || 401, { error: authError.message }, cors);
          }
          const reviewChannels = ['instagram', 'messenger'];

          if (requestUrl.pathname === '/api/conversations') {
            let query = supabase
              .from('conversations')
              .select('channel, chat_id, messages, updated_at')
              .eq('property_id', propertyId);
            if (req.metaReviewAccess) query = query.in('channel', reviewChannels);
            const { data, error } = await query.order('updated_at', { ascending: false }).limit(300);
            if (error) {
              console.error('[conversations] list failed:', error.code || 'DATABASE_ERROR');
              return sendJson(res, 500, { error: 'Не вдалося завантажити переписки.' }, cors);
            }
            return sendJson(res, 200, { conversations: summarizeConversations(data) }, cors);
          }

          const channel = requestUrl.searchParams.get('channel');
          const chatId = requestUrl.searchParams.get('chatId');
          if (!channel || !chatId) return sendJson(res, 400, { error: 'Потрібні channel і chatId.' }, cors);
          if (req.metaReviewAccess && !reviewChannels.includes(channel)) {
            return sendJson(res, 403, { error: 'Review access is limited to Instagram and Messenger.' }, cors);
          }
          const { data, error } = await supabase
            .from('conversations')
            .select('messages')
            .eq('property_id', propertyId)
            .eq('channel', channel)
            .eq('chat_id', String(chatId))
            .maybeSingle();
          if (error) {
            console.error('[conversations] history failed:', error.code || 'DATABASE_ERROR');
            return sendJson(res, 500, { error: 'Не вдалося завантажити переписку.' }, cors);
          }
          if (!data) return sendJson(res, 404, { error: 'Переписку не знайдено.' }, cors);
          return sendJson(res, 200, { messages: visibleMessages(data.messages) }, cors);
        })().catch(error => {
          console.error('[conversations] read failed:', error?.code || 'UNEXPECTED_ERROR');
          if (!res.headersSent) {
            sendJson(res, 500, { error: 'Не вдалося завантажити переписки.' }, { 'Access-Control-Allow-Origin': '*' });
          }
        });
        return;
      }

      // Reminders the owner schedules for a customer who already chats with
      // the business's Telegram/Viber bot. Same owner check as escalations.
      if (req.method === 'OPTIONS' && ['/api/reminders', '/api/reminders/cancel'].includes(requestUrl.pathname)) {
        res.writeHead(204, {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Authorization, Content-Type',
        });
        return res.end();
      }

      if (['/api/reminders', '/api/reminders/cancel'].includes(requestUrl.pathname) && ['GET', 'POST'].includes(req.method)) {
        const cors = { 'Access-Control-Allow-Origin': '*' };
        const notReady = () => sendJson(res, 503, { error: 'Нагадування ще не ввімкнено в базі. Виконайте reminders-migration.sql у Supabase.' }, cors);
        (async () => {
          let body = {};
          if (req.method === 'POST') {
            try { body = JSON.parse((await readBody(req)) || '{}'); } catch { return sendJson(res, 400, { error: 'Некоректний JSON.' }, cors); }
          }
          const propertyId = String((req.method === 'GET' ? requestUrl.searchParams.get('propertyId') : body.propertyId) || '').trim();
          if (!propertyId) return sendJson(res, 400, { error: 'Потрібен propertyId.' }, cors);
          try {
            await requireOwnedProperty(req, propertyId);
          } catch (authError) {
            return sendJson(res, authError.status || 401, { error: authError.message }, cors);
          }

          if (req.method === 'GET' && requestUrl.pathname === '/api/reminders') {
            const [remindersResult, convResult, contactsResult] = await Promise.all([
              supabase.from('reminders').select('id, channel, chat_id, text, send_at, status, sent_at, error, created_at')
                .eq('property_id', propertyId).order('send_at', { ascending: false }).limit(200),
              supabase.from('conversations').select('channel, chat_id, messages, updated_at')
                .eq('property_id', propertyId).in('channel', REMINDER_CHANNELS).order('updated_at', { ascending: false }).limit(300),
              supabase.from('chat_contacts').select('channel, chat_id, name').eq('property_id', propertyId),
            ]);
            if (remindersResult.error) {
              if (remindersResult.error.code === REMINDERS_MISSING_TABLE) return notReady();
              console.error('[reminders] list failed:', remindersResult.error.code || 'DATABASE_ERROR');
              return sendJson(res, 500, { error: 'Не вдалося завантажити нагадування.' }, cors);
            }
            const names = new Map((contactsResult.data || []).map((c) => [c.channel + ':' + c.chat_id, c.name]));
            const recipients = summarizeConversations(convResult.data || []).map((c) => ({
              channel: c.channel, chatId: c.chatId, name: names.get(c.channel + ':' + c.chatId) || null, preview: c.preview, updatedAt: c.updatedAt,
            }));
            const reminders = (remindersResult.data || []).map((r) => ({ ...r, name: names.get(r.channel + ':' + r.chat_id) || null }));
            return sendJson(res, 200, { reminders, recipients }, cors);
          }

          if (req.method === 'POST' && requestUrl.pathname === '/api/reminders') {
            const check = validateReminderInput(body);
            if (!check.ok) return sendJson(res, 400, { error: check.error }, cors);
            const { channel, chatId, text, sendAt } = check.value;
            // Only customers who already wrote to this business's bot.
            const { data: conv, error: convError } = await supabase.from('conversations').select('chat_id')
              .eq('property_id', propertyId).eq('channel', channel).eq('chat_id', chatId).maybeSingle();
            if (convError) return sendJson(res, 500, { error: 'Не вдалося перевірити клієнта.' }, cors);
            if (!conv) return sendJson(res, 400, { error: 'Цей клієнт ще не писав вашому боту, тож бот не може написати йому першим.' }, cors);
            const { data, error } = await supabase.from('reminders')
              .insert({ property_id: propertyId, channel, chat_id: chatId, text, send_at: sendAt })
              .select('id, channel, chat_id, text, send_at, status, sent_at, error, created_at').single();
            if (error) {
              if (error.code === REMINDERS_MISSING_TABLE) return notReady();
              console.error('[reminders] create failed:', error.code || 'DATABASE_ERROR');
              return sendJson(res, 500, { error: 'Не вдалося зберегти нагадування.' }, cors);
            }
            return sendJson(res, 200, { reminder: data }, cors);
          }

          if (req.method === 'POST' && requestUrl.pathname === '/api/reminders/cancel') {
            const id = String(body.id || '').trim();
            if (!id) return sendJson(res, 400, { error: 'Потрібен id.' }, cors);
            const { data, error } = await supabase.from('reminders').update({ status: 'cancelled' })
              .eq('id', id).eq('property_id', propertyId).eq('status', 'scheduled').select('id');
            if (error) {
              if (error.code === REMINDERS_MISSING_TABLE) return notReady();
              return sendJson(res, 500, { error: 'Не вдалося скасувати нагадування.' }, cors);
            }
            if (!data || !data.length) return sendJson(res, 409, { error: 'Це нагадування вже надіслано або скасовано.' }, cors);
            return sendJson(res, 200, { ok: true }, cors);
          }

          return sendJson(res, 405, { error: 'Метод не підтримується.' }, cors);
        })().catch(error => {
          console.error('[reminders] request failed:', error?.code || 'UNEXPECTED_ERROR');
          if (!res.headersSent) sendJson(res, 500, { error: 'Не вдалося обробити нагадування.' }, { 'Access-Control-Allow-Origin': '*' });
        });
        return;
      }

      // =========================
      // TEST CHAT
      // =========================

      if (
        req.method === 'POST' &&
        req.url === '/chat'
      ) {
        readBody(req).then(
          async body => {
            let parsed;

            try {
              parsed =
                JSON.parse(
                  body || '{}'
                );
            } catch {
              return sendJson(
                res,
                400,
                {
                  error:
                    'Некоректний JSON.',
                }
              );
            }

            const {
              userId,
              message,
              propertyId,
            } = parsed;

            if (
              !userId ||
              !message ||
              !propertyId
            ) {
              return sendJson(
                res,
                400,
                {
                  error:
                    'Потрібні userId, message, propertyId.',
                }
              );
            }

            // Internal tenant test console is not the public product demo.
            // Authenticate before reading any tenant state or invoking its tools.
            try { await requireOwnedProperty(req, propertyId); }
            catch(error) { return sendJson(res, error.status || 401, {error:error.message}); }

            const property =
              await getProperty(
                propertyId
              );

            if (!property) {
              return sendJson(
                res,
                404,
                {
                  error:
                    'Бізнес не знайдено.',
                }
              );
            }

            if (
              !computeAccess(
                property
              ).allowed
            ) {
              return sendJson(
                res,
                200,
                {
                  reply:
                    PAUSED_MESSAGE,
                }
              );
            }

            const history =
              await getHistory(
                propertyId,
                'test',
                userId
              );

            appendGuestMessage(history, message);

            if (await isTakenOverConversation(propertyId, 'test', userId)) {
              await saveHistory(propertyId, 'test', userId, history);
              return sendJson(res, 200, { reply: '', takenOver: true });
            }

            try {
              const {
                replyText,
                updatedHistory,
              } =
                await runConciergeTurn(
                  history,
                  {
                    propertyId,
                    propertyName:
                      property.hotel_name,
                    businessType: property.business_type,
                    channel: 'test',
                    chatId: userId,
                  }
                );

              await saveHistory(
                propertyId,
                'test',
                userId,
                updatedHistory
              );

              return sendJson(
                res,
                200,
                {
                  reply:
                    replyText,
                }
              );
            } catch (error) {
              return sendJson(
                res,
                500,
                {
                  error:
                    error.message,
                }
              );
            }
          }
        );

        return;
      }

      // =========================
      // TELEGRAM
      // =========================

      if (
        req.method === 'POST' &&
        req.url.startsWith(
          '/webhook/telegram/'
        )
      ) {
        const propertyId =
          decodeURIComponent(
            req.url.slice(
              '/webhook/telegram/'
                .length
            )
          );

        readBody(req).then(
          async body => {
            res.writeHead(
              200,
              {
                'Content-Type':
                  'application/json',
              }
            );

            res.end(
              '{"ok":true}'
            );

            let update;

            try {
              update =
                JSON.parse(
                  body || '{}'
                );
            } catch {
              return;
            }

            const parsed =
              parseTelegramUpdate(
                update
              );

            if (!parsed) return;

            const property =
              await getProperty(
                propertyId
              );

            if (!property) return;

            const botToken =
              await getTelegramToken(
                propertyId,
                property
              );

            if (!botToken) return;

            const {
              chatId,
              voice,
            } = parsed;

            rememberChatContact(propertyId, 'telegram', chatId, parsed.fromName);

            if (
              !computeAccess(
                property
              ).allowed
            ) {
              try {
                await sendTelegramMessage(
                  botToken,
                  chatId,
                  PAUSED_MESSAGE
                );
              } catch {}

              return;
            }

            let text = parsed.text;
            if (voice) {
              console.info('[telegram] voice received');
              if (voice.fileSize > MAX_AUDIO_BYTES) {
                await sendTelegramMessage(botToken, chatId, 'Голосове повідомлення занадто велике. Надішліть, будь ласка, коротше.');
                return;
              }
              try {
                const audio = await downloadTelegramFile(botToken, voice.fileId);
                if (audio.length > MAX_AUDIO_BYTES) {
                  await sendTelegramMessage(botToken, chatId, 'Голосове повідомлення занадто велике. Надішліть, будь ласка, коротше.');
                  return;
                }
                text = await transcribeAudio({
                  audio,
                  mediaType: voice.mediaType,
                  filename: 'telegram-voice.ogg',
                });
                console.info('[telegram] voice transcribed');
              } catch (error) {
                // Errors from transcription are already customer-safe.  Do
                // not log raw audio or bot credentials — providerStatus/
                // providerReason are pre-sanitized by transcribeAudio() for
                // exactly this (see transcription.js safeProviderReason()).
                console.error('[telegram voice] Voice processing failed:', {
                  code: error.code || 'VOICE_PROCESSING_ERROR',
                  ...(error.providerStatus ? { providerStatus: error.providerStatus } : {}),
                  ...(error.providerReason ? { providerReason: error.providerReason } : {}),
                });
                await sendTelegramMessage(botToken, chatId, error.message || 'Не вдалося розпізнати голосове повідомлення.');
                return;
              }
            }

            const history =
              await getHistory(
                propertyId,
                'telegram',
                chatId
              );

            appendGuestMessage(history, text);

            if (await isTakenOverConversation(propertyId, 'telegram', chatId)) {
              await saveHistory(propertyId, 'telegram', chatId, history);
              return;
            }

            try {
              const {
                replyText,
                updatedHistory,
              } =
                await runConciergeTurn(
                  history,
                  {
                    propertyId,
                    propertyName:
                      property.hotel_name,
                    businessType: property.business_type,
                    channel: 'telegram',
                    chatId,
                  }
                );

              await saveHistory(
                propertyId,
                'telegram',
                chatId,
                updatedHistory
              );

              await sendTelegramMessage(
                botToken,
                chatId,
                replyText
              );
              if (voice) console.info('[telegram] voice reply sent');
            } catch (error) {
              console.error(
                '[telegram]',
                error.message
              );
            }
          }
        ).catch(error => {
          // The webhook acknowledgement has already been sent to Telegram.
          // Keep diagnostics safe: never include message content or tokens.
          console.error('[telegram] processing failed:', error.code || 'UNEXPECTED_ERROR');
        }
        );

        return;
      }

      // =========================
      // VIBER
      // =========================

      if (
        req.method === 'POST' &&
        req.url.startsWith(
          '/webhook/viber/'
        )
      ) {
        const propertyId =
          decodeURIComponent(
            req.url.slice(
              '/webhook/viber/'
                .length
            )
          );

        readBody(req).then(
          async body => {
            // The token is persisted before set_webhook is called so Viber's
            // immediate availability callback can be authenticated too.
            const signingToken = await getViberToken(propertyId, { includePending: true });
            if (!signingToken || !verifyViberSignature(body, req.headers['x-viber-content-signature'], signingToken)) {
              return sendJson(res, 401, { error: 'Invalid Viber webhook signature.' });
            }

            res.writeHead(
              200,
              {
                'Content-Type':
                  'application/json',
              }
            );

            res.end('{}');

            let update;

            try {
              update =
                JSON.parse(
                  body || '{}'
                );
            } catch {
              return;
            }

            if (
              update.event !==
              'message'
            ) {
              return;
            }

            const parsed =
              parseViberUpdate(
                update
              );

            if (!parsed) return;

            const property =
              await getProperty(
                propertyId
              );

            if (!property) return;

            const viberToken =
              await getViberToken(
                propertyId
              );

            if (!viberToken) return;

            const {
              chatId,
              text,
            } = parsed;

            if (
              !computeAccess(
                property
              ).allowed
            ) {
              try {
                await sendViberMessage(
                  viberToken,
                  chatId,
                  PAUSED_MESSAGE,
                  property.hotel_name
                );
              } catch {}

              return;
            }

            const history =
              await getHistory(
                propertyId,
                'viber',
                chatId
              );

            appendGuestMessage(history, text);

            if (await isTakenOverConversation(propertyId, 'viber', chatId)) {
              await saveHistory(propertyId, 'viber', chatId, history);
              return;
            }

            try {
              const {
                replyText,
                updatedHistory,
              } =
                await runConciergeTurn(
                  history,
                  {
                    propertyId,
                    propertyName:
                      property.hotel_name,
                    businessType: property.business_type,
                    channel: 'viber',
                    chatId,
                  }
                );

              await saveHistory(
                propertyId,
                'viber',
                chatId,
                updatedHistory
              );

              await sendViberMessage(
                viberToken,
                chatId,
                replyText,
                property.hotel_name
              );
            } catch (error) {
              console.error(
                '[viber]',
                error.message
              );
            }
          }
        );

        return;
      }

      // =========================
      // WEBSITE
      // =========================

      if (
        req.method === 'POST' &&
        req.url.startsWith(
          '/webhook/website/'
        )
      ) {
        const propertyId =
          decodeURIComponent(
            req.url.slice(
              '/webhook/website/'
                .length
            )
          );

        const corsHeaders = {
          'Access-Control-Allow-Origin':
            '*',
        };

        readBody(req).then(
          async body => {
            let parsed;

            try {
              parsed =
                JSON.parse(
                  body || '{}'
                );
            } catch {
              return sendJson(
                res,
                400,
                {
                  error:
                    'Некоректний JSON.',
                },
                corsHeaders
              );
            }

            const {
              sessionId,
              message,
            } = parsed;

            if (
              !sessionId ||
              !message
            ) {
              return sendJson(
                res,
                400,
                {
                  error:
                    'Потрібні sessionId і message.',
                },
                corsHeaders
              );
            }

            if (
              String(message).length >
              2000
            ) {
              return sendJson(
                res,
                400,
                {
                  error:
                    'Повідомлення занадто довге.',
                },
                corsHeaders
              );
            }

            const property =
              await getProperty(
                propertyId
              );

            if (!property) {
              return sendJson(
                res,
                404,
                {
                  error:
                    'Бізнес не знайдено.',
                },
                corsHeaders
              );
            }

            if (
              !computeAccess(
                property
              ).allowed
            ) {
              return sendJson(
                res,
                200,
                {
                  reply:
                    PAUSED_MESSAGE,
                },
                corsHeaders
              );
            }

            const history =
              await getHistory(
                propertyId,
                'website',
                sessionId
              );

            appendGuestMessage(history, String(message));

            if (await isTakenOverConversation(propertyId, 'website', sessionId)) {
              await saveHistory(propertyId, 'website', sessionId, history);
              return sendJson(res, 200, {
                reply: '',
                messageCount: history.length,
                takenOver: true,
              }, corsHeaders);
            }

            try {
              const {
                replyText,
                updatedHistory,
              } =
                await runConciergeTurn(
                  history,
                  {
                    propertyId,
                    propertyName:
                      property.hotel_name,
                    businessType: property.business_type,
                    channel: 'website',
                    chatId: sessionId,
                  }
                );

              await saveHistory(
                propertyId,
                'website',
                sessionId,
                updatedHistory
              );

              return sendJson(
                res,
                200,
                {
                  reply:
                    replyText,
                  // Віджет запам'ятовує це число і зіставляє з ним подальші
                  // GET /api/website-chat/:propertyId/:sessionId — так він
                  // не показує повторно ці самі два повідомлення (гостя й
                  // бота), коли починає опитувати сервер на нові відповіді
                  // власника.
                  messageCount:
                    updatedHistory.length,
                },
                corsHeaders
              );
            } catch (error) {
              console.error(
                '[website]',
                propertyId,
                error.message,
                error.stack
              );
              return sendJson(
                res,
                500,
                {
                  error:
                    error.message,
                },
                corsHeaders
              );
            }
          }
        );

        return;
      }

      // =========================
      // WEBSITE — опитування нових повідомлень (відповідь власника з
      // кабінету, Блок "Ескалації")
      // =========================

      if (req.method === 'GET' && req.url.startsWith('/api/website-chat/')) {
        const corsHeaders = { 'Access-Control-Allow-Origin': '*' };
        const rest = req.url.slice('/api/website-chat/'.length).split('/');
        const propertyId = decodeURIComponent(rest[0] || '');
        const sessionId = decodeURIComponent(rest[1] || '');

        if (!propertyId || !sessionId) {
          return sendJson(res, 400, { error: 'Потрібні propertyId і sessionId у шляху.' }, corsHeaders);
        }

        (async () => {
          const messages = await getHistory(propertyId, 'website', sessionId);
          sendJson(res, 200, { messages }, corsHeaders);
        })();

        return;
      }

      // =========================
      // WAYFORPAY BOOKING
      // =========================

      if (
        req.method === 'POST' &&
        req.url ===
          '/webhook/wayforpay'
      ) {
        readBody(req).then(
          async rawBody => {
            let payload;

            try {
              payload =
                JSON.parse(
                  rawBody
                );
            } catch {
              res.writeHead(400);
              return res.end();
            }

            const {
              orderReference,
              transactionStatus,
            } = payload;

            if (
              orderReference &&
              transactionStatus ===
                'Approved'
            ) {
              const { error } =
                await supabase
                  .from('bookings')
                  .update({
                    status:
                      'paid',
                  })
                  .eq(
                    'booking_id',
                    orderReference
                  );

              if (error) {
                console.error(
                  '[wayforpay booking]',
                  error
                );
              }
            }

            res.writeHead(
              200,
              {
                'Content-Type':
                  'application/json',
              }
            );

            res.end(
              JSON.stringify(
                wfpAcceptResponse(
                  orderReference
                )
              )
            );
          }
        );

        return;
      }

      // =========================
      // WAYFORPAY SUBSCRIPTION
      // =========================

      if (
        req.method === 'POST' &&
        req.url ===
          '/webhook/wayforpay-subscription'
      ) {
        readBody(req).then(
          async rawBody => {
            let payload;

            try {
              payload =
                JSON.parse(
                  rawBody
                );
            } catch {
              res.writeHead(400);
              return res.end();
            }

            const {
              orderReference,
              transactionStatus,
            } = payload;

            if (
              orderReference &&
              transactionStatus ===
                'Approved'
            ) {
              const {
                data: order,
                error,
              } =
                await supabase
                  .from(
                    'subscription_orders'
                  )
                  .select(
                    'property_id, plan, is_trial_card'
                  )
                  .eq(
                    'order_id',
                    orderReference
                  )
                  .maybeSingle();

              if (
                !error &&
                order
              ) {
                await supabase
                  .from(
                    'subscription_orders'
                  )
                  .update({
                    status:
                      'paid',
                  })
                  .eq(
                    'order_id',
                    orderReference
                  );

                if (
                  order.is_trial_card
                ) {
                  const {
                    data: prop,
                  } =
                    await supabase
                      .from(
                        'properties'
                      )
                      .select(
                        'trial_ends_at'
                      )
                      .eq(
                        'property_id',
                        order.property_id
                      )
                      .maybeSingle();

                  const trialActive =
                    prop &&
                    prop.trial_ends_at &&
                    new Date(
                      prop.trial_ends_at
                    ) >
                      new Date();

                  const update = {
                    auto_renew: true,
                    last_auto_charge_failed:
                      false,
                  };

                  if (!trialActive) {
                    update.subscription_status =
                      'active';

                    update.subscription_plan =
                      order.plan;

                    update.subscription_active_until =
                      new Date(
                        Date.now() +
                          31 *
                            24 *
                            60 *
                            60 *
                            1000
                      ).toISOString();
                  }

                  await supabase
                    .from('properties')
                    .update(update)
                    .eq(
                      'property_id',
                      order.property_id
                    );
                } else {
                  await supabase
                    .from('properties')
                    .update({
                      subscription_status:
                        'active',

                      subscription_plan:
                        order.plan,

                      subscription_active_until:
                        new Date(
                          Date.now() +
                            31 *
                              24 *
                              60 *
                              60 *
                              1000
                        ).toISOString(),
                    })
                    .eq(
                      'property_id',
                      order.property_id
                    );
                }

                propertyCache.delete(
                  order.property_id
                );
              }
            }

            res.writeHead(
              200,
              {
                'Content-Type':
                  'application/json',
              }
            );

            res.end(
              JSON.stringify(
                wfpAcceptResponse(
                  orderReference
                )
              )
            );
          }
        );

        return;
      }

      // =========================
      // NOWPAYMENTS SUBSCRIPTION (crypto)
      // =========================

      if (
        req.method === 'POST' &&
        req.url === '/webhook/nowpayments-subscription'
      ) {
        readBody(req).then(async rawBody => {
          const signature = req.headers['x-nowpayments-sig'];
          const validSignature = verifyNowPaymentsIpn({
            rawBody,
            signatureHeader: signature,
            ipnSecret: process.env.NOWPAYMENTS_IPN_SECRET,
          });

          if (!validSignature) {
            res.writeHead(401);
            return res.end();
          }

          let payload;
          try {
            payload = JSON.parse(rawBody);
          } catch {
            res.writeHead(400);
            return res.end();
          }

          const { order_id: orderId, payment_status: paymentStatus } = payload;

          if (orderId && (paymentStatus === 'finished' || paymentStatus === 'confirmed')) {
            const { data: order, error } = await supabase
              .from('subscription_orders')
              .select('property_id, plan, status')
              .eq('order_id', orderId)
              .maybeSingle();

            // status check avoids double-crediting if NOWPayments resends
            // the same finished/confirmed callback (both statuses can fire
            // for one payment as it settles).
            if (!error && order && order.status !== 'paid') {
              await supabase
                .from('subscription_orders')
                .update({ status: 'paid' })
                .eq('order_id', orderId);

              await supabase
                .from('properties')
                .update({
                  subscription_status: 'active',
                  subscription_plan: order.plan,
                  subscription_active_until: new Date(
                    Date.now() + 31 * 24 * 60 * 60 * 1000
                  ).toISOString(),
                })
                .eq('property_id', order.property_id);

              propertyCache.delete(order.property_id);
            }
          }

          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true }));
        });

        return;
      }

      // =========================
      // CREATE SUBSCRIPTION
      // =========================

      if (
        req.method === 'POST' &&
        req.url ===
          '/api/create-subscription-invoice'
      ) {
        return sendJson(res, 410, { error: 'Only Monobank is supported for new payments.' }, { 'Access-Control-Allow-Origin': '*' });
        const corsHeaders = {
          'Access-Control-Allow-Origin':
            '*',
        };

        readBody(req).then(
          async body => {
            let parsed;

            try {
              parsed =
                JSON.parse(
                  body || '{}'
                );
            } catch {
              return sendJson(
                res,
                400,
                {
                  error:
                    'Некоректний JSON.',
                },
                corsHeaders
              );
            }

            const {
              propertyId,
              plan,
            } = parsed;

            if (
              !propertyId ||
              !plan
            ) {
              return sendJson(
                res,
                400,
                {
                  error:
                    'Потрібні propertyId і plan.',
                },
                corsHeaders
              );
            }

            const property =
              await getProperty(
                propertyId
              );

            if (!property) {
              return sendJson(
                res,
                404,
                {
                  error:
                    'Бізнес не знайдено.',
                },
                corsHeaders
              );
            }

            const orderId =
              'SUB' +
              Math.random()
                .toString(36)
                .slice(2, 8)
                .toUpperCase();

            try {
              // Лише фіксовані тарифи: сума завжди береться з
              // SUBSCRIPTION_PLANS на сервері, ніколи з запиту браузера
              // (раніше plan: 'custom' дозволяв підставити будь-яку суму).
              const {
                invoiceUrl,
                priceUah,
              } =
                await createSubscriptionInvoice(
                  {
                    orderId,
                    plan,
                    propertyName:
                      property.hotel_name,
                  }
                );

              const {
                error,
              } =
                await supabase
                  .from(
                    'subscription_orders'
                  )
                  .insert({
                    order_id:
                      orderId,

                    property_id:
                      propertyId,

                    plan,

                    status:
                      'pending',

                    amount_uah:
                      priceUah,
                  });

              if (error) {
                return sendJson(
                  res,
                  500,
                  {
                    error:
                      'Не вдалося створити замовлення.',
                  },
                  corsHeaders
                );
              }

              return sendJson(
                res,
                200,
                {
                  invoiceUrl,
                  orderId,
                  priceUah,
                },
                corsHeaders
              );
            } catch (error) {
              return sendJson(
                res,
                500,
                {
                  error:
                    error.message,
                },
                corsHeaders
              );
            }
          }
        );

        return;
      }

      // =========================
      // CREATE SUBSCRIPTION (crypto via NOWPayments)
      // =========================

      if (
        req.method === 'POST' &&
        req.url === '/api/create-subscription-invoice-crypto'
      ) {
        const corsHeaders = { 'Access-Control-Allow-Origin': '*' };

        readBody(req).then(async body => {
          let parsed;
          try {
            parsed = JSON.parse(body || '{}');
          } catch {
            return sendJson(res, 400, { error: 'Некоректний JSON.' }, corsHeaders);
          }

          const { propertyId, plan } = parsed;
          if (!propertyId || !plan) {
            return sendJson(res, 400, { error: 'Потрібні propertyId і plan.' }, corsHeaders);
          }

          const property = await getProperty(propertyId);
          if (!property) {
            return sendJson(res, 404, { error: 'Бізнес не знайдено.' }, corsHeaders);
          }

          const orderId = 'SUBC' + Math.random().toString(36).slice(2, 8).toUpperCase();

          try {
            const { invoiceUrl, priceUah } = await createCryptoSubscriptionInvoice({
              orderId,
              plan,
              propertyName: property.hotel_name,
            });

            const { error } = await supabase.from('subscription_orders').insert({
              order_id: orderId,
              property_id: propertyId,
              plan,
              status: 'pending',
              amount_uah: priceUah,
              payment_provider: 'nowpayments',
            });

            if (error) {
              return sendJson(res, 500, { error: 'Не вдалося створити замовлення.' }, corsHeaders);
            }

            return sendJson(res, 200, { invoiceUrl, orderId, priceUah }, corsHeaders);
          } catch (error) {
            return sendJson(res, 500, { error: error.message }, corsHeaders);
          }
        });

        return;
      }

      // =========================
      // CREATE TRIAL
      // =========================

      if (
        req.method === 'POST' &&
        req.url ===
          '/api/create-trial-invoice'
      ) {
        return sendJson(res, 410, { error: 'Only Monobank is supported for new payments.' }, { 'Access-Control-Allow-Origin': '*' });
        const corsHeaders = {
          'Access-Control-Allow-Origin':
            '*',
        };

        readBody(req).then(
          async body => {
            let parsed;

            try {
              parsed =
                JSON.parse(
                  body || '{}'
                );
            } catch {
              return sendJson(
                res,
                400,
                {
                  error:
                    'Некоректний JSON.',
                },
                corsHeaders
              );
            }

            const {
              propertyId,
              plan,
            } = parsed;

            if (
              !propertyId ||
              !plan
            ) {
              return sendJson(
                res,
                400,
                {
                  error:
                    'Потрібні propertyId і plan.',
                },
                corsHeaders
              );
            }

            const property =
              await getProperty(
                propertyId
              );

            if (
              !property ||
              !property.trial_ends_at
            ) {
              return sendJson(
                res,
                400,
                {
                  error:
                    'Немає активного trial.',
                },
                corsHeaders
              );
            }

            const orderId =
              'TRL' +
              Math.random()
                .toString(36)
                .slice(2, 8)
                .toUpperCase();

            const dateBegin =
              Math.floor(
                new Date(
                  property.trial_ends_at
                ).getTime() /
                  1000
              );

            try {
              const {
                invoiceUrl,
                priceUah,
              } =
                await createSubscriptionInvoice(
                  {
                    orderId,
                    plan,
                    propertyName:
                      property.hotel_name,

                    autoRenewDateBegin:
                      dateBegin,
                  }
                );

              const {
                error,
              } =
                await supabase
                  .from(
                    'subscription_orders'
                  )
                  .insert({
                    order_id:
                      orderId,

                    property_id:
                      propertyId,

                    plan,

                    status:
                      'pending',

                    amount_uah:
                      priceUah,

                    is_trial_card:
                      true,
                  });

              if (error) {
                return sendJson(
                  res,
                  500,
                  {
                    error:
                      'Не вдалося створити trial.',
                  },
                  corsHeaders
                );
              }

              await supabase
                .from('properties')
                .update({
                  regular_payment_reference:
                    orderId,
                })
                .eq(
                  'property_id',
                  propertyId
                );

              propertyCache.delete(
                propertyId
              );

              return sendJson(
                res,
                200,
                {
                  invoiceUrl,
                  orderId,
                  priceUah,
                },
                corsHeaders
              );
            } catch (error) {
              return sendJson(
                res,
                500,
                {
                  error:
                    error.message,
                },
                corsHeaders
              );
            }
          }
        );

        return;
      }

      // =========================
      // CANCEL AUTO RENEW
      // =========================

      if (
        req.method === 'POST' &&
        req.url ===
          '/api/cancel-auto-renew'
      ) {
        const corsHeaders = {
          'Access-Control-Allow-Origin':
            '*',
        };

        readBody(req).then(
          async body => {
            let parsed;

            try {
              parsed =
                JSON.parse(
                  body || '{}'
                );
            } catch {
              return sendJson(
                res,
                400,
                {
                  error:
                    'Некоректний JSON.',
                },
                corsHeaders
              );
            }

            const {
              propertyId,
            } = parsed;

            if (!propertyId) {
              return sendJson(
                res,
                400,
                {
                  error:
                    'Потрібен propertyId.',
                },
                corsHeaders
              );
            }

            const {
              data: property,
            } =
              await supabase
                .from('properties')
                .select(
                  'regular_payment_reference'
                )
                .eq(
                  'property_id',
                  propertyId
                )
                .maybeSingle();

            if (!property) {
              return sendJson(
                res,
                404,
                {
                  error:
                    'Бізнес не знайдено.',
                },
                corsHeaders
              );
            }

            const {
              error,
            } =
              await supabase
                .from('properties')
                .update({
                  auto_renew:
                    false,

                  subscription_cancelled_at:
                    new Date().toISOString(),
                })
                .eq(
                  'property_id',
                  propertyId
                );

            if (error) {
              return sendJson(
                res,
                500,
                {
                  error:
                    'Не вдалося скасувати.',
                },
                corsHeaders
              );
            }

            propertyCache.delete(
              propertyId
            );

            let wfpResult = {
              ok: false,
              skipped: true,
            };

            if (
              property.regular_payment_reference
            ) {
              wfpResult =
                await cancelRegularPayment(
                  property.regular_payment_reference
                );
            }

            return sendJson(
              res,
              200,
              {
                ok: true,

                wayforpayConfirmed:
                  !!wfpResult.ok,
              },
              corsHeaders
            );
          }
        );

        return;
      }

      // =========================
      // LOGIN EMAIL
      // =========================

      if (
        req.method === 'POST' &&
        req.url ===
          '/api/notify-signin'
      ) {
        const corsHeaders = {
          'Access-Control-Allow-Origin':
            '*',
        };

        readBody(req).then(
          async body => {
            let parsed;

            try {
              parsed =
                JSON.parse(
                  body || '{}'
                );
            } catch {
              return sendJson(
                res,
                400,
                {
                  error:
                    'Некоректний JSON.',
                },
                corsHeaders
              );
            }

            if (!parsed.email) {
              return sendJson(
                res,
                400,
                {
                  error:
                    'Потрібен email.',
                },
                corsHeaders
              );
            }

            sendSignInNotification(
              parsed.email
            ).catch(() => {});

            return sendJson(
              res,
              200,
              {
                ok: true,
              },
              corsHeaders
            );
          }
        );

        return;
      }

      // =========================
      // CONTACT FORM (сторінка "Контакти")
      // =========================

      if (req.method === 'POST' && req.url === '/api/contact') {
        const corsHeaders = { 'Access-Control-Allow-Origin': '*' };

        readBody(req).then(async (body) => {
          let parsed;
          try {
            parsed = JSON.parse(body || '{}');
          } catch {
            return sendJson(res, 400, { error: 'Некоректний JSON.' }, corsHeaders);
          }

          const name = String(parsed.name || '').trim().slice(0, 200);
          const email = String(parsed.email || '').trim().slice(0, 200);
          const message = String(parsed.message || '').trim().slice(0, 5000);

          if (!name || !email || !message) {
            return sendJson(res, 400, { error: "Заповніть ім'я, email і повідомлення." }, corsHeaders);
          }

          const result = await sendContactFormNotification(name, email, message);

          if (!result.telegramSent && !result.emailSent) {
            return sendJson(
              res,
              502,
              { ok: false, error: 'Не вдалося надіслати повідомлення. Напишіть нам напряму в Telegram або на пошту.' },
              corsHeaders
            );
          }

          return sendJson(res, 200, { ok: true }, corsHeaders);
        });

        return;
      }

      // =========================
      // ESCALATIONS (розділ "Ескалації" в кабінеті)
      // =========================

      if (req.method === 'POST' && req.url === '/api/escalations/reply') {
        const corsHeaders = {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        };

        readBody(req).then(async (body) => {
          let parsed;
          try {
            parsed = JSON.parse(body || '{}');
          } catch {
            return sendJson(res, 400, { error: 'Некоректний JSON.' }, corsHeaders);
          }

          const { propertyId, escalationId, message } = parsed;
          const text = String(message || '').trim();
          if (!propertyId || !escalationId || !text) {
            return sendJson(res, 400, { error: "Потрібні propertyId, escalationId, message." }, corsHeaders);
          }

          try {
            await requireOwnedProperty(req, propertyId, { allowMetaReview: true });
          } catch (authError) {
            return sendJson(res, authError.status || 401, { error: authError.message }, corsHeaders);
          }

          const { data: escalation, error: escError } = await supabase
            .from('escalations')
            .select('id, property_id, channel, chat_id')
            .eq('id', escalationId)
            .eq('property_id', propertyId)
            .maybeSingle();
          if (escError || !escalation) {
            return sendJson(res, 404, { error: 'Ескалацію не знайдено.' }, corsHeaders);
          }
          if (req.metaReviewAccess && !['instagram', 'messenger'].includes(escalation.channel)) {
            return sendJson(res, 403, { error: 'Review access is limited to Instagram and Messenger.' }, corsHeaders);
          }
          if (!escalation.channel || !escalation.chat_id) {
            return sendJson(res, 400, { error: 'У цієї ескалації немає прив\'язаного діалогу (стара ескалація без каналу).' }, corsHeaders);
          }

          try {
            await sendReplyThroughChannel(propertyId, escalation.channel, escalation.chat_id, text);
          } catch (sendError) {
            return sendJson(res, 502, { error: sendError.message }, corsHeaders);
          }

          // Дописуємо відповідь власника в ту саму розмову, щоб вона була
          // видна в історії — так само, як автоматичні відповіді бота.
          const history = await getHistory(propertyId, escalation.channel, escalation.chat_id);
          history.push({ role: 'assistant', content: text, from_owner: true });
          await saveHistory(propertyId, escalation.channel, escalation.chat_id, history);

          // A reply does NOT resolve the escalation: the manager may need
          // several messages, and only they know when the question is
          // settled. The AI resumes once they press "Позначити вирішеною"
          // (/api/escalations/status).
          return sendJson(res, 200, { ok: true }, corsHeaders);
        });

        return;
      }

      // Кнопка "Позначити вирішеним / Відкрити знову" в кабінеті. Йде через
      // бекенд (service key), а не прямим update із браузера: той мовчки
      // не змінював жодного рядка, якщо RLS-політика UPDATE не застосована,
      // і кабінет показував "вирішено", поки ШІ лишався на паузі.
      if (req.method === 'POST' && req.url === '/api/escalations/status') {
        const corsHeaders = {
          'Access-Control-Allow-Origin': '*',
          'Access-Control-Allow-Methods': 'POST, OPTIONS',
          'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        };

        readBody(req).then(async (body) => {
          let parsed;
          try {
            parsed = JSON.parse(body || '{}');
          } catch {
            return sendJson(res, 400, { error: 'Некоректний JSON.' }, corsHeaders);
          }

          const { propertyId, escalationId, status } = parsed;
          if (!propertyId || !escalationId || !['resolved', 'open'].includes(status)) {
            return sendJson(res, 400, { error: "Потрібні propertyId, escalationId і status ('resolved' або 'open')." }, corsHeaders);
          }

          try {
            await requireOwnedProperty(req, propertyId);
          } catch (authError) {
            return sendJson(res, authError.status || 401, { error: authError.message }, corsHeaders);
          }

          const { data: escalation, error: escError } = await supabase
            .from('escalations')
            .select('id, channel, chat_id')
            .eq('id', escalationId)
            .eq('property_id', propertyId)
            .maybeSingle();
          if (escError || !escalation) {
            return sendJson(res, 404, { error: 'Ескалацію не знайдено.' }, corsHeaders);
          }

          try {
            if (status === 'resolved') {
              const resolvedIds = await resolveConversationEscalations({
                supabase,
                propertyId,
                channel: escalation.channel,
                chatId: escalation.chat_id,
              });
              // Old escalations without channel/chat_id aren't matched by the
              // conversation-wide update, so close the clicked one directly.
              if (!resolvedIds.some((id) => String(id) === String(escalation.id))) {
                const { error: oneError } = await supabase
                  .from('escalations')
                  .update({ status: 'resolved', resolved_at: new Date().toISOString() })
                  .eq('id', escalation.id)
                  .eq('property_id', propertyId);
                if (oneError) throw new Error(oneError.message);
                resolvedIds.push(escalation.id);
              }
              return sendJson(res, 200, { ok: true, status, resolvedIds }, corsHeaders);
            }

            const { error: reopenError } = await supabase
              .from('escalations')
              .update({ status: 'open', resolved_at: null })
              .eq('id', escalation.id)
              .eq('property_id', propertyId);
            if (reopenError) throw new Error(reopenError.message);
            return sendJson(res, 200, { ok: true, status, resolvedIds: [] }, corsHeaders);
          } catch (statusError) {
            console.error('[escalations/status] update failed:', statusError.message);
            return sendJson(res, 500, { error: 'Не вдалося змінити статус ескалації.' }, corsHeaders);
          }
        });

        return;
      }

      // =========================
      // CONNECT TELEGRAM / VIBER
      // =========================

      if (
        req.method === 'POST' &&
        req.url ===
          '/api/connect-channel'
      ) {
        const corsHeaders = {
          'Access-Control-Allow-Origin':
            '*',
        };

        readBody(req).then(
          async body => {
            let parsed;

            try {
              parsed =
                JSON.parse(
                  body || '{}'
                );
            } catch {
              return sendJson(
                res,
                400,
                {
                  error:
                    'Некоректний JSON.',
                },
                corsHeaders
              );
            }

            const {
              propertyId,
              channelType,
              credentials,
            } = parsed;

            if (!propertyId || !channelType || !credentials) {
              return sendJson(
                res,
                400,
                { error: 'Потрібні propertyId, channelType, credentials.' },
                corsHeaders
              );
            }

            try {
              await requireOwnedProperty(req, propertyId);
            } catch (authError) {
              return sendJson(res, authError.status || 401, { error: authError.message }, corsHeaders);
            }

            // ---- Telegram / Viber: webhook свого бота реєструється прямо
            // тут, credentials.bot_token — секрет, шифрується цілим об'єктом.
            if (channelType === 'telegram' || channelType === 'viber') {
              if (!credentials.bot_token) {
                return sendJson(res, 400, { error: 'Потрібен credentials.bot_token.' }, corsHeaders);
              }

              try {
                if (channelType === 'telegram') {
                  const result = await setTelegramWebhook(
                    credentials.bot_token,
                    `${API_BASE_URL}/webhook/telegram/${propertyId}`
                  );
                  if (!result.ok) throw new Error(result.description || 'Telegram error');
                } else {
                  // Viber validates the URL immediately during set_webhook.
                  // Store an encrypted pending connection first, so that
                  // callback can be signature-checked instead of accepted
                  // blindly or rejected before the token exists locally.
                  const { error: pendingError } = await supabase
                    .from('channels')
                    .upsert(
                      {
                        property_id: propertyId,
                        channel_type: 'viber',
                        credentials: encryptCredentials(credentials),
                        connected: false,
                        status: 'connecting',
                        status_detail: null,
                      },
                      { onConflict: 'property_id,channel_type' }
                    );
                  if (pendingError) throw new Error('Не вдалося зберегти канал.');
                  invalidateChannel(propertyId, 'viber');
                  const result = await setViberWebhook(
                    credentials.bot_token,
                    `${API_BASE_URL}/webhook/viber/${propertyId}`
                  );
                  if (result.status !== 0) throw new Error(result.status_message || 'Viber error');
                }
              } catch (error) {
                return sendJson(res, 400, { error: error.message }, corsHeaders);
              }

              const { error } = await supabase
                .from('channels')
                .upsert(
                  {
                    property_id: propertyId,
                    channel_type: channelType,
                    credentials: encryptCredentials(credentials),
                    connected: true,
                    status: 'connected',
                    status_detail: null,
                    connected_at: new Date().toISOString(),
                  },
                  { onConflict: 'property_id,channel_type' }
                );

              if (error) {
                return sendJson(res, 500, { error: 'Не вдалося зберегти канал.' }, corsHeaders);
              }
              invalidateChannel(propertyId, channelType);
              return sendJson(res, 200, { ok: true, status: 'connected' }, corsHeaders);
            }

            // ---- Monobank: не канал месенджера, а джерело автоматичної
            // перевірки оплати (Фаза 5 — пряма оплата гостя готелю, без
            // мерчант-акаунта на стороні готелю). Токен перевіряється живим
            // запитом до Monobank, зберігається так само, як токени ботів
            // вище — тим самим шифруванням цілого об'єкта credentials.
            if (channelType === 'monobank') {
              if (!credentials.token) {
                return sendJson(res, 400, { error: 'Потрібен credentials.token.' }, corsHeaders);
              }
              const check = await verifyMonobankToken(credentials.token);
              if (!check.ok) {
                return sendJson(res, 400, { error: check.error || 'Не вдалося перевірити токен Monobank.' }, corsHeaders);
              }
              const { error } = await supabase
                .from('channels')
                .upsert(
                  {
                    property_id: propertyId,
                    channel_type: 'monobank',
                    credentials: encryptCredentials({ token: credentials.token }),
                    connected: true,
                    status: 'connected',
                    status_detail: check.name || null,
                    connected_at: new Date().toISOString(),
                  },
                  { onConflict: 'property_id,channel_type' }
                );
              if (error) return sendJson(res, 500, { error: 'Не вдалося зберегти канал.' }, corsHeaders);
              invalidateChannel(propertyId, 'monobank');
              return sendJson(res, 200, { ok: true, status: 'connected' }, corsHeaders);
            }

            // ---- WhatsApp / Instagram / Messenger: перевіряємо токен
            // живим запитом до Meta Graph API, а не просто зберігаємо
            // сліпо (Блок 4 — кнопка має РЕАЛЬНО підключати, не бути
            // заглушкою). access_token шифрується окремо від
            // ідентифікатора (phone_number_id/ig_account_id/page_id),
            // який лишається відкритим — за ним шукає resolve*Connection
            // при вхідному вебхуці.
            if (channelType === 'whatsapp') {
              if (!credentials.phone_number_id || !credentials.access_token) {
                return sendJson(res, 400, { error: 'Потрібні credentials.phone_number_id і credentials.access_token.' }, corsHeaders);
              }
              const check = await verifyWhatsAppCredentials(credentials.access_token, credentials.phone_number_id, META_GRAPH_VERSION);
              if (check.status === 'error') {
                return sendJson(res, 400, { error: (check.details && check.details.error && check.details.error.message) || 'Не вдалося перевірити WhatsApp Phone Number ID / токен.' }, corsHeaders);
              }
              const stored = encryptCredentialsPartial({ phone_number_id: credentials.phone_number_id, access_token: credentials.access_token }, 'access_token');
              const { error } = await supabase
                .from('channels')
                .upsert(
                  {
                    property_id: propertyId,
                    channel_type: 'whatsapp',
                    credentials: stored,
                    connected: check.status === 'connected',
                    status: check.status,
                    status_detail: check.status === 'awaiting_verification' ? 'Очікує верифікації Meta Business. Активується автоматично, щойно Meta підтвердить бізнес-акаунт.' : null,
                    connected_at: new Date().toISOString(),
                  },
                  { onConflict: 'property_id,channel_type' }
                );
              if (error) return sendJson(res, 500, { error: 'Не вдалося зберегти канал.' }, corsHeaders);
              invalidateChannel(propertyId, 'whatsapp');
              return sendJson(res, 200, { ok: true, status: check.status }, corsHeaders);
            }

            if (channelType === 'instagram') {
              if (!credentials.instagram_account_id || !credentials.access_token) {
                return sendJson(res, 400, { error: 'Потрібні credentials.instagram_account_id і credentials.access_token.' }, corsHeaders);
              }
              const check = await verifyInstagramCredentials(credentials.access_token, credentials.instagram_account_id, META_GRAPH_VERSION);
              if (check.status === 'error') {
                return sendJson(res, 400, { error: (check.details && check.details.error && check.details.error.message) || 'Не вдалося перевірити Instagram Account ID / токен.' }, corsHeaders);
              }
              const stored = encryptCredentialsPartial({ instagram_account_id: credentials.instagram_account_id, access_token: credentials.access_token }, 'access_token');
              const { error } = await supabase
                .from('channels')
                .upsert(
                  {
                    property_id: propertyId,
                    channel_type: 'instagram',
                    credentials: stored,
                    connected: check.status === 'connected',
                    status: check.status,
                    status_detail: check.status === 'awaiting_verification' ? 'Очікує верифікації Meta Business. Активується автоматично, щойно Meta підтвердить бізнес-акаунт.' : null,
                    connected_at: new Date().toISOString(),
                  },
                  { onConflict: 'property_id,channel_type' }
                );
              if (error) return sendJson(res, 500, { error: 'Не вдалося зберегти канал.' }, corsHeaders);
              invalidateChannel(propertyId, 'instagram');
              return sendJson(res, 200, { ok: true, status: check.status }, corsHeaders);
            }

            if (channelType === 'messenger') {
              if (!credentials.access_token) {
                return sendJson(res, 400, { error: 'Потрібен credentials.access_token (Page Access Token).' }, corsHeaders);
              }
              const check = await verifyMessengerCredentials(credentials.access_token, META_GRAPH_VERSION);
              if (check.status === 'error') {
                return sendJson(res, 400, { error: (check.details && check.details.error && check.details.error.message) || 'Не вдалося перевірити Page Access Token.' }, corsHeaders);
              }
              const pageId = check.details && check.details.id;
              if (check.status === 'connected' && !pageId) {
                return sendJson(res, 400, { error: 'Meta не повернула ID сторінки — перевірте токен.' }, corsHeaders);
              }
              const stored = encryptCredentialsPartial(
                { page_id: pageId || credentials.page_id || '', page_name: (check.details && check.details.name) || '', access_token: credentials.access_token },
                'access_token'
              );
              const { error } = await supabase
                .from('channels')
                .upsert(
                  {
                    property_id: propertyId,
                    channel_type: 'messenger',
                    credentials: stored,
                    connected: check.status === 'connected',
                    status: check.status,
                    status_detail: check.status === 'awaiting_verification' ? 'Очікує верифікації Meta Business. Активується автоматично, щойно Meta підтвердить бізнес-акаунт.' : null,
                    connected_at: new Date().toISOString(),
                  },
                  { onConflict: 'property_id,channel_type' }
                );
              if (error) return sendJson(res, 500, { error: 'Не вдалося зберегти канал.' }, corsHeaders);
              invalidateChannel(propertyId, 'messenger');
              return sendJson(res, 200, { ok: true, status: check.status }, corsHeaders);
            }

            return sendJson(res, 400, { error: `Невідомий тип каналу: ${channelType}.` }, corsHeaders);
          }
        );

        return;
      }

      // Публічна конфігурація для FB.init()/FB.login() у кабінеті — App ID
      // і config_id не секретні (вони видимі в будь-якому разі в мережевих
      // запитах браузера під час логіну), це просто щоб не хардкодити їх
      // окремо у фронтенд-файлі.
      if (req.method === 'GET' && req.url === '/api/meta-config') {
        return sendJson(
          res,
          200,
          {
            appId: META_APP_ID,
            graphVersion: META_GRAPH_VERSION,
            pagesConfigId: META_LOGIN_CONFIG_ID_PAGES,
            whatsappConfigId: META_LOGIN_CONFIG_ID_WHATSAPP,
          },
          { 'Access-Control-Allow-Origin': '*' }
        );
      }

      // =========================
      // CONNECT VIA META OAUTH (Messenger + Instagram)
      // =========================

      // Крок 1: власник пройшов FB.login() у браузері, передає нам code.
      // Міняємо його на User Access Token, дивимось, якими сторінками він
      // керує, і повертаємо список для вибору — без жодного токена в
      // браузер, вони лишаються лише в pendingMetaConnections на сервері.
      if (req.method === 'POST' && req.url === '/api/connect-meta-pages') {
        const corsHeaders = { 'Access-Control-Allow-Origin': '*' };

        readBody(req).then(async (body) => {
          let parsed;
          try {
            parsed = JSON.parse(body || '{}');
          } catch {
            return sendJson(res, 400, { error: 'Некоректний JSON.' }, corsHeaders);
          }

          const { propertyId, code, redirectUri } = parsed;
          if (!propertyId || !code) {
            return sendJson(res, 400, { error: 'Потрібні propertyId, code.' }, corsHeaders);
          }

          try {
            await requireOwnedProperty(req, propertyId);
          } catch (authError) {
            return sendJson(res, authError.status || 401, { error: authError.message }, corsHeaders);
          }

          if (!META_APP_ID || !META_APP_SECRET) {
            return sendJson(res, 500, { error: 'Meta OAuth не налаштовано на сервері (META_APP_ID).' }, corsHeaders);
          }

          if (!isValidMetaSdkRedirectUri(redirectUri)) {
            return sendJson(res, 400, { error: 'Meta OAuth redirect_uri missing or invalid. Restart the Meta connection.' }, corsHeaders);
          }

          try {
            const { accessToken: shortLived } = await exchangeMetaCodeForToken({
              code,
              appId: META_APP_ID,
              appSecret: META_APP_SECRET,
              redirectUri,
              graphVersion: META_GRAPH_VERSION,
            });
            const { accessToken: userToken } = await exchangeMetaLongLivedToken({
              shortLivedToken: shortLived,
              appId: META_APP_ID,
              appSecret: META_APP_SECRET,
              graphVersion: META_GRAPH_VERSION,
            });

            const pages = await listMetaPages({ userToken, graphVersion: META_GRAPH_VERSION });
            if (!pages.length) {
              return sendJson(res, 400, { error: 'Не знайдено жодної сторінки Facebook, до якої надано доступ.' }, corsHeaders);
            }

            const pagesWithInstagram = await Promise.all(
              pages.map(async (page) => {
                const instagram = await getPageInstagramAccount({
                  pageId: page.id,
                  pageToken: page.access_token,
                  graphVersion: META_GRAPH_VERSION,
                }).catch(() => null);
                return { ...page, instagram };
              })
            );

            const pendingId = storePendingMetaConnection(propertyId, pagesWithInstagram);
            return sendJson(
              res,
              200,
              {
                pendingId,
                pages: pagesWithInstagram.map((p) => ({
                  id: p.id,
                  name: p.name,
                  hasInstagram: !!p.instagram,
                  instagramUsername: p.instagram ? p.instagram.username : null,
                })),
              },
              corsHeaders
            );
          } catch (error) {
            return sendJson(res, 400, { error: error.message }, corsHeaders);
          }
        });

        return;
      }

      // Крок 2: власник обрав конкретну сторінку зі списку — підписуємо її
      // на вебхуки застосунку і зберігаємо як messenger (+ instagram, якщо
      // до неї прив'язаний IG-акаунт) у тому ж форматі, що й ручне введення.
      if (req.method === 'POST' && req.url === '/api/connect-meta-finalize') {
        const corsHeaders = { 'Access-Control-Allow-Origin': '*' };

        readBody(req).then(async (body) => {
          let parsed;
          try {
            parsed = JSON.parse(body || '{}');
          } catch {
            return sendJson(res, 400, { error: 'Некоректний JSON.' }, corsHeaders);
          }

          const { propertyId, pendingId, pageId } = parsed;
          if (!propertyId || !pendingId || !pageId) {
            return sendJson(res, 400, { error: 'Потрібні propertyId, pendingId, pageId.' }, corsHeaders);
          }

          try {
            await requireOwnedProperty(req, propertyId);
          } catch (authError) {
            return sendJson(res, authError.status || 401, { error: authError.message }, corsHeaders);
          }

          const pending = pendingMetaConnections.get(pendingId);
          if (!pending || pending.propertyId !== propertyId) {
            return sendJson(res, 400, { error: 'Сесію підключення не знайдено або вона застаріла — спробуйте ще раз.' }, corsHeaders);
          }
          const page = pending.pages.find((p) => p.id === pageId);
          if (!page) {
            return sendJson(res, 400, { error: 'Цю сторінку не знайдено в поточній сесії підключення.' }, corsHeaders);
          }

          try {
            await subscribePageWebhooks({ pageId: page.id, pageToken: page.access_token, graphVersion: META_GRAPH_VERSION });

            const storedMessenger = encryptCredentialsPartial(
              { page_id: page.id, page_name: page.name, access_token: page.access_token },
              'access_token'
            );
            const { error: msgError } = await supabase
              .from('channels')
              .upsert(
                {
                  property_id: propertyId,
                  channel_type: 'messenger',
                  credentials: storedMessenger,
                  connected: true,
                  status: 'connected',
                  status_detail: null,
                  connected_at: new Date().toISOString(),
                },
                { onConflict: 'property_id,channel_type' }
              );
            if (msgError) throw new Error('Не вдалося зберегти Messenger.');
            invalidateChannel(propertyId, 'messenger');

            let instagramConnected = false;
            if (page.instagram) {
              const storedInstagram = encryptCredentialsPartial(
                { instagram_account_id: page.instagram.id, access_token: page.access_token },
                'access_token'
              );
              const { error: igError } = await supabase
                .from('channels')
                .upsert(
                  {
                    property_id: propertyId,
                    channel_type: 'instagram',
                    credentials: storedInstagram,
                    connected: true,
                    status: 'connected',
                    status_detail: null,
                    connected_at: new Date().toISOString(),
                  },
                  { onConflict: 'property_id,channel_type' }
                );
              if (!igError) {
                invalidateChannel(propertyId, 'instagram');
                instagramConnected = true;
              }
            }

            pendingMetaConnections.delete(pendingId);
            return sendJson(res, 200, { ok: true, messenger: true, instagram: instagramConnected }, corsHeaders);
          } catch (error) {
            return sendJson(res, 500, { error: error.message }, corsHeaders);
          }
        });

        return;
      }

      // =========================
      // CONNECT WHATSAPP (Embedded Signup)
      // =========================

      if (req.method === 'POST' && req.url === '/api/connect-whatsapp-embedded') {
        const corsHeaders = { 'Access-Control-Allow-Origin': '*' };

        readBody(req).then(async (body) => {
          let parsed;
          try {
            parsed = JSON.parse(body || '{}');
          } catch {
            return sendJson(res, 400, { error: 'Некоректний JSON.' }, corsHeaders);
          }

          const { propertyId, code, wabaId, phoneNumberId, onboardingMode, coexistenceEvent } = parsed;
          if (!propertyId || !code || !/^[0-9]{5,30}$/.test(String(wabaId || ''))
              || !['standard', 'coexistence'].includes(onboardingMode)) {
            return sendJson(res, 400, { error: 'Invalid WhatsApp Embedded Signup details.' }, corsHeaders);
          }
          if (onboardingMode === 'coexistence' && coexistenceEvent !== true) {
            return sendJson(res, 400, { error: 'Meta did not confirm WhatsApp Business app coexistence.' }, corsHeaders);
          }

          try {
            await requireOwnedProperty(req, propertyId);
          } catch (authError) {
            return sendJson(res, authError.status || 401, { error: authError.message }, corsHeaders);
          }

          if (!META_APP_ID || !META_APP_SECRET) {
            return sendJson(res, 500, { error: 'Meta OAuth не налаштовано на сервері (META_APP_ID).' }, corsHeaders);
          }

          try {
            // WhatsApp Embedded Signup returns a business token directly.
            // Neither an SDK redirect URI nor a user-token exchange belongs here.
            const { accessToken } = await exchangeEmbeddedSignupCodeForToken({
              code,
              appId: META_APP_ID,
              appSecret: META_APP_SECRET,
              graphVersion: META_GRAPH_VERSION,
            });

            // The coexistence session may return only WABA ID. Resolve the
            // phone from that WABA rather than guessing or re-registering it.
            const numbers = await listWabaPhoneNumbers({
              wabaId, accessToken, graphVersion: META_GRAPH_VERSION,
            });
            const chosen = phoneNumberId
              ? numbers.find((item) => String(item.id) === String(phoneNumberId))
              : numbers.length === 1 ? numbers[0] : null;
            if (!chosen) {
              throw new Error('Could not uniquely identify the WhatsApp phone number in the business account.');
            }
            if (onboardingMode === 'coexistence') {
              const status = await getPhoneMode({
                phoneNumberId: chosen.id, accessToken, graphVersion: META_GRAPH_VERSION,
              });
              if (status.is_on_biz_app !== true || status.platform_type !== 'CLOUD_API') {
                throw new Error('Meta has not confirmed WhatsApp Business app coexistence for this number.');
              }
            } else {
              const pin = String(Math.floor(100000 + Math.random() * 900000));
              await registerWhatsAppNumber({
                phoneNumberId: chosen.id, accessToken, pin, graphVersion: META_GRAPH_VERSION,
              });
            }
            await subscribeWabaWebhooks({ wabaId, accessToken, graphVersion: META_GRAPH_VERSION });

             const { data: previousConnection, error: lookupError } = await supabase
               .from('channels').select('credentials')
               .eq('property_id', propertyId).eq('channel_type', 'whatsapp')
               .maybeSingle();
             if (lookupError) throw lookupError;
             const alreadyOnboarded = onboardingMode === 'coexistence'
               && previousConnection?.credentials?.phone_number_id === String(chosen.id)
               && previousConnection?.credentials?.onboarding_mode === 'coexistence';

             const stored = encryptCredentialsPartial({
               phone_number_id: String(chosen.id),
              waba_id: String(wabaId), onboarding_mode: onboardingMode, token_source: 'embedded_signup', access_token: accessToken,
            }, 'access_token');
            const { error } = await supabase
              .from('channels')
              .upsert(
                {
                  property_id: propertyId,
                  channel_type: 'whatsapp',
                  credentials: stored,
                  connected: true,
                  status: 'connected',
                  status_detail: null,
                  connected_at: new Date().toISOString(),
                },
                { onConflict: 'property_id,channel_type' }
              );
            if (error) throw new Error('Не вдалося зберегти WhatsApp.');
             invalidateChannel(propertyId, 'whatsapp');

             const syncErrors = [];
             if (onboardingMode === 'coexistence' && !alreadyOnboarded) {
               // Meta allows each Business App data-sync request only once after
               // onboarding. Record the request before sending and never silently
               // repeat it on a reconnect. Sync events arrive asynchronously.
               for (const syncType of ['smb_app_state_sync', 'history']) {
                 const id = {property_id:propertyId, phone_number_id:String(chosen.id), sync_type:syncType};
                 const {data:priorSync, error:priorError} = await supabase
                   .from('whatsapp_coexistence_sync').select('status')
                   .match(id).maybeSingle();
                 if (priorError) { syncErrors.push(syncType); continue; }
                 if (priorSync && ['starting','requested','completed','not_shared'].includes(priorSync.status)) continue;
                 const {error:beforeError} = await supabase
                   .from('whatsapp_coexistence_sync')
                   .upsert({...id, status:'starting', updated_at:new Date().toISOString()},
                     {onConflict:'property_id,phone_number_id,sync_type'});
                 if (beforeError) { syncErrors.push(syncType); continue; }
                 try {
                   const result = await requestBusinessAppSync({
                     phoneNumberId: String(chosen.id), accessToken,
                     syncType, graphVersion:META_GRAPH_VERSION,
                   });
                   const {error:saveError} = await supabase
                     .from('whatsapp_coexistence_sync')
                     .upsert({...id,status:'requested',request_id:result.request_id || null,
                       updated_at:new Date().toISOString()},
                       {onConflict:'property_id,phone_number_id,sync_type'});
                   if (saveError) throw saveError;
                 } catch(err) {
                   console.error('[whatsapp] Initial coexistence sync failed:', syncType, err.message);
                   syncErrors.push(syncType);
                   await supabase.from('whatsapp_coexistence_sync').upsert({
                     ...id,status:'failed',updated_at:new Date().toISOString(),
                   }, {onConflict:'property_id,phone_number_id,sync_type'});
                 }
               }
             }
             return sendJson(res, 200, {
               ok:true, coexistence:onboardingMode==='coexistence',
               syncStarted:syncErrors.length===0,
               ...(syncErrors.length ? {syncWarnings:syncErrors} : {}),
             }, corsHeaders);
          } catch (error) {
            return sendJson(res, 500, { error: error.message }, corsHeaders);
          }
        });

        return;
      }

      if (
        req.method === 'POST' &&
        req.url === '/api/disconnect-channel'
      ) {
        const corsHeaders = { 'Access-Control-Allow-Origin': '*' };

        readBody(req).then(async (body) => {
          let parsed;
          try {
            parsed = JSON.parse(body || '{}');
          } catch {
            return sendJson(res, 400, { error: 'Некоректний JSON.' }, corsHeaders);
          }

          const { propertyId, channelType } = parsed;
          if (!propertyId || !channelType) {
            return sendJson(res, 400, { error: 'Потрібні propertyId, channelType.' }, corsHeaders);
          }

          try {
            await requireOwnedProperty(req, propertyId);
          } catch (authError) {
            return sendJson(res, authError.status || 401, { error: authError.message }, corsHeaders);
          }

          // Telegram/Viber тримають вебхук на боці самого месенджера —
          // відключення не просто прапорець у БД, а реальне видалення
          // підписки, інакше бот і далі надсилатиме апдейти в нікуди.
          if (channelType === 'telegram' || channelType === 'viber') {
            const { data: channel } = await supabase
              .from('channels')
              .select('credentials')
              .eq('property_id', propertyId)
              .eq('channel_type', channelType)
              .maybeSingle();

            const botToken = channel && channel.credentials && decryptCredentials(channel.credentials).bot_token;
            if (botToken) {
              try {
                if (channelType === 'telegram') await setTelegramWebhook(botToken, '');
                else await setViberWebhook(botToken, '');
              } catch (error) {
                console.error(`[disconnect-channel] Failed to unset ${channelType} webhook:`, error.message);
              }
            }
          }

          const { error } = await supabase
            .from('channels')
            .upsert(
              {
                property_id: propertyId,
                channel_type: channelType,
                credentials: {},
                connected: false,
                status: 'disconnected',
                status_detail: null,
              },
              { onConflict: 'property_id,channel_type' }
            );

          if (error) {
            return sendJson(res, 500, { error: 'Не вдалося відключити канал.' }, corsHeaders);
          }
          invalidateChannel(propertyId, channelType);
          return sendJson(res, 200, { ok: true }, corsHeaders);
        });

        return;
      }

      if (
        req.method === 'POST' &&
        req.url === '/api/rooms/parse-upload'
      ) {
        const corsHeaders = { 'Access-Control-Allow-Origin': '*' };

        let bb;
        try {
          bb = busboy({ headers: req.headers, limits: { fileSize: ROOMS_MAX_FILE_SIZE_BYTES, files: 1 } });
        } catch (error) {
          return sendJson(res, 400, { error: 'Некоректний запит завантаження файлу.' }, corsHeaders);
        }

        let propertyId = '';
        let fileName = '';
        let fileChunks = [];
        let fileTooLarge = false;
        let sawFile = false;

        bb.on('field', (name, value) => {
          if (name === 'propertyId') propertyId = value;
        });

        bb.on('file', (name, stream, info) => {
          sawFile = true;
          fileName = (info && info.filename) || '';
          stream.on('data', (chunk) => fileChunks.push(chunk));
          stream.on('limit', () => { fileTooLarge = true; });
        });

        bb.on('error', (error) => {
          if (!res.headersSent) {
            sendJson(res, 400, { error: 'Не вдалося прочитати файл: ' + error.message }, corsHeaders);
          }
        });

        bb.on('close', async () => {
          if (res.headersSent) return;
          try {
            if (fileTooLarge) {
              return sendJson(res, 413, { error: `Файл завеликий — максимум ${Math.round(ROOMS_MAX_FILE_SIZE_BYTES / (1024 * 1024))} МБ.` }, corsHeaders);
            }
            if (!sawFile || !fileChunks.length) {
              return sendJson(res, 400, { error: 'Файл не завантажено.' }, corsHeaders);
            }
            if (!propertyId) {
              return sendJson(res, 400, { error: 'Не вказано готель (propertyId).' }, corsHeaders);
            }

            await requireOwnedProperty(req, propertyId);

            const fileBuffer = Buffer.concat(fileChunks);
            const { rooms, source } = await extractRoomsFromFile(fileBuffer, fileName);

            if (!rooms.length) {
              return sendJson(res, 200, {
                ok: true,
                rooms: [],
                source,
                warning: 'Не вдалося розпізнати жодного номера в цьому файлі. Перевірте, чи файл містить назви номерів і ціни, або скористайтеся шаблоном.',
              }, corsHeaders);
            }

            const { data: existingRooms, error: existingError } = await supabase
              .from('rooms')
              .select('id, room_type, price_per_night, capacity, quantity, description')
              .eq('property_id', propertyId);

            if (existingError) {
              console.error('[rooms/parse-upload] existing rooms lookup error:', existingError);
            }

            const roomsWithDuplicates = markDuplicates(rooms, existingRooms || []);
            return sendJson(res, 200, { ok: true, rooms: roomsWithDuplicates, source }, corsHeaders);
          } catch (error) {
            console.error('[rooms/parse-upload]', error);
            return sendJson(res, error.status || 500, { error: error.message || 'Помилка при обробці файлу.' }, corsHeaders);
          }
        });

        req.pipe(bb);
        return;
      }

      if (
        req.method === 'GET' &&
        req.url === '/health'
      ) {
        return sendJson(
          res,
          200,
          {
            ok: true,
          }
        );
      }

      return sendJson(
        res,
        404,
        {
          error:
            'Not found',
        }
      );
    }
  );

// ---- Monobank: автоматична перевірка прямих переказів гостя готелю ----
// (Фаза 5 — пряма оплата, без мерчант-акаунта на стороні готелю). Дивиться
// лише броні з payment_method='card_transfer' і статусом pending_payment —
// бронь через WayForPay підтверджується своїм вебхуком, цього циклу не
// стосується.
const MONOBANK_CHECK_INTERVAL_MS = 2 * 60 * 1000; // безпечний запас понад ліміт Monobank — 1 запит/60с на токен

async function checkMonobankPaymentsForProperty(propertyId, token) {
  const { data: pending, error } = await supabase
    .from('bookings')
    .select('id, total_price, payment_reference, created_at')
    .eq('property_id', propertyId)
    .eq('status', 'pending_payment')
    .eq('payment_method', 'card_transfer');

  if (error) {
    console.error(`[monobank] bookings lookup failed for ${propertyId}:`, error.message);
    return;
  }
  if (!pending || !pending.length) return;

  const oldestCreatedMs = pending.reduce((min, b) => {
    const t = new Date(b.created_at).getTime();
    return Number.isFinite(t) && t < min ? t : min;
  }, Date.now());
  const fromSeconds = Math.floor(oldestCreatedMs / 1000) - 60;

  let transactions;
  try {
    transactions = await fetchMonobankStatement(token, { fromSeconds });
  } catch (error) {
    console.error(`[monobank] statement fetch failed for ${propertyId}:`, error.message);
    return;
  }

  for (const booking of pending) {
    const match = findMatchingTransaction(transactions, {
      totalPrice: booking.total_price,
      reference: booking.payment_reference,
    });
    if (!match) continue;
    const { error: updateError } = await supabase
      .from('bookings')
      .update({ status: 'paid' })
      .eq('id', booking.id)
      .eq('status', 'pending_payment'); // захист від подвійного спрацювання, якщо цикл десь наздогнав сам себе
    if (updateError) {
      console.error(`[monobank] failed to mark booking ${booking.id} paid:`, updateError.message);
    }
  }
}

async function runMonobankPaymentChecks() {
  const { data: channels, error } = await supabase
    .from('channels')
    .select('property_id, credentials')
    .eq('channel_type', 'monobank')
    .eq('connected', true);
  if (error || !channels || !channels.length) return;

  for (const ch of channels) {
    let token;
    try {
      token = decryptCredentials(ch.credentials).token;
    } catch (decryptError) {
      console.error(`[monobank] credential decrypt failed for ${ch.property_id}:`, decryptError.message);
      continue;
    }
    if (!token) continue;
    await checkMonobankPaymentsForProperty(ch.property_id, token);
  }
}

server.listen(
  PORT,
  () => {
    console.log(
      `StayAI concierge server running on http://localhost:${PORT}`
    );

    setInterval(() => {
      runMonobankPaymentChecks().catch((error) => {
        console.error('[monobank] payment check cycle failed:', error.message);
      });
    }, MONOBANK_CHECK_INTERVAL_MS);

    setInterval(() => { runReminderChecks(); }, REMINDER_CHECK_INTERVAL_MS).unref?.();

    // Run off the request path; a failed Meta/DB check must not block service.
    setTimeout(runWhatsAppTokenMaintenance, 30000).unref?.();
    setInterval(runWhatsAppTokenMaintenance, WHATSAPP_TOKEN_CHECK_INTERVAL_MS).unref?.();

    console.log(
      '[messenger] Configured:',
      {
        pageId:
          META_MESSENGER_PAGE_ID ||
          'not_set',

        propertyId:
          META_MESSENGER_PROPERTY_ID ||
          'not_set',
      }
    );

    console.log(
      '[whatsapp] Configured:',
      {
        phoneNumberId: META_WHATSAPP_PHONE_NUMBER_ID || 'not_set',
        propertyId: META_WHATSAPP_PROPERTY_ID || 'not_set',
        hasAccessToken: !!META_WHATSAPP_ACCESS_TOKEN,
        hasVerifyToken: !!META_WHATSAPP_VERIFY_TOKEN,
      }
    );

    console.log(
      '[instagram] Configured:',
      {
        accountId:
          META_INSTAGRAM_ACCOUNT_ID ||
          'not_set',

        propertyId:
          META_INSTAGRAM_PROPERTY_ID ||
          'not_set',

        hasAccessToken:
          !!META_INSTAGRAM_ACCESS_TOKEN,

        hasVerifyToken:
          !!META_INSTAGRAM_VERIFY_TOKEN,
      }
    );
  }
);
