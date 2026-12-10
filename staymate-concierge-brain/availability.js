/*
 * Room availability arithmetic, kept free of database access so it can be
 * unit-tested directly. tools.js loads the rows and calls these.
 */

// Bookings that hold a room: unpaid ones still block it while the guest pays.
const BLOCKING_BOOKING_STATUSES = ['pending_payment', 'paid'];

function countBookedByType(overlappingBookings) {
  const counts = {};
  for (const b of overlappingBookings || []) {
    counts[b.room_type] = (counts[b.room_type] || 0) + 1;
  }
  return counts;
}

function totalRooms(room) {
  const q = Number(room && room.quantity);
  return Number.isInteger(q) && q > 0 ? q : 1;
}

// Guests are spread across the rooms they book, so each room only has to fit
// its share: 4 guests in 2 rooms need rooms for 2, not a room for 4.
function guestsPerRoom(guests, rooms) {
  const g = Number(guests);
  if (!Number.isFinite(g) || g <= 0) return null;
  const r = Number(rooms);
  const roomCount = Number.isInteger(r) && r > 1 ? r : 1;
  return Math.ceil(g / roomCount);
}

/**
 * For a date range: how many rooms of each type are still free. Types with
 * nothing free are left out, so the model can't offer them.
 */
function summarizeAvailability(roomTypes, overlappingBookings) {
  const booked = countBookedByType(overlappingBookings);
  return (roomTypes || [])
    .map((r) => {
      const total = totalRooms(r);
      return {
        room_type: r.room_type,
        price_per_night: r.price_per_night,
        capacity: r.capacity,
        description: r.description,
        total_rooms: total,
        available_count: Math.max(0, total - (booked[r.room_type] || 0)),
      };
    })
    .filter((r) => r.available_count > 0);
}

function freeRoomsOfType(room, overlappingBookings) {
  const booked = countBookedByType(overlappingBookings)[room.room_type] || 0;
  return Math.max(0, totalRooms(room) - booked);
}

/* ---------- Validation of what the guest told the bot ----------
 * Every check returns null when the value is fine, or a message the bot can
 * pass on so the guest corrects it. The server never trusts the chat. */

const MAX_NIGHTS = 90;
const MAX_DAYS_AHEAD = 730;
const DAY_MS = 24 * 60 * 60 * 1000;

// Strict YYYY-MM-DD that really exists (rejects 2026-02-30).
function parseIsoDate(value) {
  const s = String(value || '').trim();
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  const d = new Date(s + 'T00:00:00Z');
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) return null;
  return d;
}

/**
 * @param {{check_in, check_out, today: string}} stay — today is YYYY-MM-DD in
 *   the hotel's time zone.
 * @returns {{ok: true, nights: number} | {ok: false, error: string}}
 */
function validateStay({ check_in, check_out, today }) {
  if (!check_in || !check_out) {
    return { ok: false, error: 'Потрібні обидві дати — заїзду й виїзду. Уточни в гостя відсутню дату.' };
  }
  const start = parseIsoDate(check_in);
  const end = parseIsoDate(check_out);
  if (!start || !end) {
    return { ok: false, error: `Некоректна дата (${!start ? check_in : check_out}) — такої дати не існує або формат не YYYY-MM-DD. Перепитай гостя дату.` };
  }
  const todayDate = parseIsoDate(today);
  if (todayDate && start < todayDate) {
    return { ok: false, error: `Дата заїзду ${check_in} уже минула (сьогодні ${today}). Уточни в гостя правильну дату.` };
  }
  if (end <= start) {
    return { ok: false, error: `Дата виїзду (${check_out}) має бути пізніше за дату заїзду (${check_in}). Уточни дати в гостя.` };
  }
  if (todayDate && (start - todayDate) / DAY_MS > MAX_DAYS_AHEAD) {
    return { ok: false, error: `Дата заїзду ${check_in} надто далеко в майбутньому — схоже на помилку в році. Уточни дату в гостя.` };
  }
  const nights = Math.round((end - start) / DAY_MS);
  if (nights > MAX_NIGHTS) {
    return { ok: false, error: `Проживання на ${nights} ночей — довше ${MAX_NIGHTS}. Таке бронювання погоджує адміністрація: передай запит через escalate_to_human.` };
  }
  return { ok: true, nights };
}

function validateGuestCount(guests, capacity) {
  const g = Number(guests);
  if (!Number.isInteger(g) || g < 1) {
    return 'Не вказано, скільки гостей житиме в номері. Уточни кількість гостей.';
  }
  const cap = Number(capacity);
  if (Number.isFinite(cap) && cap > 0 && g > cap) {
    return `У цьому номері можуть жити максимум ${cap} гостей, а гість вказав ${g}. Запропонуй номер більшої місткості або кілька номерів.`;
  }
  return null;
}

function validateGuestName(name) {
  const n = String(name || '').trim();
  if (n.length < 2 || n.length > 100 || !/\p{L}/u.test(n)) {
    return 'Потрібне справжнє ім\'я гостя, на яке оформлюється бронь. Перепитай ім\'я.';
  }
  return null;
}

function validateGuestContact(contact) {
  const c = String(contact || '').trim();
  const isEmail = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(c);
  const digits = c.replace(/[\s()\-.+]/g, '');
  const isPhone = /^[+\d\s()\-.]+$/.test(c) && /^\d{9,15}$/.test(digits);
  if (!isEmail && !isPhone) {
    return `Контакт "${c || '—'}" не схожий ні на номер телефону, ні на email. Попроси гостя вказати телефон (наприклад, +380 67 123 45 67) або email.`;
  }
  return null;
}

// Case/spacing-insensitive room lookup, so "президентський  люкс" still finds
// "Президентський люкс" — and the booking then uses the exact stored name,
// which availability counting relies on.
function findRoomByType(rooms, roomType) {
  const key = (s) => String(s || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const wanted = key(roomType);
  return (rooms || []).find((r) => key(r.room_type) === wanted) || null;
}

module.exports = {
  BLOCKING_BOOKING_STATUSES,
  MAX_NIGHTS,
  countBookedByType,
  findRoomByType,
  freeRoomsOfType,
  guestsPerRoom,
  parseIsoDate,
  summarizeAvailability,
  totalRooms,
  validateGuestContact,
  validateGuestCount,
  validateGuestName,
  validateStay,
};
