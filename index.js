const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');

const WP_BASE = 'https://privesaunarosmalen.nl/wp-admin/admin.php?page=nnx-bookings';
const SMG_BASE = 'https://hosts.specialmoments.group/rooms/804/planning';
const PROFILE = '/data/chromium';
const STATUS_FILE = '/data/status.json';
const INTERVAL_MS = 10 * 60 * 1000;
const HORIZON_MONTHS = 3;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const pad = (n) => String(n).padStart(2, '0');
const monthKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
const dateKey = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;

function localTimePlusBuffer(time, minutes) {
  const [h, m] = time.split(':').map(Number);
  const total = h * 60 + m + minutes;
  return `${pad(Math.floor(total / 60) % 24)}:${pad(total % 60)}`;
}

function normalizeClock(value) {
  return value?.match(/(\d{1,2}:\d{2})$/)?.[1] || '';
}

function toMinutes(value) {
  const clock = normalizeClock(value);
  if (!clock) return NaN;
  const [hours, minutes] = clock.split(':').map(Number);
  return hours * 60 + minutes;
}

function monthList() {
  const local = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Europe/Amsterdam', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
  const [year, month] = local.split('-').map(Number);
  return Array.from({ length: HORIZON_MONTHS }, (_, i) => {
    const d = new Date(Date.UTC(year, month - 1 + i, 1));
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
  });
}

function parseBookingRow(text) {
  const ref = text.match(/\bNNX-[A-Z0-9-]+\b/i)?.[0];
  const when = text.match(/(\d{2})-(\d{2})-(\d{4})\s+(\d{2}:\d{2})\s*[–-]\s*(?:(\d{2})-(\d{2})-(\d{4})\s+)?(\d{2}:\d{2})/);
  if (!ref || !when) return null;
  const [, sd, sm, sy, start, ed, em, ey, end] = when;
  const date = dateKey(Number(sy), Number(sm), Number(sd));
  const endDate = ed ? dateKey(Number(ey), Number(em), Number(ed)) : date;
  return { ref, date, endDate, start, end };
}

async function bodyText(page) {
  try { return await page.locator('body').innerText({ timeout: 8000 }); }
  catch { return ''; }
}

async function isWpReady(page) {
  const url = page.url();
  const body = await bodyText(page);
  return url.includes('/wp-admin/') && /Boekingsagenda|NiiNiiX Boekingen/.test(body);
}

async function isSmgReady(page) {
  const body = await bodyText(page);
  return page.url().includes('/rooms/804/planning') && body.includes('Lijst aan events op');
}

async function collectWebsiteBookings(page) {
  const records = new Map();
  for (const month of monthList()) {
    const url = `${WP_BASE}&nnx_month=${month}`;
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.waitForTimeout(900);
    if (!(await isWpReady(page))) return { ready: false, bookings: [] };

    const rows = await page.locator('tr').evaluateAll((els) =>
      els.map((el) => el.innerText || '').filter((text) => /Eigen website/i.test(text) && /NNX-/i.test(text))
    );
    for (const text of rows) {
      const booking = parseBookingRow(text);
      if (booking) records.set(booking.ref, booking);
    }
  }
  return { ready: true, bookings: [...records.values()] };
}

