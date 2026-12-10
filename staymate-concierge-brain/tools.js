/* ============================================================
   StayAI — інструменти (tools) для ШІ-адміністратора
   Мультитенантна версія: createTools(propertyId) повертає набір
   інструментів, прив'язаних до конкретного готелю. Кожен виклик
   check_availability / create_booking / escalate_to_human працює
   тільки з даними цього property_id (rooms/bookings/escalations
   у Supabase). create_booking також створює рахунок на оплату
   через WayForPay.
   ============================================================ */

const { createClient } = require('@supabase/supabase-js');
const crypto = require('crypto');
const { createInvoice: createNowPaymentsInvoice } = require('./nowpayments');
const {
  BLOCKING_BOOKING_STATUSES,
  findRoomByType,
  freeRoomsOfType,
  guestsPerRoom,
  summarizeAvailability,
  totalRooms,
  validateGuestContact,
  validateGuestCount,
  validateGuestName,
  validateStay,
} = require('./availability');
const { getDateContext } = require('./system-prompt');

const supabase = createClient(
  process.env.SUPABASE_URL,
  process.env.SUPABASE_KEY
);

const WFP_MERCHANT_ACCOUNT = process.env.WAYFORPAY_MERCHANT_ACCOUNT || 'test_merch_n1';
const WFP_MERCHANT_SECRET = process.env.WAYFORPAY_MERCHANT_SECRET || 'flk3409refn54t54t*FNJRET';
const WFP_DOMAIN = process.env.WAYFORPAY_DOMAIN || 'stayai.online';
const WFP_API_URL = 'https://api.wayforpay.com/api';

// Публічний домен САМОГО СЕРВЕРА (Railway) — сюди WayForPay надсилає webhook
// про оплату. Це НЕ маркетинговий сайт (Netlify) — там цього роуту немає.
const API_BASE_URL = process.env.API_BASE_URL || 'http://localhost:3000';

function wfpSignature(fields) {
  const str = fields.join(';');
  return crypto.createHmac('md5', WFP_MERCHANT_SECRET).update(str).digest('hex');
}

async function createWayForPayInvoice({ orderReference, productName, price, serviceUrl, currency = 'UAH', regular }) {
  const orderDate = Math.floor(Date.now() / 1000);
  const signature = wfpSignature([
    WFP_MERCHANT_ACCOUNT,
    WFP_DOMAIN,
    orderReference,
    orderDate,
    price,
    currency,
    productName,
    1,
    price,
  ]);

  const body = {
    transactionType: 'CREATE_INVOICE',
    merchantAccount: WFP_MERCHANT_ACCOUNT,
    merchantAuthType: 'SimpleSignature',
    merchantDomainName: WFP_DOMAIN,
    merchantSignature: signature,
    apiVersion: 1,
    language: 'UA',
    serviceUrl: serviceUrl || `${API_BASE_URL}/webhook/wayforpay`,
    returnUrl: process.env.CABINET_URL || 'https://stayai.online/cabinet/',
    orderReference,
    orderDate,
    amount: price,
    currency,
    orderTimeout: 86400, // рахунок дійсний 24 години
    productName: [productName],
    productPrice: [price],
    productCount: [1],
  };

  // Автопродовження (пробний період із картою → автосписання після його
  // закінчення). ВАЖЛИВО: ці поля (regularMode/regularCount/dateBegin)
  // зібрані з публічних джерел WayForPay, але НЕ перевірені напряму проти
  // їхньої документації в цьому середовищі (мережевий доступ до
  // wiki.wayforpay.com заблоковано) — перед реальними списаннями це
  // обов'язково перевірити в пісочниці WayForPay разом з їхньою підтримкою.
  if (regular) {
    body.regularMode = regular.mode || 'monthly';
    body.regularCount = regular.count || 120; // "необмежено" на практиці
    body.dateBegin = regular.dateBegin; // unix timestamp першого фактичного списання
  }

  const response = await fetch(WFP_API_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await response.json();

  if (data.reasonCode !== 1100 || !data.invoiceUrl) {
    throw new Error(`WayForPay: ${data.reason || 'невідома помилка'} (code ${data.reasonCode})`);
  }
  return { invoiceUrl: data.invoiceUrl, orderReference: data.orderReference || orderReference };
}

// Скасування регулярного платежу на стороні WayForPay — best-effort.
// НЕ покладаємось на це як на єдиний захист від списання: перед цим
// викликом сервер ЗАВЖДИ спершу вимикає auto_renew в БД (єдине надійне
// джерело правди), а цей виклик — лише спроба прибрати мандат і на боці
// самого WayForPay. Поле transactionType тут теж не перевірено проти живої
// документації — потребує підтвердження перед продакшеном.
async function cancelRegularPayment(orderReference) {
  const signature = wfpSignature([WFP_MERCHANT_ACCOUNT, orderReference]);
  try {
    const response = await fetch(WFP_API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        transactionType: 'REMOVE_REGULAR_PAYMENT',
        merchantAccount: WFP_MERCHANT_ACCOUNT,
        merchantSignature: signature,
        orderReference,
        apiVersion: 1,
      }),
    });
    const data = await response.json();
    return { ok: data.reasonCode === 1100, raw: data };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

