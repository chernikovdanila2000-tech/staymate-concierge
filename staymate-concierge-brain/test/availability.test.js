const test = require('node:test');
const assert = require('node:assert/strict');
const {
  freeRoomsOfType,
  guestsPerRoom,
  summarizeAvailability,
} = require('../availability');

const rooms = [
  { room_type: 'Економ', price_per_night: 1450, capacity: 2, quantity: 6, description: '' },
  { room_type: 'Президентський люкс', price_per_night: 7900, capacity: 2, quantity: 1, description: '' },
  { room_type: 'Шале', price_per_night: 5500, capacity: 2, quantity: 2, description: '' },
];

test('reports how many rooms of each type are free, so the bot never promises 2 of a single suite', () => {
  const result = summarizeAvailability(rooms, [{ room_type: 'Економ' }, { room_type: 'Економ' }]);
  const byType = Object.fromEntries(result.map((r) => [r.room_type, r]));
  assert.equal(byType['Президентський люкс'].available_count, 1);
  assert.equal(byType['Президентський люкс'].total_rooms, 1);
  assert.equal(byType['Економ'].available_count, 4);
  assert.equal(byType['Шале'].available_count, 2);
});

test('a fully booked type is left out entirely', () => {
  const result = summarizeAvailability(rooms, [{ room_type: 'Президентський люкс' }]);
  assert.equal(result.some((r) => r.room_type === 'Президентський люкс'), false);
  assert.equal(result.length, 2);
});

test('a room with no quantity set counts as a single room', () => {
  const result = summarizeAvailability([{ room_type: 'Студія', price_per_night: 900, capacity: 2 }], []);
  assert.deepEqual(result.map((r) => [r.total_rooms, r.available_count]), [[1, 1]]);
});

test('free rooms of one type for a booking check', () => {
  const lux = rooms[1];
  assert.equal(freeRoomsOfType(lux, []), 1);
  assert.equal(freeRoomsOfType(lux, [{ room_type: 'Президентський люкс' }]), 0);
  // Bookings of other types don't affect it.
  assert.equal(freeRoomsOfType(lux, [{ room_type: 'Економ' }, { room_type: 'Шале' }]), 1);
});

test('guests are split across the requested rooms when filtering by capacity', () => {
  assert.equal(guestsPerRoom(4, 2), 2);
  assert.equal(guestsPerRoom(5, 2), 3);
  assert.equal(guestsPerRoom(3), 3);
  assert.equal(guestsPerRoom(3, 1), 3);
  assert.equal(guestsPerRoom(undefined, 2), null);
});

const {
  findRoomByType,
  validateGuestContact,
  validateGuestCount,
  validateGuestName,
  validateStay,
} = require('../availability');

const today = '2026-12-10';

test('stay: valid dates give the real number of nights', () => {
  assert.deepEqual(validateStay({ check_in: '2026-12-17', check_out: '2026-12-19', today }), { ok: true, nights: 2 });
  assert.equal(validateStay({ check_in: today, check_out: '2026-12-11', today }).ok, true);
});

test('stay: reversed or equal dates are refused (used to be silently booked as 1 night)', () => {
  assert.match(validateStay({ check_in: '2026-12-19', check_out: '2026-12-17', today }).error, /пізніше/);
  assert.match(validateStay({ check_in: '2026-12-17', check_out: '2026-12-17', today }).error, /пізніше/);
});

test('stay: past, non-existent, malformed, missing and far-future dates are refused', () => {
  assert.match(validateStay({ check_in: '2026-12-01', check_out: '2026-12-03', today }).error, /минула/);
  assert.match(validateStay({ check_in: '2027-02-30', check_out: '2027-03-02', today }).error, /Некоректна/);
  assert.match(validateStay({ check_in: '17.12.2026', check_out: '2026-12-19', today }).error, /Некоректна/);
  assert.match(validateStay({ check_in: '2026-12-17', check_out: undefined, today }).error, /обидві дати/);
  assert.match(validateStay({ check_in: '2062-12-17', check_out: '2062-12-19', today }).error, /надто далеко/);
});

test('stay: very long stays go to the administrator instead of being auto-booked', () => {
  assert.match(validateStay({ check_in: '2026-12-17', check_out: '2027-06-17', today }).error, /escalate_to_human/);
});

test('guest count must be given and fit the room', () => {
  assert.equal(validateGuestCount(2, 2), null);
  assert.match(validateGuestCount(5, 2), /максимум 2/);
  assert.match(validateGuestCount(undefined, 2), /скільки гостей/);
  assert.match(validateGuestCount(0, 2), /скільки гостей/);
});

test('guest name must be a real name', () => {
  assert.equal(validateGuestName('Іван Петренко'), null);
  assert.equal(validateGuestName('John'), null);
  assert.match(validateGuestName(''), /ім'я/);
  assert.match(validateGuestName('1'), /ім'я/);
  assert.match(validateGuestName('12345'), /ім'я/);
});

test('contact must be a phone or an email', () => {
  for (const ok of ['+380 67 123 45 67', '0671234567', '+38 (067) 123-45-67', 'ivan@example.com']) {
    assert.equal(validateGuestContact(ok), null, ok);
  }
  for (const bad of ['', 'завтра подзвоню', '123', 'ivan@', '@ivan', '+380 67 abc 45 67']) {
    assert.match(validateGuestContact(bad), /телефон/, bad);
  }
});

test('room type is matched regardless of case and spacing, returning the stored name', () => {
  const list = [{ room_type: 'Президентський люкс' }, { room_type: 'Економ' }];
  assert.equal(findRoomByType(list, '  президентський   ЛЮКС ').room_type, 'Президентський люкс');
  assert.equal(findRoomByType(list, 'Люкс'), null);
});
