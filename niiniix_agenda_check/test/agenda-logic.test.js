const test = require('node:test');
const assert = require('node:assert/strict');
const {
  expectedWindow,
  inferSmgEventEnds,
  isAvailabilityEvent,
  isValidDate,
  matchingBezet,
  monthList,
  parseBookingRow,
  smgTimeTokens,
  sourceMatchesBookingRow,
} = require('../index');

test('parses manual WordPress bookings with an en dash and end date', () => {
  const booking = parseBookingRow(
    'Handmatig | HAND-TEST123 | 01-12-2027 12:00-01-12-2027 14:00 | Bezet'
  );
  assert.deepEqual(booking, {
    ref: 'HAND-TEST123',
    date: '2027-12-01',
    endDate: '2027-12-01',
    start: '12:00',
    end: '14:00',
  });
  assert.equal(sourceMatchesBookingRow('Handmatig | HAND-TEST123', booking), true);
});

test('parses website bookings and rejects cancelled rows', () => {
  const booking = parseBookingRow('Eigen website | NNX-ABC123 | 03-12-2027 09:00-12:00');
  assert.equal(booking?.ref, 'NNX-ABC123');
  assert.equal(sourceMatchesBookingRow('Eigen website | NNX-ABC123 | Bezet', booking), true);
  assert.equal(sourceMatchesBookingRow('Handmatig | HAND-ABC123 | geannuleerd', {
    ref: 'HAND-ABC123',
  }), false);
  assert.equal(sourceMatchesBookingRow('Eigen website | NNX-ABC123', {
    ref: 'HAND-ABC123',
  }), false);
});

test('rejects invalid calendar dates', () => {
  assert.equal(isValidDate('2027-02-29'), false);
  assert.equal(isValidDate('2028-02-29'), true);
  assert.equal(parseBookingRow('Handmatig | HAND-ABC123 | 31-02-2027 12:00–14:00'), null);
});

test('adds the thirty minute cleaning buffer across midnight', () => {
  assert.deepEqual(expectedWindow({
    date: '2027-12-01', endDate: '2027-12-01', start: '22:00', end: '23:45',
  }), {
    date: '2027-12-01',
    end: '00:15',
    endDate: '2027-12-02',
    startMinutes: 1320,
    endMinutes: 1455,
  });
});

test('treats SMG availability blocks as available and bookings as protected', () => {
  assert.equal(isAvailabilityEvent({ text: 'Blok' }), true);
  assert.equal(isAvailabilityEvent({ text: 'Vrij 12:00-14:00' }), true);
  assert.equal(isAvailabilityEvent({ text: 'Bezet [HAND-ABC123] inclusief schoonmaak' }), false);
});

test('recognizes SMG wellness offers with a leading time range as availability', () => {
  assert.equal(isAvailabilityEvent({ text: '09:00 – 11:30Early bird deal: 2,5 uur wellness' }), true);
  assert.equal(isAvailabilityEvent({ text: '12:00 – 14:30 2,5 uur wellness' }), true);
  assert.equal(isAvailabilityEvent({ text: '16:30 – 21:30Extra lang genieten: 5 uur wellness' }), true);
  assert.equal(isAvailabilityEvent({ text: '12:00 – 14:30Bezet' }), false);
});

test('reads FullCalendar time ranges and conservatively infers an unlabelled booking end', () => {
  assert.deepEqual(smgTimeTokens('12:00–14:30 Bezet'), ['12:00', '14:30']);
  const events = inferSmgEventEnds([
    { text: '12:00 #804639', times: ['12:00'] },
    { text: '15:00–16:00 Schoonmaak', times: ['15:00', '16:00'] },
    { text: '16:00–18:00 Blok', times: ['16:00', '18:00'] },
  ], '2026-11-29');
  assert.deepEqual(events[0].times, ['12:00', '15:00']);
  assert.equal(events[0].inferredEnd, true);
});

test('matches a marked SMG block only to its own WordPress reference', () => {
  const booking = { ref: 'HAND-ABC123', start: '12:00' };
  const window = { end: '14:30' };
  const events = [
    { text: 'Bezet [HAND-ABC123] inclusief schoonmaak', times: ['12:00', '14:30'] },
    { text: 'Bezet [HAND-OTHER123] inclusief schoonmaak', times: ['12:00', '14:30'] },
  ];
  assert.deepEqual(matchingBezet(events, booking, window), [events[0]]);
});

test('matches a Bezet event when its FullCalendar label starts with the event time', () => {
  const booking = { ref: 'HAND-ABC123', start: '12:00' };
  const window = { end: '14:30' };
  const events = [
    { text: '12:00 Bezet', times: ['12:00', '14:30'] },
    { text: '12:00 #804639', times: ['12:00', '14:30'] },
  ];
  assert.deepEqual(matchingBezet(events, booking, window), [events[0]]);
});

test('rolling scan horizon reaches December 2027 from November 2026', () => {
  const months = monthList(new Date('2026-11-29T12:00:00Z'));
  assert.equal(months.length, 14);
  assert.equal(months[0], '2026-11');
  assert.equal(months.at(-1), '2027-12');
});


test('rounds a non-quarter-hour cleanup end up to the next SMG slot', () => {
  assert.deepEqual(expectedWindow({
    date: '2027-12-29', endDate: '2027-12-30', start: '16:00', end: '00:18',
  }), {
    date: '2027-12-29',
    end: '01:00',
    endDate: '2027-12-30',
    startMinutes: 960,
    endMinutes: 1500,
  });
});