/**
 * Тарифи підписки StayAI — ціна в гривнях (UAH), як заявлено на сайті.
 * Рахунок виставляється одразу в UAH через WayForPay — без валютної
 * конвертації для українських клієнтів.
 */
const SUBSCRIPTION_PLANS = {
  start: { label: 'Старт', priceUah: 4999 },
  pro: { label: 'Профі', priceUah: 9999 },
  network: { label: 'Мережа', priceUah: 14999 },
};

async function createSubscriptionInvoice({ orderId, plan, propertyName, autoRenewDateBegin }) {
  const planInfo = SUBSCRIPTION_PLANS[plan];
  if (!planInfo) {
    throw new Error(`Невідомий тариф: ${plan}`);
  }

  const { invoiceUrl } = await createWayForPayInvoice({
    orderReference: orderId,
    productName: `StayAI — тариф «${planInfo.label}» ${propertyName || ''}`.trim(),
    price: planInfo.priceUah,
    currency: 'UAH',
    serviceUrl: `${API_BASE_URL}/webhook/wayforpay-subscription`,
    // Якщо передано autoRenewDateBegin — це підключення картки одразу при
    // старті пробного періоду: перше фактичне списання станеться саме
    // тоді (закінчення тріалу), а не зараз.
    regular: autoRenewDateBegin ? { mode: 'monthly', dateBegin: autoRenewDateBegin } : undefined,
  });
  return { invoiceUrl, priceUah: planInfo.priceUah };
}

/**
 * Той самий рахунок, але для акаунтів, підключених через AI-онбординг
 * (onboarding.js): ціна персональна (её назвав AI у propose_price), а не
 * один із трьох фіксованих тарифів SUBSCRIPTION_PLANS — тому напряму
 * викликає createWayForPayInvoice, минаючи пошук за ключем тарифу.
 */
async function createCustomSubscriptionInvoice({ orderId, priceUah, propertyName, autoRenewDateBegin }) {
  const price = Number(priceUah);
  if (!Number.isInteger(price) || price <= 0) {
    throw new Error('Некоректна сума customPriceUah.');
  }

  const { invoiceUrl } = await createWayForPayInvoice({
    orderReference: orderId,
    productName: `StayAI — індивідуальний тариф ${propertyName || ''}`.trim(),
    price,
    currency: 'UAH',
    serviceUrl: `${API_BASE_URL}/webhook/wayforpay-subscription`,
    regular: autoRenewDateBegin ? { mode: 'monthly', dateBegin: autoRenewDateBegin } : undefined,
  });
  return { invoiceUrl, priceUah: price };
}

