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
