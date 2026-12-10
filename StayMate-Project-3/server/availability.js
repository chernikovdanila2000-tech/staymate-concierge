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

module.exports = {
  BLOCKING_BOOKING_STATUSES,
  countBookedByType,
  freeRoomsOfType,
  guestsPerRoom,
  summarizeAvailability,
  totalRooms,
};