/**
 * Той самий тариф, але оплата криптовалютою через NOWPayments замість
 * картки через WayForPay. На відміну від WayForPay тут немає збереженого
 * платіжного засобу для автопродовження — кожен період власник оплачує
 * окремим рахунком.
 */
async function createCryptoSubscriptionInvoice({ orderId, plan, propertyName }) {
  const planInfo = SUBSCRIPTION_PLANS[plan];
  if (!planInfo) {
    throw new Error(`Невідомий тариф: ${plan}`);
  }

  const { invoiceUrl } = await createNowPaymentsInvoice({
    apiKey: process.env.NOWPAYMENTS_API_KEY,
    priceAmount: planInfo.priceUah,
    priceCurrency: 'uah',
    orderId,
    orderDescription: `StayAI — тариф «${planInfo.label}» ${propertyName || ''}`.trim(),
    ipnCallbackUrl: `${API_BASE_URL}/webhook/nowpayments-subscription`,
  });
  return { invoiceUrl, priceUah: planInfo.priceUah };
}

/**
 * Створює набір реалізацій інструментів, прив'язаних до конкретного property_id.
 * Схема інструментів (toolDefinitions) однакова для всіх готелів — Claude API
 * не потребує per-tenant версії схеми, тільки реалізація (виконання) різниться.
 */