async function readSmgDay(page, date) {
  await page.goto(`${SMG_BASE}?date=${date}`, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForTimeout(700);
  if (!(await isSmgReady(page))) return { ready: false, events: [] };

  const lists = page.locator('ol[aria-label^="Lijst aan events op"]');
  if (!(await lists.count())) return { ready: false, events: [] };
  const events = await lists.first().locator('li').evaluateAll((els) => els.map((el) => ({
    text: (el.innerText || '').trim(),
    times: [...el.querySelectorAll('time')].map((node) => (node.innerText || '').trim()),
  })));
  return { ready: true, events };
}

async function scan(wpPage, smgPage) {
  const wp = await collectWebsiteBookings(wpPage);
  if (!wp.ready) return { state: 'LOGIN_REQUIRED', site: 'WordPress', checked: 0, results: [] };

  const byDate = new Map();
  for (const booking of wp.bookings) {
    if (!byDate.has(booking.date)) byDate.set(booking.date, []);
    byDate.get(booking.date).push(booking);
  }

  const results = [];
  if (wp.bookings.length === 0) {
    return { state: 'GEEN_BOEKINGEN', checked: 0, missing: 0, results };
  }
  for (const [date, bookings] of byDate) {
    const day = await readSmgDay(smgPage, date);
    if (!day.ready) return { state: 'LOGIN_REQUIRED', site: 'SMG', checked: results.length, results };
    for (const booking of bookings) {
      const expectedEnd = localTimePlusBuffer(booking.end, 30);
      const matches = day.events.filter((event) =>
        /^Bezet\s*$/i.test(event.text) && normalizeClock(event.times[0]) === booking.start && normalizeClock(event.times[1]) === expectedEnd
      );
      const startMinutes = toMinutes(booking.start);
      const endMinutes = toMinutes(expectedEnd) + (expectedEnd < booking.start ? 24 * 60 : 0);
      const overlapping = day.events.filter((event) => {
        if (!event.times || event.times.length < 2 || matches.includes(event)) return false;
        let eventStart = toMinutes(event.times[0]);
        let eventEnd = toMinutes(event.times[1]);
        if (!Number.isFinite(eventStart) || !Number.isFinite(eventEnd)) return false;
        if (eventEnd < eventStart) eventEnd += 24 * 60;
        return eventStart < endMinutes && eventEnd > startMinutes;
      });
      let status = 'OK';
      if (matches.length > 1) status = 'DUBBELE_BLOKKADE';
      else if (matches.length === 0) status = 'ONTBREEKT_OF_TIJDWIJKT_AF';
      else if (overlapping.length > 0) status = 'OVERLAP';
      results.push({
        ref: booking.ref,
        date: booking.date,
        start: booking.start,
        bookingEnd: booking.end,
        smgExpectedEnd: expectedEnd,
        status,
      });
    }
  }

  const issues = results.filter((item) => item.status !== 'OK').length;
  return { state: issues ? 'ACTIE_NODIG' : 'CONTROLEKLAAR', checked: results.length, issues, results };
}

async function main() {
  const context = await chromium.launchT\��\�[��۝^
�ђSKXY\�Έ�[�K��Y]�ܝ���Y�L͍�ZY��
�K�\��Έ��KY\�X�KY]�\�K]\�Y�I�K�JN]Y�\�H�۝^�Y�\�
N�ۜ��Y�HHY�\��H]�Z]�۝^��]�Y�J
N]�Z]�Y�K�����АT�K��Z][�[�	��X�۝[��YY	�JK��]�


HO��JN�ۜ��Y�Y�HH]�Z]�۝^��]�Y�J
N]�Z]�Y�Y�K�����Q�АT�K��Z][�[�	��X�۝[��YY	�JK��]�


HO��JN��ۜ��K���	�Y�[�KX�X���\�\�����[�[��H�YH�]\�[�]�X��\�H���Z][K]�[��\��\��ܙ[��Y[�Y�[�K]�Z��Y�[��[�Z]�]��\���N�[H
�YJH�ۜ��\�YH�]�]J
K��T����[��
N�H�ۜ��\�[H]�Z]��[��Y�K�Y�Y�JN�ۜ��\ܝH��X��Y]��\�Y����\�[N]�Z]�˝ܚ]Q�[J�UT�ђSK��Ӌ���[��Y�J�\ܝ�[�K�[�N�͌JN�ۜ��K���	ܙ\ܝ��]_H	ܙ\ܝ��X��YH�X��]X��Z�[��[��X�۝��Y\�	��\�YX
N�܈
�ۜ�][Hو�\ܝ��\�[��JHY�
][K��]\�OOH	����H�ۜ��K���	�][K��]\�H	�][K��Y�H	�][K�]_H	�][K��\�KI�][K�����[��[�N��\��X��Q��	�][K��Y�^X�Y[�X
NB�H�]�
\��܊H�ۜ��K�����S���U	�\��܋�Y\��Y�_X
NB�]�Z]�Y\
S�T��S�T�NB�B��XZ[�
K��]�

\��܊HO��ۜ��K�\��܊�UPS	�\��܋�Y\��Y�_X
N���\�˙^]
JNJN�
