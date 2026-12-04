const test = require('node:test');
const assert = require('node:assert/strict');
const { bookingsToCheck } = require('./index');

test('selecteert lopende en toekomstige boekingen uit een WordPress-tabel met oude afspraken', () => {
  const yesterday = { date: '2027-12-15', start: '10:00', end: '12:00' };
  const finished = { date: '2027-12-16', start: '07:00', end: '09:30' };
  const inProgress = { date: '2027-12-16', start: '09:00', end: '11:00' };
  const future = { date: '2027-12-17', start: '10:00', end: '12:00' };
  const now = new Date('2027-12-16T09:00:00Z'); // 10:00 in Rosmalen
  assert.deepEqual(bookingsToCheck([yesterday, finished, inProgress, future], now), [inProgress, future]);
});

test('slaat de boeking pas over aan het einde van het afgeronde schoonmaaktijdvak', () => {
  const rows = [{ date: '2027-07-12', start: '10:00', end: '12:01' }];
  assert.deepEqual(bookingsToCheck(rows, new Date('2027-07-12T10:44:59Z')), rows);
  assert.deepEqual(bookingsToCheck(rows, new Date('2027-07-12T10:45:00Z')), []);
});

test('behoudt overnachtende boekingen en schoonmaaktijd over de maandgrens', () => {
  const rows = [
    { date: '2027-12-31', start: '22:00', end: '23:50' },
    { date: '2027-12-31', start: '23:00', endDate: '2028-01-01', end: '00:20' },
  ];
  assert.deepEqual(bookingsToCheck(rows, new Date('2027-12-31T23:15:00Z')), rows);
  assert.deepEqual(bookingsToCheck(rows, new Date('2027-12-31T23:30:00Z')), [rows[1]]);
  assert.deepEqual(bookingsToCheck(rows, new Date('2028-01-01T00:00:00Z')), []);
});

test('behoudt een dubbelzinnige eindtijd tot de tweede passage bij de wintertijd', () => {
  const rows = [{ date: '2027-10-31', start: '00:30', end: '02:00' }];
  assert.deepEqual(bookingsToCheck(rows, new Date('2027-10-31T00:45:00Z')), rows);
  assert.deepEqual(bookingsToCheck(rows, new Date('2027-10-31T01:29:00Z')), rows);
  assert.deepEqual(bookingsToCheck(rows, new Date('2027-10-31T01:30:00Z')), []);
});