function createTools(propertyId, channel, chatId, businessType = 'hospitality') {
  async function checkAvailability({ check_in, check_out, guests, rooms } = {}) {
    if (check_in || check_out) {
      const stay = validateStay({ check_in, check_out, today: getDateContext().today });
      if (!stay.ok) {
        return { check_in: check_in || null, check_out: check_out || null, available_rooms: [], note: stay.error };
      }
    }

    let query = supabase
      .from('rooms')
      .select('room_type, price_per_night, capacity, description, quantity')
      .eq('property_id', propertyId)
      .order('price_per_night', { ascending: true });

    const minCapacity = guestsPerRoom(guests, rooms);
    if (minCapacity) query = query.gte('capacity', minCapacity);

    const { data: roomTypes, error } = await query;

    if (error) {
      console.error('[checkAvailability] Supabase error:', error);
      return { check_in: check_in || null, check_out: check_out || null, available_rooms: [], note: 'Технічна помилка при перевірці наявності. Спробуйте ще раз трохи пізніше.' };
    }

    // Гість ще не назвав дати — показуємо каталог типів номерів і цін
    // без перевірки зайнятості (Фаза 1.2 плану).
    if (!check_in || !check_out) {
      return {
        check_in: null,
        check_out: null,
        available_rooms: roomTypes.map(r => ({
          room_type: r.room_type,
          price_per_night: r.price_per_night,
          capacity: r.capacity,
          description: r.description,
          total_rooms: totalRooms(r),
        })),
        note: roomTypes.length
          ? 'Каталог показано без перевірки дат — щоб перевірити фактичну наявність і забронювати, потрібні дати заїзду й виїзду.'
          : 'У цього закладу поки не додано жодного номера.',
      };
    }

    // Дати вказано — рахуємо, скільки номерів кожного типу вже зайнято
    // бронями, що перетинаються з цим періодом, і порівнюємо з кількістю
    // фізичних номерів цього типу (Фаза 1.1 плану).
    const { data: overlapping, error: bookingsError } = await supabase
      .from('bookings')
      .select('room_type')
      .eq('property_id', propertyId)
      .in('status', BLOCKING_BOOKING_STATUSES)
      .lt('check_in', check_out)
      .gt('check_out', check_in);

    if (bookingsError) {
      console.error('[checkAvailability] Supabase error (bookings):', bookingsError);
      return { check_in, check_out, available_rooms: [], note: 'Технічна помилка при перевірці зайнятості. Спробуйте ще раз трохи пізніше.' };
    }

    const available = summarizeAvailability(roomTypes, overlapping);

    return {
      check_in,
      check_out,
      available_rooms: available,
      note: available.length
        ? 'available_count — скільки номерів цього типу вільно на ці дати. Не обіцяй більше номерів одного типу, ніж available_count.'
        : 'На ці дати вільних номерів немає — запропонуйте гостю інші дати.',
    };
  }

  async function createBooking({ room_type, check_in, check_out, guests, guest_name, guest_contact }) {
    // Check everything the guest said before touching rooms or payments.
    const stay = validateStay({ check_in, check_out, today: getDateContext().today });
    if (!stay.ok) return { ok: false, error: stay.error };
    const nameError = validateGuestName(guest_name);
    if (nameError) return { ok: false, error: nameError };
    const contactError = validateGuestContact(guest_contact);
    if (contactError) return { ok: false, error: contactError };

    const { data: propertyRooms, error: roomError } = await supabase
      .from('rooms')
      .select('room_type, price_per_night, quantity, capacity')
      .eq('property_id', propertyId);

    if (roomError) {
      console.error('[createBooking] Supabase error (room lookup):', roomError);
      return { ok: false, error: 'Технічна помилка при пошуку номера.' };
    }
    const room = findRoomByType(propertyRooms, room_type);
    if (!room) {
      const names = (propertyRooms || []).map((r) => r.room_type).join(', ');
      return { ok: false, error: `Тип номера "${room_type}" не знайдено. Номери цього готелю: ${names || 'ще не додані'}.` };
    }
    const guestsError = validateGuestCount(guests, room.capacity);
    if (guestsError) return { ok: false, error: guestsError };

    // Never trust the conversation alone: re-count rooms already held for
    // these dates, so a booking can't exceed how many rooms of this type exist.
    const { data: overlapping, error: overlapError } = await supabase
      .from('bookings')
      .select('room_type')
      .eq('property_id', propertyId)
      .eq('room_type', room.room_type)
      .in('status', BLOCKING_BOOKING_STATUSES)
      .lt('check_in', check_out)
      .gt('check_out', check_in);

    if (overlapError) {
      console.error('[createBooking] Supabase error (availability):', overlapError);
      return { ok: false, error: 'Технічна помилка при перевірці наявності. Спробуйте ще раз трохи пізніше.' };
    }
    if (freeRoomsOfType(room, overlapping) <= 0) {
      return {
        ok: false,
        available_count: 0,
        error: `На ці дати вільних номерів типу "${room.room_type}" вже немає (усього таких номерів: ${totalRooms(room)}). Запропонуй гостю інший тип номера або інші дати.`,
      };
    }

    const bookingId = 'BK' + Math.random().toString(36).slice(2, 8).toUpperCase();
    const nights = stay.nights;
    const totalPrice = room.price_per_night * nights;

    // Якщо готель вказав власні реквізити для прямого переказу (Фаза 5 —
    // гроші йдуть одразу готелю, без нашого мерчант-акаунта), пропускаємо
    // WayForPay повністю: гість переказує на картку/IBAN готелю напряму,
    // а короткий reference-код у коментарі переказу дозволяє автоматичній
    // перевірці Monobank (сервер, окремий цикл) зіставити платіж з цією
    // бронню. Якщо реквізитів ще нема — лишаємо старий WayForPay-варіант,
    // щоб не ламати готелі, які ним уже користуються.
    const { data: property } = await supabase
      .from('properties')
      .select('payout_card, payout_iban, payout_recipient_name')
      .eq('property_id', propertyId)
      .maybeSingle();

    const hasDirectPayout = !!(property && (property.payout_card || property.payout_iban));
    let paymentLink = null;
    let paymentMethod = 'wayforpay';
    let paymentReference = null;
    let paymentInstructions = null;

    if (hasDirectPayout) {
      paymentMethod = 'card_transfer';
      paymentReference = bookingId.slice(0, 8);
      const recipient = property.payout_recipient_name ? ` (${property.payout_recipient_name})` : '';
      const details = [
        property.payout_card ? `картка ${property.payout_card}` : null,
        property.payout_iban ? `IBAN ${property.payout_iban}` : null,
      ].filter(Boolean).join(' або ');
      paymentInstructions = `Оплата переказом${recipient}: ${details}. Сума: ${totalPrice} грн. У коментарі до переказу обов'язково вкажіть код ${paymentReference} — без нього платіж не підтвердиться автоматично.`;
    } else {
      try {
        ({ invoiceUrl: paymentLink } = await createWayForPayInvoice({
          orderReference: bookingId,
          productName: `${room.room_type} — ${nights} ${nights === 1 ? 'ніч' : 'ночі'} (${check_in} — ${check_out})`,
          price: totalPrice,
        }));
      } catch (wfpError) {
        console.error('[createBooking] WayForPay error:', wfpError.message);
        return { ok: false, error: 'Технічна помилка при створенні посилання на оплату.' };
      }
    }

    const { data: booking, error: insertError } = await supabase
      .from('bookings')
      .insert({
        booking_id: bookingId,
        property_id: propertyId,
        room_type: room.room_type,
        check_in,
        check_out,
        guest_name: String(guest_name).trim(),
        guest_contact: String(guest_contact).trim(),
        price_per_night: room.price_per_night,
        total_price: totalPrice,
        status: 'pending_payment',
        payment_link: paymentLink,
        payment_method: paymentMethod,
        payment_reference: paymentReference,
      })
      .select()
      .single();

    if (insertError) {
      console.error('[createBooking] Supabase error (insert):', insertError);
      return { ok: false, error: 'Технічна помилка при створенні бронювання.' };
    }

    return { ok: true, booking, payment_instructions: paymentInstructions };
  }

  async function escalateToHuman({ reason, urgency }) {
    console.log(`[ESCALATION ${propertyId}${urgency ? ' - ' + urgency : ''}] ${reason}`);

    // The AI re-evaluates whether to escalate on every turn, so the same
    // still-open ticket could otherwise get a brand new row (and the owner
    // a brand new, easy-to-miss card in the cabinet) for every guest
    // message that arrives while nobody has resolved it yet. Refresh the
    // existing open escalation for this conversation instead of stacking
    // duplicates; a conversation resolved earlier still gets a fresh one.
    if (channel && chatId != null) {
      const { data: existing, error: lookupError } = await supabase
        .from('escalations')
        .select('id')
        .eq('property_id', propertyId)
        .eq('channel', channel)
        .eq('chat_id', String(chatId))
        .neq('status', 'resolved')
        .limit(1)
        .maybeSingle();

      if (lookupError) {
        console.error('[escalateToHuman] Supabase error (lookup):', lookupError);
      }

      if (!lookupError && existing) {
        const { error: updateError } = await supabase
          .from('escalations')
          .update({ reason, urgency: urgency || 'normal' })
          .eq('id', existing.id);

        if (updateError) {
          console.error('[escalateToHuman] Supabase error (update):', updateError);
        }

        return { ok: true, message: 'Звернення передано адміністрації закладу.' };
      }
    }

    const { error } = await supabase
      .from('escalations')
      .insert({
        property_id: propertyId,
        reason,
        urgency: urgency || 'normal',
        status: 'open',
        channel: channel || null,
        chat_id: chatId != null ? String(chatId) : null,
      });

    if (error) {
      console.error('[escalateToHuman] Supabase error:', error);
    }

    return { ok: true, message: 'Звернення передано адміністрації закладу.' };
  }

  const tools = { escalate_to_human: escalateToHuman };
  if (businessType === 'hospitality') {
    tools.check_availability = checkAvailability;
    tools.create_booking = createBooking;
  }
  return tools;
}

const ESCALATE_TOOL_DEFINITION = {
  name: 'escalate_to_human',
  description: 'Передати звернення живому адміністратору/власнику бізнесу (скарга, складний випадок, пряме прохання клієнта).',
  input_schema: {
    type: 'object',
    properties: {
      reason: { type: 'string', description: 'Короткий опис причини ескалації' },
      urgency: { type: 'string', enum: ['low', 'normal', 'high'] },
    },
    required: ['reason'],
  },
};

/* ---------- схема інструментів для готельних акаунтів (business_type === 'hospitality') ---------- */
const HOSPITALITY_TOOL_DEFINITIONS = [
  {
    name: 'check_availability',
    description: 'Показати номери готелю з цінами. Можна викликати БЕЗ дат, якщо гість просто питає "які у вас є номери" — тоді повертається каталог без перевірки зайнятості (total_rooms — скільки всього номерів цього типу в готелі). Якщо вказано дати заїзду й виїзду — перевіряється реальна зайнятість, і для кожного типу повертається available_count: скільки номерів цього типу вільно саме на ці дати.',
    input_schema: {
      type: 'object',
      properties: {
        check_in: { type: 'string', description: 'Дата заїзду у форматі YYYY-MM-DD (необов\'язково для простого каталогу)' },
        check_out: { type: 'string', description: 'Дата виїзду у форматі YYYY-MM-DD (необов\'язково для простого каталогу)' },
        guests: { type: 'integer', description: 'Загальна кількість гостей (необов\'язково)' },
        rooms: { type: 'integer', description: 'Скільки номерів хоче гість (необов\'язково, за замовчуванням 1). Гості розподіляються між номерами: 4 гостя в 2 номерах — шукаються номери на 2 особи.' },
      },
      required: [],
    },
  },
  {
    name: 'create_booking',
    description: 'Створити бронювання ОДНОГО номера для гостя після того, як він підтвердив вибір і надав контактні дані. Для кількох номерів виклич інструмент окремо для кожного, але не більше, ніж available_count цього типу. Сервер сам перевіряє всі дані (дати, кількість гостей і місткість, ім\'я, телефон/email, наявність). Якщо щось не так, інструмент поверне ok: false з поясненням — тоді бронь НЕ створена: перекажи гостю, що виправити, і нічого не обіцяй.',
    input_schema: {
      type: 'object',
      properties: {
        room_type: { type: 'string', description: 'Назва типу номера так, як її повернув check_availability' },
        check_in: { type: 'string', description: 'Дата заїзду, YYYY-MM-DD' },
        check_out: { type: 'string', description: 'Дата виїзду, YYYY-MM-DD' },
        guests: { type: 'integer', description: 'Скільки гостей житиме саме в ЦЬОМУ номері' },
        guest_name: { type: 'string', description: 'Ім\'я гостя, на яке оформлюється бронь' },
        guest_contact: { type: 'string', description: 'Телефон або email гостя' },
      },
      required: ['room_type', 'check_in', 'check_out', 'guests', 'guest_name', 'guest_contact'],
    },
  },
  ESCALATE_TOOL_DEFINITION,
];

/* ---------- схема інструментів для будь-якого іншого бізнесу (поки лише ескалація — спеціалізовані інструменти по типу бізнесу заплановані окремо) ---------- */
const GENERIC_TOOL_DEFINITIONS = [ESCALATE_TOOL_DEFINITION];

/** Збережено для сумісності зі старими імпортами — завжди готельний набір. */
const toolDefinitions = HOSPITALITY_TOOL_DEFINITIONS;

function getToolDefinitions(businessType = 'hospitality') {
  return businessType === 'hospitality' ? HOSPITALITY_TOOL_DEFINITIONS : GENERIC_TOOL_DEFINITIONS;
}

module.exports = {
  toolDefinitions,
  getToolDefinitions,
  createTools,
  createSubscriptionInvoice,
  createCustomSubscriptionInvoice,
  createCryptoSubscriptionInvoice,
  cancelRegularPayment,
  SUBSCRIPTION_PLANS,
};
