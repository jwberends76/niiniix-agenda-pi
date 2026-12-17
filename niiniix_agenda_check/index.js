const fs = require('node:fs/promises');
const { createHash } = require('node:crypto');

const WP_BASE = 'https://privesaunarosmalen.nl/wp-admin/admin.php?page=nnx-bookings';
const SMG_BASE = 'https://hosts.specialmoments.group/rooms/804/planning';
const PROFILE = '/data/chromium';
const STATUS_FILE = '/data/status.json';
const OPTIONS_FILE = '/data/options.json';
const SNAPSHOT_FILE = '/data/booking-snapshot.json';
const NOTIFICATION_STATE_FILE = '/data/notification-state.json';
const INTERVAL_MS = 10 * 60 * 1000;
const HORIZON_MONTHS = 14;
const HOME_ASSISTANT_WEBHOOK_BASE = 'http://supervisor/core/api/webhook/';
const HOME_ASSISTANT_DIRECT_WEBHOOK_BASE = 'http://homeassistant:8123/api/webhook/';
const SMG_CDP_SESSIONS = new WeakMap();

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const pad = (n) => String(n).padStart(2, '0');
const dateKey = (y, m, d) => String(y) + '-' + pad(m) + '-' + pad(d);

function addDays(date, days) {
  const parts = date.split('-').map(Number);
  const value = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2] + days));
  return dateKey(value.getUTCFullYear(), value.getUTCMonth() + 1, value.getUTCDate());
}

function localDateString(value = new Date()) {
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Europe/Amsterdam', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(value);
}

function monthList(now = new Date()) {
  const [year, month] = localDateString(now).split('-').map(Number);
  return Array.from({ length: HORIZON_MONTHS }, (_, i) => {
    const d = new Date(Date.UTC(year, month - 1 + i, 1));
    return String(d.getUTCFullYear()) + '-' + pad(d.getUTCMonth() + 1);
  });
}

function normalizeClock(value) {
  return value?.match(/(\d{1,2}:\d{2})$/)?.[1] || '';
}

function smgTimeTokens(value) {
  return [...new Set(String(value || '').match(/\b(?:[01]?\d|2[0-3]):[0-5]\d\b/g) || [])];
}

function stripSmgTimePrefix(value) {
  return String(value || '')
    .replace(/^\s*\d{1,2}:\d{2}(?:\s*[-–—]\s*\d{1,2}:\d{2})?\s*/, '')
    .trim();
}

function toMinutes(value) {
  const clock = normalizeClock(value);
  if (!clock) return NaN;
  const [hours, minutes] = clock.split(':').map(Number);
  return hours * 60 + minutes;
}

function expectedWindow(booking) {
  let endDate = booking.endDate || booking.date;
  let total = Math.ceil((toMinutes(booking.end) + 30) / 15) * 15;
  while (total >= 1440) {
    total -= 1440;
    endDate = addDays(endDate, 1);
  }
  const end = pad(Math.floor(total / 60)) + ':' + pad(total % 60);
  const startDateParts = booking.date.split('-').map(Number);
  const endDateParts = endDate.split('-').map(Number);
  const dayOffset = Math.round(
    (Date.UTC(endDateParts[0], endDateParts[1] - 1, endDateParts[2]) -
      Date.UTC(startDateParts[0], startDateParts[1] - 1, startDateParts[2])) / 86400000
  );
  return {
    date: booking.date,
    end,
    endDate,
    startMinutes: toMinutes(booking.start),
    endMinutes: toMinutes(end) + dayOffset * 1440,
  };
}

function parseBookingRow(text) {
  const ref = text.match(/\b(?:NNX|HAND)-[A-Z0-9-]+\b/i)?.[0];
  const when = text.match(/(\d{2})-(\d{2})-(\d{4})\s+(\d{2}:\d{2})\s*[-–—]\s*(?:(\d{2})-(\d{2})-(\d{4})\s+)?(\d{2}:\d{2})/);
  if (!ref || !when) return null;
  const [, sd, sm, sy, start, ed, em, ey, end] = when;
  const date = dateKey(Number(sy), Number(sm), Number(sd));
  const endDate = ed ? dateKey(Number(ey), Number(em), Number(ed)) : date;
  if (!isValidDate(date) || !isValidDate(endDate) || !Number.isFinite(toMinutes(start)) || !Number.isFinite(toMinutes(end))) return null;
  return { ref, date, endDate, start, end };
}

function isValidDate(value) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function sourceMatchesBookingRow(text, booking) {
  if (/\b(geannuleerd|annulering|gecancelled|cancelled|vervallen)\b/i.test(text)) return false;
  if (booking.ref.toUpperCase().startsWith('NNX-')) return /eigen website/i.test(text);
  if (booking.ref.toUpperCase().startsWith('HAND-')) return /handmatig/i.test(text);
  return false;
}

function bookingFingerprint(booking) {
  return [booking.date, booking.start, booking.endDate, booking.end].join('|');
}

function localTimeString(value) {
  return new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Europe/Amsterdam', hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(value);
}

function bookingsToCheck(bookings, now = new Date()) {
  const today = localDateString(now);
  const time = localTimeString(now);
  // WordPress stores a local clock time without an offset. During the autumn clock
  // change, keep a 02:xx block until its second possible ending has passed.
  const repeatedHourAhead = localTimeString(new Date(now.getTime() + 3600000)) === time;
  return bookings.filter(booking => {
    const window = expectedWindow(booking);
    if (window.endDate !== today) return window.endDate > today;
    return window.end > time || (repeatedHourAhead && window.end.slice(0, 2) === time.slice(0, 2));
  });
}

function bookingHasStarted(booking) {
  const now = new Date();
  const today = localDateString(now);
  if (booking.date < today) return true;
  if (booking.date > today) return false;
  return toMinutes(booking.start) <= toMinutes(localTimeString(now));
}

function weekdayName(date) {
  return new Intl.DateTimeFormat('nl-NL', {
    timeZone: 'Europe/Amsterdam', weekday: 'long',
  }).format(new Date(date + 'T12:00:00Z')).toLowerCase();
}

async function bodyText(page) {
  try { return await page.locator('body').innerText({ timeout: 8000 }); }
  catch { return ''; }
}

async function pageFailureState(page) {
  const url = page.url();
  if (/\/wp-login\.php|\/(?:login|signin|sign-in)(?:[/?#]|$)/i.test(new URL(url).pathname)) return 'LOGIN_REQUIRED';
  try {
    if (await page.locator('input[type="password"]:visible, input[autocomplete="one-time-code"]:visible').count()) return 'LOGIN_REQUIRED';
  } catch {}
  return 'VERBINDING_VERLOREN';
}

async function isWpReady(page, month) {
  try {
    const url = new URL(page.url());
    if (url.origin !== new URL(WP_BASE).origin || url.pathname !== '/wp-admin/admin.php' ||
        url.searchParams.get('page') !== 'nnx-bookings' ||
        url.searchParams.get('nnx_month') !== month) return false;
  } catch {
    return false;
  }
  const body = await bodyText(page);
  return /Boekingsagenda|NiiNiiX Boekingen/.test(body);
}

function smgDateLabel(date) {
  const [year, month, day] = date.split('-');
  return day + '-' + month + '-' + year;
}

async function isSmgReady(page, date) {
  const url = new URL(page.url());
  if (url.origin !== new URL(SMG_BASE).origin || url.pathname.replace(/\/$/, '') !== '/rooms/804/planning') return false;
  const expectedMonth = new Intl.DateTimeFormat('nl-NL', {
    timeZone: 'Europe/Amsterdam', month: 'long', year: 'numeric',
  }).format(new Date(date + 'T12:00:00Z')).replace(/,/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
  const targetDay = Number(date.slice(-2));
  const deadline = Date.now() + 15000;
  let lastFrames = [];
  while (Date.now() < deadline) {
    const frames = await Promise.all(page.frames().map((frame) =>
      inspectSmgCalendarFrame(frame, date, expectedMonth).catch(() => null)
    ));
    lastFrames = frames.filter(Boolean);
    if (frames.some((frame) => frame?.monthMatches && frame.hasTargetDay &&
        frame.calendarHostCount > 0 && frame.eventCount > 0 && frame.unmappedEventCount === 0 &&
        targetDay >= 1 && targetDay <= 31)) return true;
    await page.waitForTimeout(300);
  }
  console.log('SMG_KALENDER_NIET_GEREED | ' + date + ' | ' + JSON.stringify(lastFrames.map((frame) => ({
    headers: frame.headers,
    monthMatches: frame.monthMatches,
    dataMonthMatches: frame.dataMonthMatches,
    hasTargetDay: frame.hasTargetDay,
    calendarHostCount: frame.calendarHostCount,
    tableCount: frame.tableCount,
    dayCellCount: frame.dayCellCount,
    dateSamples: frame.dates,
    eventCount: frame.eventCount,
    unmappedEventCount: frame.unmappedEventCount,
    cdpAvailable: frame.cdpAvailable,
  }))));
  return false;
}

async function getSmgCdpSession(page) {
  let session = SMG_CDP_SESSIONS.get(page);
  if (session) return session;
  session = await page.context().newCDPSession(page);
  await session.send('DOM.enable');
  SMG_CDP_SESSIONS.set(page, session);
  return session;
}

function cdpAttribute(node, name) {
  const attributes = node.attributes || [];
  const index = attributes.indexOf(name);
  return index >= 0 ? String(attributes[index + 1] || '') : '';
}

function cdpTextContent(node) {
  if (node.nodeType === 3) return node.nodeValue || '';
  return [...(node.children || []), ...(node.shadowRoots || [])]
    .map(cdpTextContent).filter(Boolean).join(' ');
}

function smgDateFromAriaLabel(value) {
  const monthNumbers = {
    januari: '01', februari: '02', maart: '03', april: '04', mei: '05', juni: '06',
    juli: '07', augustus: '08', september: '09', oktober: '10', november: '11', december: '12',
  };
  const match = String(value || '').toLowerCase().match(
    /\b(?:maandag|dinsdag|woensdag|donderdag|vrijdag|zaterdag|zondag)\s+(\d{1,2})\s+(januari|februari|maart|april|mei|juni|juli|augustus|september|oktober|november|december)\s+(20\d{2})\b/
  );
  return match ? dateKey(Number(match[3]), Number(monthNumbers[match[2]]), Number(match[1])) : '';
}

async function readSmgCalendarThroughCdp(page) {
  const session = await getSmgCdpSession(page);
  const { root } = await session.send('DOM.getDocument', { depth: 0, pierce: true });
  const { nodeIds = [] } = await session.send('DOM.querySelectorAll', {
    nodeId: root.nodeId,
    selector: '.smg-calendar, #room-calendar',
  });
  const dates = new Set();
  const events = [];
  const tableSamples = [];
  const cellSamples = [];
  const classSamples = [];
  const eventCells = [];
  const textCandidates = [];
  const rootSamples = [];
  const eventTextPattern = /#\d{3,}|\b(?:bezet|schoonmaak|vrij|blok|gesloten)\b|€|\b(?:[01]?\d|2[0-3]):[0-5]\d\b/i;
  let tableCount = 0;
  let dayCellCount = 0;

  const summarizeNode = (node) => {
    const attributes = [];
    const rawAttributes = node.attributes || [];
    for (let index = 0; index < rawAttributes.length; index += 2) {
      const name = String(rawAttributes[index] || '');
      if (name === 'class' || name === 'id' || name === 'role' || name === 'title' ||
          name === 'href' || name.startsWith('aria-') || name.startsWith('data-')) {
        attributes.push([name, String(rawAttributes[index + 1] || '').slice(0, 100)]);
      }
    }
    return {
      nodeName: String(node.nodeName || ''),
      attributes,
      text: cdpTextContent(node).replace(/\s+/g, ' ').trim().slice(0, 180),
      children: (node.children || []).slice(0, 6).map((child) => String(child.nodeName || '')),
    };
  };

  const summarizeCell = (node) => {
    const descendants = [];
    const collect = (parent, depth = 0) => {
      if (depth >= 4 || descendants.length >= 12) return;
      for (const child of parent.children || []) {
        if (descendants.length >= 12) break;
        descendants.push(summarizeNode(child));
        collect(child, depth + 1);
      }
    };
    collect(node);
    return { ...summarizeNode(node), descendants };
  };

  const findDayDate = (node) => {
    const ownDate = cdpAttribute(node, 'data-date');
    if (/^20\d{2}-\d{2}-\d{2}$/.test(ownDate)) return ownDate;
    const fromLabel = smgDateFromAriaLabel(cdpAttribute(node, 'aria-label'));
    if (fromLabel) return fromLabel;
    for (const child of [...(node.children || []), ...(node.shadowRoots || [])]) {
      const childDate = findDayDate(child);
      if (childDate) return childDate;
    }
    return '';
  };

  const summarizeTree = (node, depth = 0, budget = { count: 0 }) => {
    if (depth >= 5 || budget.count >= 40) return [];
    const output = [];
    for (const child of [...(node.children || []), ...(node.shadowRoots || [])]) {
      if (budget.count >= 40) break;
      budget.count += 1;
      const summary = summarizeNode(child);
      output.push({ ...summary, descendants: summarizeTree(child, depth + 1, budget) });
    }
    return output;
  };

  const visit = (node, inheritedDate = '') => {
    const nodeName = String(node.nodeName || '').toUpperCase();
    const className = cdpAttribute(node, 'class');
    const rawDate = cdpAttribute(node, 'data-date') || inheritedDate;
    const dateMatch = rawDate.match(/\b(20\d{2}-\d{2}-\d{2})\b/);
    const ariaDate = smgDateFromAriaLabel(cdpAttribute(node, 'aria-label'));
    const nodeDate = dateMatch?.[1] || ariaDate || inheritedDate;
    if (nodeDate) dates.add(nodeDate);
    if (nodeName === 'TABLE') {
      tableCount += 1;
      if (tableSamples.length < 4) tableSamples.push(summarizeNode(node));
    }
    if (nodeName === 'TD') {
      const date = findDayDate(node);
      const text = cdpTextContent(node).replace(/\s+/g, ' ').trim();
      if (date && eventTextPattern.test(text) && eventCells.length < 24) {
        eventCells.push({ date, text: text.slice(0, 300), tree: summarizeTree(node) });
      }
    }
    if ((nodeName === 'TD' || nodeName === 'TH') &&
        (cdpAttribute(node, 'data-date') || /^\d{1,2}$/.test(cdpTextContent(node).trim()))) {
      dayCellCount += 1;
      if (cellSamples.length < 6) cellSamples.push(summarizeCell(node));
    }

    const nodeText = cdpTextContent(node).replace(/\s+/g, ' ').trim();
    const ariaLabel = cdpAttribute(node, 'aria-label');
    if (eventTextPattern.test(nodeText + ' ' + ariaLabel) && nodeText.length <= 240 &&
        textCandidates.length < 24) {
      textCandidates.push({
        ...summarizeNode(node),
        date: findDayDate(node),
        ariaDate: smgDateFromAriaLabel(ariaLabel),
      });
    }

    const lowerClass = className.toLowerCase();
    if (className && /fc|event|booking|calendar|day|resource/i.test(className) &&
        classSamples.length < 24) {
      classSamples.push(summarizeNode(node));
    }
    const isEvent = /(^|\s)(fc-daygrid-event|fc-event|fc-list-event)(\s|$)/i.test(className) ||
      Boolean(cdpAttribute(node, 'data-event-id') || cdpAttribute(node, 'data-booking-id')) ||
      /booking-event|agenda-event|calendar-event/i.test(lowerClass);
    if (isEvent) {
      const text = cdpTextContent(node).replace(/\s+/g, ' ').trim();
      const ariaLabel = cdpAttribute(node, 'aria-label');
      const title = cdpAttribute(node, 'title');
      const eventDate = cdpAttribute(node, 'data-date') ||
        cdpAttribute(node, 'data-start') || cdpAttribute(node, 'data-start-date') || nodeDate ||
        findDayDate(node);
      const eventDateMatch = eventDate.match(/\b(20\d{2}-\d{2}-\d{2})\b/);
      if (text || ariaLabel || title) {
        events.push({
          date: eventDateMatch?.[1] || '',
          text,
          ariaLabel,
          title,
        });
      }
    }

    for (const child of node.children || []) visit(child, nodeDate);
    for (const shadowRoot of node.shadowRoots || []) visit(shadowRoot, nodeDate);
  };

  for (const nodeId of nodeIds) {
    const { node } = await session.send('DOM.describeNode', {
      nodeId,
      depth: -1,
      pierce: true,
    });
    if (rootSamples.length < 4) {
      rootSamples.push({ ...summarizeNode(node), descendants: summarizeTree(node) });
    }
    visit(node);
  }

  const uniqueEvents = [...new Map(events.map((event) => [
    [event.date, event.text, event.ariaLabel, event.title].join('|'), event,
  ])).values()];
  return {
    hostCount: nodeIds.length,
    tableCount,
    dayCellCount,
    dates: [...dates],
    events: uniqueEvents,
    unmappedEventCount: uniqueEvents.filter((event) => !event.date).length,
    samples: { tableSamples, cellSamples, classSamples, eventCells, textCandidates, rootSamples },
  };
}

async function inspectSmgCalendarFrame(frame, date, expectedMonth) {
  const visible = await frame.evaluate(({ targetDate, month }) => {
    const normalize = (value) => String(value || '').replace(/,/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
    const headers = [...document.querySelectorAll('#calendar-header')].map((element) => normalize(element.textContent));
    const hosts = [...document.querySelectorAll('.smg-calendar, #room-calendar')];
    return {
      headers,
      monthMatches: headers.some((header) => header.includes(month)),
      calendarHostCount: hosts.length,
    };
  }, { targetDate: date, month: expectedMonth });
  let calendar = { hostCount: 0, tableCount: 0, dayCellCount: 0, dates: [], events: [], unmappedEventCount: 0 };
  try {
    calendar = await readSmgCalendarThroughCdp(frame.page());
  } catch {
    calendar = await frame.evaluate(() => {
      const hosts = [...document.querySelectorAll('.smg-calendar, #room-calendar')];
      const tables = hosts.flatMap((host) => [...(host.shadowRoot?.querySelectorAll('table') || [])]);
      const dates = new Set(tables.flatMap((table) => [...table.querySelectorAll('[data-date]')]
        .map((cell) => cell.getAttribute('data-date') || '')
        .filter((value) => /^20\d{2}-\d{2}-\d{2}$/.test(value))));
      const selectors = [
        '.fc-daygrid-event', '.fc-event', '.fc-list-event', '[data-event-id]',
        '[data-booking-id]', '[class*="booking-event" i]', '[class*="agenda-event" i]',
        '[class*="calendar-event" i]',
      ];
      const elements = new Set();
      for (const host of hosts) {
        for (const selector of selectors) {
          for (const element of host.shadowRoot?.querySelectorAll(selector) || []) elements.add(element);
        }
      }
      const events = [...elements].map((element) => {
        const cell = element.closest('[data-date]');
        const text = [element.innerText, element.textContent].filter(Boolean).join(' ')
          .replace(/\s+/g, ' ').trim();
        const ariaLabel = element.getAttribute('aria-label') || '';
        const title = element.getAttribute('title') || '';
        return {
          date: cell?.getAttribute('data-date') || element.getAttribute('data-date') || '',
          text,
          ariaLabel,
          title,
        };
      }).filter((event) => event.text || event.ariaLabel || event.title);
      return {
        hostCount: hosts.length,
        tableCount: tables.length,
        dayCellCount: tables.reduce((total, table) => total + table.querySelectorAll('td, th').length, 0),
        dates: [...dates],
        events,
        unmappedEventCount: events.filter((event) => !event.date).length,
      };
    });
  }
  const dataMonthMatches = calendar.dates.some((value) => value.startsWith(date.slice(0, 7)));
  return {
    ...visible,
    dataMonthMatches,
    monthMatches: visible.monthMatches || dataMonthMatches,
    hasTargetDay: calendar.dates.includes(date),
    calendarHostCount: Math.max(visible.calendarHostCount, calendar.hostCount),
    tableCount: calendar.tableCount,
    dayCellCount: calendar.dayCellCount,
    dates: calendar.dates.slice(0, 40),
    eventCount: calendar.events.length,
    unmappedEventCount: calendar.unmappedEventCount,
    events: calendar.events,
    cdpAvailable: calendar.hostCount > 0,
  };
}

async function readSmgCalendarEvents(page, date) {
  const expectedMonth = new Intl.DateTimeFormat('nl-NL', {
    timeZone: 'Europe/Amsterdam', month: 'long', year: 'numeric',
  }).format(new Date(date + 'T12:00:00Z')).replace(/,/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
  const frames = await Promise.all(page.frames().map((frame) =>
    inspectSmgCalendarFrame(frame, date, expectedMonth).catch(() => null)
  ));
  const matchingFrames = frames.filter((frame) => frame?.monthMatches && frame.hasTargetDay &&
    frame.calendarHostCount > 0);
  const eventFrames = matchingFrames.filter((frame) => frame.eventCount > 0);
  if (!matchingFrames.length || !eventFrames.length ||
      matchingFrames.some((frame) => frame.eventCount > 0 && frame.unmappedEventCount > 0)) {
    return { ready: false, events: [], frameCount: frames.length };
  }
  const events = eventFrames.flatMap((frame) => frame.events);
  const unique = [...new Map(events.map((event) => [
    [event.date, event.text, event.ariaLabel, event.title].join('|'), event,
  ])).values()];
  return { ready: true, events: unique, frameCount: frames.length };
}

async function smgDomDiagnostics(page) {
  const documentDiagnostics = await page.evaluate(() => {
    const selectors = [
      'ol[aria-label]', 'ul[aria-label]', '[data-date]', '[role="grid"]',
      '.fc-event', '.fc-daygrid-event', '.fc-daygrid-event-harness',
      '.fc-list-event', '[class*="event"]', '[class*="calendar"]',
      '[class*="day"]', 'table',
    ];
    const counts = Object.fromEntries(selectors.map((selector) => [
      selector, document.querySelectorAll(selector).length,
    ]));
    const shadowHosts = [...document.querySelectorAll('.smg-calendar, #room-calendar')];
    const shadowRoots = shadowHosts.map((host) => host.shadowRoot).filter(Boolean);
    const shadowSelectors = [
      'td.fc-daygrid-day[data-date]', '.fc-daygrid-event', '.fc-daygrid-event-harness',
      '.fc-event-time', '.fc-event-title', 'table',
    ];
    const shadowCounts = Object.fromEntries(shadowSelectors.map((selector) => [
      selector, shadowRoots.reduce((total, root) => total + root.querySelectorAll(selector).length, 0),
    ]));
    const classText = (element) => typeof element.className === 'string'
      ? element.className.slice(0, 160)
      : String(element.className?.baseVal || '').slice(0, 160);
    const tables = [...document.querySelectorAll('table')].slice(0, 6).map((element) => ({
      className: classText(element),
      role: element.getAttribute('role') || '',
      ariaLabel: element.getAttribute('aria-label') || '',
      rows: element.rows?.length || 0,
      cells: element.rows?.[0]?.cells?.length || 0,
      text: (element.innerText || '').slice(0, 1000),
    }));
    const calendars = [...document.querySelectorAll(
      '[class*="calendar" i], [id*="calendar" i], [role="grid"]'
    )].slice(0, 12).map((element) => ({
      tag: element.tagName.toLowerCase(),
      id: element.id || '',
      className: classText(element),
      role: element.getAttribute('role') || '',
      ariaLabel: element.getAttribute('aria-label') || '',
      text: (element.innerText || '').slice(0, 500),
    }));
    const timeLeaves = [...document.querySelectorAll('body *')]
      .filter((element) => element.children.length === 0 &&
        /\b\d{1,2}:\d{2}\b/.test(element.innerText || ''))
      .slice(0, 30).map((element) => ({
        tag: element.tagName.toLowerCase(),
        className: classText(element),
        text: (element.innerText || '').trim().slice(0, 180),
        parentTag: element.parentElement?.tagName.toLowerCase() || '',
        parentClass: element.parentElement ? classText(element.parentElement) : '',
        parentText: (element.parentElement?.innerText || '').trim().slice(0, 240),
      }));
    const fcEvents = shadowRoots.flatMap((root) => [...root.querySelectorAll('.fc-daygrid-event')])
      .slice(0, 30).map((element) => {
      const cell = element.closest('td.fc-daygrid-day[data-date]');
      return {
        date: cell?.getAttribute('data-date') || '',
        className: classText(element),
        text: (element.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 180),
        ariaLabel: element.getAttribute('aria-label') || '',
        title: element.getAttribute('title') || '',
        href: element.getAttribute('href') || '',
      };
    });
    return {
      counts,
      shadowHostCount: shadowHosts.length,
      openShadowRootCount: shadowRoots.length,
      shadowCounts,
      title: document.title,
      bodyText: (document.body?.innerText || '').slice(0, 1800),
      tables,
      calendars,
      timeLeaves,
      fcEvents,
    };
  });
  const frames = await Promise.all(page.frames().map(async (frame) => {
    try {
      const url = new URL(frame.url());
      const details = await frame.evaluate(() => {
        const hosts = [...document.querySelectorAll('.smg-calendar, #room-calendar')];
        const tables = [...document.querySelectorAll('.smg-calendar table, #room-calendar table')];
        const eventSelectors = [
          '.fc-daygrid-event', '.fc-event', '.fc-list-event', '[data-event-id]',
          '[data-booking-id]', '[class*="booking-event" i]', '[class*="agenda-event" i]',
          '[class*="calendar-event" i]',
        ];
        const eventCounts = Object.fromEntries(eventSelectors.map((selector) => [
          selector, document.querySelectorAll(selector).length + hosts.reduce((total, host) =>
            total + (host.shadowRoot?.querySelectorAll(selector).length || 0), 0),
        ]));
        const classes = [...document.querySelectorAll('body *')]
          .map((element) => typeof element.className === 'string'
            ? element.className : String(element.className?.baseVal || ''))
          .filter((value) => /event|booking|appointment|calendar/i.test(value))
          .slice(0, 40);
        return {
          title: document.title,
          calendarHostCount: hosts.length,
          tableCount: tables.length,
          dayCellCount: tables.reduce((total, table) => total + table.querySelectorAll('td, th').length, 0),
          iframeCount: document.querySelectorAll('iframe').length,
          eventCounts,
          matchingClasses: [...new Set(classes)],
          resourcePaths: performance.getEntriesByType('resource')
            .map((entry) => { try { return new URL(entry.name).pathname; } catch { return ''; } })
            .filter((path) => /calendar|booking|event|room/i.test(path))
            .slice(0, 30),
        };
      });
      return { url: url.origin + url.pathname, ...details };
    } catch (error) {
      return { url: frame.url().split('?')[0], error: error.message };
    }
  }));
  let closedShadow = null;
  try {
    const calendar = await readSmgCalendarThroughCdp(page);
    closedShadow = {
      hostCount: calendar.hostCount,
      tableCount: calendar.tableCount,
      dayCellCount: calendar.dayCellCount,
      dateCount: calendar.dates.length,
      eventCount: calendar.events.length,
      unmappedEventCount: calendar.unmappedEventCount,
      samples: calendar.samples,
    };
  } catch (error) {
    closedShadow = { error: error.message };
  }
  return { ...documentDiagnostics, frames, closedShadow };
}

async function collectWebsiteBookings(page, options = {}, attempts = new Map()) {
  const records = new Map();
  const testRef = String(options.test_booking_ref || '').trim().toUpperCase();
  const testMonth = String(options.test_booking_month || '').trim();
  if (testRef && !/^(NNX|HAND)-[A-Z0-9-]+$/.test(testRef)) {
    throw new Error('De tijdelijke testreferentie is ongeldig');
  }
  if (testRef && !/^\d{4}-(0[1-9]|1[0-2])$/.test(testMonth)) {
    throw new Error('De testmaand moet als JJJJ-MM zijn ingesteld');
  }
  const months = testRef ? [testMonth] : monthList();
  for (const month of months) {
    const url = WP_BASE + '&nnx_month=' + month;
    try {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
    } catch (error) {
      console.log('WORDPRESS_NAVIGATIE_MISLUKT | ' + error.message);
      return { ready: false, state: 'VERBINDING_VERLOREN', bookings: [] };
    }
    await page.waitForTimeout(900);
    const ready = await ensureAgenda(page, 'WordPress', url, () => isWpReady(page, month), options, attempts);
    if (!ready) {
      const state = await pageFailureState(page);
      console.log('WORDPRESS_PAGINA_NIET_KLAAR | ' + state);
      return { ready: false, state, bookings: [] };
    }

    const rows = await page.locator('tr').evaluateAll((els) =>
      els.map((el) => el.innerText || '').filter((text) => /\b(?:NNX|HAND)-/i.test(text))
    );
    for (const text of rows) {
      const booking = parseBookingRow(text);
      if (!booking || !sourceMatchesBookingRow(text, booking)) continue;
      if (testRef && booking.ref.toUpperCase() !== testRef) continue;
      records.set(booking.ref, booking);
    }
  }
  return { ready: true, bookings: [...records.values()], testRef: testRef || null };
}

async function readSmgDay(page, date, options = {}, attempts = new Map()) {
  const url = SMG_BASE + '?date=' + date;
  try {
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
  } catch (error) {
    console.log('SMG_NAVIGATIE_MISLUKT | ' + error.message);
    return { ready: false, state: 'VERBINDING_VERLOREN', events: [] };
  }
  await page.waitForTimeout(700);
  if (!(await ensureAgenda(page, 'SMG', url, () => isSmgReady(page, date), options, attempts))) {
    const pageState = await pageFailureState(page);
    const state = pageState === 'LOGIN_REQUIRED' ? pageState : 'VERBINDING_VERLOREN';
    if (state === 'LOGIN_REQUIRED') return { ready: false, state, events: [] };
    const title = await page.title().catch(() => '');
    console.log('SMG_PAGINA_NIET_KLAAR | ' + state + ' | ' + page.url() + ' | ' + title +
      ' | FullCalendar-events=' + await page.evaluate(() =>
        [...document.querySelectorAll('.smg-calendar, #room-calendar')]
          .reduce((total, host) => total + (host.shadowRoot?.querySelectorAll('.fc-daygrid-event').length || 0), 0)
      ).catch(() => 0));
    const diagnostic = await smgDomDiagnostics(page).catch((error) => ({ error: error.message }));
    console.log('SMG_DOM_DIAG_SUMMARY | ' + JSON.stringify({
      error: diagnostic.error,
      title: diagnostic.title,
      counts: diagnostic.counts,
      shadowHostCount: diagnostic.shadowHostCount,
      openShadowRootCount: diagnostic.openShadowRootCount,
      shadowCounts: diagnostic.shadowCounts,
      frames: (diagnostic.frames || []).map((frame) => ({
        url: frame.url,
        title: frame.title,
        calendarHostCount: frame.calendarHostCount,
        tableCount: frame.tableCount,
        dayCellCount: frame.dayCellCount,
        iframeCount: frame.iframeCount,
        eventCounts: frame.eventCounts,
      })),
      closedShadow: diagnostic.closedShadow ? {
        hostCount: diagnostic.closedShadow.hostCount,
        tableCount: diagnostic.closedShadow.tableCount,
        dayCellCount: diagnostic.closedShadow.dayCellCount,
        dateCount: diagnostic.closedShadow.dateCount,
        eventCount: diagnostic.closedShadow.eventCount,
        unmappedEventCount: diagnostic.closedShadow.unmappedEventCount,
      } : null,
    }));
    return { ready: false, state, events: [] };
  }

  const calendar = await readSmgCalendarEvents(page, date);
  if (!calendar.ready) {
    const diagnostic = await smgDomDiagnostics(page).catch((error) => ({ error: error.message }));
    console.log('SMG_EVENTBRON_NIET_KLAAR | ' + date + ' | ' + JSON.stringify({
      frames: calendar.frameCount,
      diagnostics: diagnostic.error ? { error: diagnostic.error } : {
        title: diagnostic.title,
        counts: diagnostic.counts,
        shadowHostCount: diagnostic.shadowHostCount,
        shadowCounts: diagnostic.shadowCounts,
        closedShadow: diagnostic.closedShadow ? {
          hostCount: diagnostic.closedShadow.hostCount,
          tableCount: diagnostic.closedShadow.tableCount,
          dayCellCount: diagnostic.closedShadow.dayCellCount,
          dateCount: diagnostic.closedShadow.dateCount,
          eventCount: diagnostic.closedShadow.eventCount,
          unmappedEventCount: diagnostic.closedShadow.unmappedEventCount,
        } : null,
      },
    }));
    return { ready: false, state: 'VERBINDING_VERLOREN', events: [] };
  }
  const events = inferSmgEventEnds(calendar.events
    .filter((event) => event.date === date)
    .map((event) => ({
      ...event,
      times: smgTimeTokens([event.text, event.ariaLabel, event.title].join(' ')),
    })), date);
  console.log('SMG_KALENDER_EVENTS | ' + date + ' | ' + JSON.stringify(events.slice(0, 20)));
  return { ready: true, events };
}

function isAvailabilityEvent(event) {
  const text = event.text || '';
  if (/#\d+|€|\bSchoonmaak\b|\bgasten?\b/i.test(text)) return false;
  const label = stripSmgTimePrefix(text);
  return /^(?:Vrij|Blok|wellness|beschikbaar|Early bird deal|Extra lang genieten|\d+(?:[,.]\d+)?\s*uur\s+wellness)\b/i.test(label);
}

function inferSmgEventEnds(events, date) {
  const starts = events.map((event) => ({
    event,
    start: event.times?.[0] || '',
    minute: event.times?.[0] ? absoluteEventMinutes(event.times[0], date) : NaN,
  }));
  return events.map((event) => {
    if (!event.times?.length || event.times.length > 1 || isAvailabilityEvent(event)) return event;
    const current = starts.find((item) => item.event === event);
    const next = starts
      .filter((item) => item.event !== event && !isAvailabilityEvent(item.event) &&
        Number.isFinite(item.minute) && item.minute > current.minute)
      .sort((a, b) => a.minute - b.minute)[0];
    return { ...event, times: [event.times[0], next?.start || '00:00'], inferredEnd: true };
  });
}

function absoluteEventMinutes(value, baseDate) {
  const minute = toMinutes(value);
  if (!Number.isFinite(minute)) return NaN;
  const prefix = value.match(/^(maandag|dinsdag|woensdag|donderdag|vrijdag|zaterdag|zondag|ma|di|wo|do|vr|za|zo)\s+/i)?.[1];
  if (!prefix) return minute;
  const weekday = prefix.slice(0, 2).toLowerCase();
  const order = { zo: 0, ma: 1, di: 2, wo: 3, do: 4, vr: 5, za: 6 };
  const parts = baseDate.split('-').map(Number);
  const baseDay = new Date(Date.UTC(parts[0], parts[1] - 1, parts[2])).getUTCDay();
  let offset = (order[weekday] - baseDay + 7) % 7;
  if (offset > 3) offset -= 7;
  return minute + offset * 1440;
}

function hasProtectedOverlap(events, window, ignoredEvents = []) {
  return events.some((event) => {
    if (ignoredEvents.includes(event) || !event.times || event.times.length < 2 || isAvailabilityEvent(event)) return false;
    let start = absoluteEventMinutes(event.times[0], window.date);
    let end = absoluteEventMinutes(event.times[1], window.date);
    if (!Number.isFinite(start) || !Number.isFinite(end)) return false;
    if (end < start) end += 1440;
    return start < window.endMinutes && end > window.startMinutes;
  });
}

function matchingBezet(events, booking, window) {
  return events.filter((event) =>
    (() => {
      const title = stripSmgTimePrefix(event.text);
      const markedRef = title.match(/^Bezet\s+\[((?:NNX|HAND)-[A-Z0-9-]+)\](?:\s+inclusief schoonmaak)?$/i)?.[1];
      return (markedRef ? markedRef.toUpperCase() === booking.ref.toUpperCase() : /^Bezet(?:\s+inclusief schoonmaak)?$/i.test(title));
    })() &&
    normalizeClock(event.times[0]) === booking.start &&
    normalizeClock(event.times[1]) === window.end
  );
}

async function selectSmgTime(dialog, label, time, date) {
  const control = dialog.getByRole('combobox', { name: label, exact: true });
  const day = weekdayName(date);
  const options = await control.locator('option').evaluateAll((els) =>
    els.map((el) => (el.textContent || '').trim())
  );
  const option = options.find((text) =>
    text.toLowerCase().startsWith(time.toLowerCase() + ' ') &&
    text.toLowerCase().includes(day)
  );
  if (!option) throw new Error(label + ' ' + time + ' (' + day + ') ontbreekt in SMG');
  await control.selectOption({ label: option });
  const selected = (await control.locator('option:checked').textContent())?.trim() || '';
  if (!selected.startsWith(time) || !selected.toLowerCase().includes(day)) {
    throw new Error('SMG heeft ' + label + ' niet op ' + time + ' ingesteld');
  }
}

async function createBezetEvent(page, booking, window, options, attempts) {
  await page.goto(SMG_BASE + '?date=' + booking.date, { waitUntil: 'domcontentloaded', timeout: 30000 });
  await page.waitForTimeout(700);
  if (!(await isSmgReady(page, booking.date))) throw new Error('SMG agenda niet beschikbaar');

  await page.getByRole('button', { name: 'Nieuw event aanmaken', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: 'Event aanmaken', exact: true });
  const occupyRadio = dialog.getByRole('radio', { name: 'Bezet', exact: true });
  if (!(await occupyRadio.isChecked())) {
    // SMG renders the radio beneath its label. Clicking the radio directly is
    // intercepted by that visible label in Chromium; click the associated
    // label and then verify that the radio actually changed state.
    await dialog.locator('label[for="planning-type-occupy-event-form"]').click();
  }
  if (!(await occupyRadio.isChecked())) {
    throw new Error('SMG heeft het eventtype Bezet niet geselecteerd');
  }
  await dialog.getByLabel('Datum', { exact: true }).fill(booking.date);
  await selectSmgTime(dialog, 'Start tijd', booking.start, booking.date);
  await selectSmgTime(dialog, 'Eind tijd', window.end, window.endDate);
  await dialog.getByLabel('Beschrijving').fill(
    'Bezet [' + booking.ref + '] inclusief schoonmaak'
  );
  await dialog.getByRole('button', { name: 'Aanmaken', exact: true }).click();
  await dialog.waitFor({ state: 'detached', timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(800);

  const verify = await readSmgDay(page, booking.date, options, attempts);
  if (!verify.ready) throw new Error('SMG-event aangemaakt, maar de agenda kon niet opnieuw worden gelezen');
  const matches = matchingBezet(verify.events, booking, window);
  if (matches.length !== 1) {
    throw new Error('SMG bevestigde geen uniek Bezet-blok voor deze boeking');
  }
  return true;
}

async function readJson(file, fallback) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); }
  catch { return fallback; }
}

async function writeJson(file, value) {
  const temporary = file + '.tmp';
  await fs.writeFile(temporary, JSON.stringify(value, null, 2), { mode: 0o600 });
  await fs.rename(temporary, file);
}

async function postDashboardWebhook(payload) {
  const options = await readJson(OPTIONS_FILE, {});
  const webhookId = String(options.dashboard_webhook_id || '').trim();
  if (!webhookId) {
    console.log('DASHBOARD_WEBHOOK_NIET_INGESTELD | Stel de lokale Home Assistant-meldingsautomatisering in.');
    return false;
  }
  const body = JSON.stringify(payload);
  const token = String(process.env.SUPERVISOR_TOKEN || '').trim();
  const attempts = [];
  const endpoints = [];
  if (token) endpoints.push({
    name: 'Supervisor-Core-proxy',
    url: HOME_ASSISTANT_WEBHOOK_BASE + encodeURIComponent(webhookId),
    headers: { Authorization: 'Bearer ' + token },
  });
  endpoints.push({
    name: 'Home-Assistant-direct',
    url: HOME_ASSISTANT_DIRECT_WEBHOOK_BASE + encodeURIComponent(webhookId),
    headers: {},
  });

  for (const endpoint of endpoints) {
    let response;
    try {
      response = await fetch(endpoint.url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', ...endpoint.headers },
        body,
        signal: AbortSignal.timeout(5000),
      });
    } catch (error) {
      const code = error.cause?.code || '';
      const cause = error.cause?.message || code || error.message;
      attempts.push(endpoint.name + ': ' + cause);
      if (code === 'ECONNREFUSED' || code === 'ENOTFOUND') continue;
      throw new Error('Home Assistant-webhook niet bereikbaar: ' + attempts.join('; '));
    }
    if (response.ok) return true;
    attempts.push(endpoint.name + ': HTTP ' + response.status);
    if (![400, 401, 403, 404, 405].includes(response.status)) break;
  }
  throw new Error('Home Assistant-webhook niet bereikbaar: ' + attempts.join('; '));
}

async function notifyOnce(states, key, state, title, message, buttonLabel = 'Agenda-check openen') {
  if (states[key] === state) return;
  const sent = await postDashboardWebhook({
    notification_id: 'niiniix_' + key.replace(/[^a-zA-Z0-9_-]/g, '_'),
    title,
    message,
    button_label: buttonLabel,
    button_path: '/app/b2819da0_niiniix_agenda_check',
  });
  if (sent) {
    states[key] = state;
    await writeJson(NOTIFICATION_STATE_FILE, states);
    console.log('DASHBOARD_MELDING | ' + state + ' | ' + key);
  }
}

async function notifyConnection(result, states) {
  if (result.state === 'LOGIN_REQUIRED' || result.state === 'VERBINDING_VERLOREN') {
    const site = result.site || 'agenda';
    const loginRequired = result.state === 'LOGIN_REQUIRED';
    await notifyOnce(
      states,
      'connection_' + site,
      loginRequired ? 'LOGIN_' + (result.loginReason || 'ONBEVESTIGD') : 'OFFLINE',
      loginRequired ? 'Inloggen bij ' + site : 'Agenda-verbinding onderbroken',
      loginRequired
        ? 'De Pi wacht op toegang tot ' + site + '. ' + (LOGIN_HELP[result.loginReason] || LOGIN_HELP.ONBEVESTIGD)
        : 'De Pi kan ' + site + ' nu niet bereiken en probeert het automatisch opnieuw.',
      loginRequired ? (site === 'SMG' ? 'SMG-login openen' : 'Website-login openen') : 'Pi-browser openen'
    );
    return;
  }
  if (result.state === 'SCANFOUT') {
    await notifyOnce(
      states,
      'connection_app',
      'ERROR',
      'Agenda-check heeft een fout',
      'De Pi kon de agenda-controle niet afronden. Er is geen automatische SMG-wijziging bevestigd. Open de Pi-browser of bekijk het logboek van NiiNiiX Agenda-check.'
    );
    return;
  }
  const previous = ['WordPress', 'SMG', 'app'].filter((site) =>
    /^(OFFLINE$|ERROR$|LOGIN_)/.test(states['connection_' + site] || '')
  );
  for (const site of previous) {
    await notifyOnce(
      states,
      'connection_' + site,
      'ONLINE',
      'Agenda-koppeling hersteld',
      'De verbinding met ' + site + ' is hersteld. De controles en eventuele ontbrekende toekomstige SMG-blokken worden hervat.'
    );
  }
}

async function notifyBookingResults(results, states) {
  for (const item of results) {
    if (item.status === 'GESLOTEN') {
      await notifyOnce(
        states,
        'booking_' + item.ref,
        'GESLOTEN',
        'Boeking automatisch in SMG gesloten',
        'Boeking ' + item.ref + ' op ' + item.date + ' van ' + item.start + ' tot ' +
          item.smgExpectedEnd + ' staat nu als Bezet in SMG, inclusief 30 minuten schoonmaaktijd.',
        'Agenda-check openen'
      );
    } else if (item.status === 'OK' &&
               states['booking_' + item.ref] &&
               states['booking_' + item.ref] !== 'GESLOTEN' &&
               states['booking_' + item.ref] !== 'OPGELOST') {
      await notifyOnce(
        states,
        'booking_' + item.ref,
        'OPGELOST',
        'SMG-blokkade gecontroleerd',
        'De afwijking bij boeking ' + item.ref + ' is opgelost. Het verwachte Bezet-blok staat nu in SMG.'
      );
    } else if (item.status === 'OVERLAP' ||
               item.status === 'DUBBELE_BLOKKADE' ||
               item.status === 'BOEKING_GEWIJZIGD' ||
               item.status === 'SLUITEN_MISLUKT') {
      await notifyOnce(
        states,
        'booking_' + item.ref,
        item.status,
        'SMG-tijdvak niet automatisch gesloten',
        'Boeking ' + item.ref + ' op ' + item.date + ' van ' + item.start + ' tot ' +
          item.smgExpectedEnd + ' vraagt controle. De app heeft bestaande SMG-events niet aangepast of verwijderd. Reden: ' +
          item.status + '.'
      );
    }
  }
}

async function scan(wpPage, smgPage, options = {}, attempts = new Map()) {
  const wp = await collectWebsiteBookings(wpPage, options, attempts);
  const readDay = (date) => readSmgDay(smgPage, date, options, attempts);
  if (!wp.ready) return { state: wp.state || 'VERBINDING_VERLOREN', site: 'WordPress', checked: 0, results: [] };
  if (wp.testRef && wp.bookings.length === 0) {
    return { state: 'TEST_REFERENCE_NOT_FOUND', site: 'WordPress', checked: 0, results: [], testRef: wp.testRef };
  }

  const now = new Date();
  const bookingsForScan = bookingsToCheck(wp.bookings, now);
  console.log('BOEKINGSSELECTIE | ' + bookingsForScan.length + ' te controleren | ' +
    (wp.bookings.length - bookingsForScan.length) + ' afgelopen overgeslagen');
  const today = localDateString(now);
  const todayInSmg = await readDay(today);
  if (!todayInSmg.ready) return { state: todayInSmg.state || 'VERBINDING_VERLOREN', site: 'SMG', checked: 0, results: [] };

  if (bookingsForScan.length === 0) {
    return { state: 'GEEN_BOEKINGEN', checked: 0, results: [] };
  }

  const snapshot = await readJson(SNAPSHOT_FILE, { byRef: {} });
  const previous = snapshot.byRef || {};
  const updated = { ...previous };
  const dayCache = new Map([[today, todayInSmg]]);
  const results = [];

  const byDate = new Map();
  for (const booking of bookingsForScan) {
    if (!byDate.has(booking.date)) byDate.set(booking.date, []);
    byDate.get(booking.date).push(booking);
  }

  for (const [date, bookings] of byDate) {
    let day = dayCache.get(date);
    if (!day) {
      day = await readDay(date);
      if (!day.ready) return { state: day.state || 'VERBINDING_VERLOREN', site: 'SMG', checked: results.length, results };
      dayCache.set(date, day);
    }

    for (const booking of bookings) {
      const window = expectedWindow(booking);
      const fingerprint = bookingFingerprint(booking);
      const priorFingerprint = previous[booking.ref];
      const changed = Boolean(priorFingerprint && priorFingerprint !== fingerprint);
      const matches = matchingBezet(day.events, booking, window);
      const protectedOverlap = hasProtectedOverlap(day.events, window, matches);
      let status = 'OK';

      if (matches.length > 1) {
        status = 'DUBBELE_BLOKKADE';
      } else if (changed) {
        status = 'BOEKING_GEWIJZIGD';
      } else if (protectedOverlap) {
        status = 'OVERLAP';
      } else if (matches.length === 1) {
        status = 'OK';
        updated[booking.ref] = fingerprint;
      } else if (bookingHasStarted(booking)) {
        status = 'VERLEDEN_BLOK_ONTBREEKT';
      } else {
        try {
          await createBezetEvent(smgPage, booking, window, options, attempts);
          status = 'GESLOTEN';
          updated[booking.ref] = fingerprint;
        } catch (error) {
          status = 'SLUITEN_MISLUKT';
          console.log('SMG_AANMAKEN_MISLUKT | ' + booking.ref + ' | ' + error.message);
        }
      }

      results.push({
        ref: booking.ref,
        date: booking.date,
        start: booking.start,
        bookingEnd: booking.end,
        smgExpectedEnd: window.end,
        status,
      });
      if (status === 'GESLOTEN' || status === 'SLUITEN_MISLUKT') {
        day = await readDay(date);
        if (!day.ready) {
          await writeJson(SNAPSHOT_FILE, { byRef: updated });
          return { state: day.state || 'VERBINDING_VERLOREN', site: 'SMG', checked: results.length, results };
        }
        dayCache.set(date, day);
      }
    }
  }

  await writeJson(SNAPSHOT_FILE, { byRef: updated });
  const issues = results.filter((item) =>
    !['OK', 'GESLOTEN', 'VERLEDEN_BLOK_ONTBREEKT'].includes(item.status)
  ).length;
  return {
    state: issues ? 'ACTIE_NODIG' : 'CONTROLEKLAAR',
    checked: results.length,
    issues,
    testRef: wp.testRef || undefined,
    results,
  };
}

async function openBrowserSession() {
  const { chromium } = require('playwright');
  const context = await chromium.launchPersistentContext(PROFILE, {
    headless: false,
    viewport: { width: 1366, height: 860 },
    args: ['--disable-dev-shm-usage'],
  });
  const pages = context.pages();
  const wpPage = pages[0] || await context.newPage();
  const smgPage = pages[1] || await context.newPage();
  const session = { context, wpPage, smgPage, crashed: false };
  for (const page of [wpPage, smgPage]) {
    page.once('crash', () => {
      session.crashed = true;
      console.log('PI_BROWSER_TAB_GECRASHT | nieuwe sessie bij volgende controle');
    });
  }
  await wpPage.goto(WP_BASE, { waitUntil: 'domcontentloaded' }).catch(() => {});
  await smgPage.goto(SMG_BASE, { waitUntil: 'domcontentloaded' }).catch(() => {});
  return session;
}

function browserSessionAlive(session) {
  if (!session || session.crashed) return false;
  try {
    const browser = session.context.browser();
    return !session.wpPage.isClosed() &&
      !session.smgPage.isClosed() &&
      (!browser || browser.isConnected());
  } catch {
    return false;
  }
}

const LOGIN_HELP = {
  GEGEVENS_ONTBREKEN: 'Vul de gebruikersnaam en het wachtwoord in de instellingen van de add-on in.',
  GEBRUIKERSNAAM_GEWEIGERD: 'De site herkent de gebruikersnaam niet. Controleer de gebruikersnaam in de instellingen van de add-on.',
  WACHTWOORD_GEWEIGERD: 'De site heeft het wachtwoord geweigerd. Controleer het wachtwoord in de instellingen van de add-on.',
  GEGEVENS_GEWEIGERD: 'De site heeft de inloggegevens geweigerd. Controleer de gebruikersnaam en het wachtwoord in de instellingen van de add-on.',
  EXTRA_CONTROLE: 'Open de Pi-browser om de extra inlogcontrole af te ronden.',
  FORMULIER_ONBEKEND: 'Open de Pi-browser om het inlogscherm te controleren.',
  ONBEVESTIGD: 'De agenda is nog niet bereikbaar. De Pi probeert het automatisch opnieuw.',
};

function loginFeedback(message) {
  if (/too many|te veel|captcha|two.factor|twee.factor|verification code|verificatiecode|one.time|authenticator/i.test(message)) return 'EXTRA_CONTROLE';
  if (/not registered|unknown username|unknown email|niet geregistreerd|onbekende gebruikersnaam|onbekend e.mailadres/i.test(message)) return 'GEBRUIKERSNAAM_GEWEIGERD';
  if (/(?:wachtwoord|password).*(?:incorrect|onjuist|verkeerd|niet correct)|(?:incorrect|wrong|onjuist|verkeerd) (?:password|wachtwoord)/i.test(message)) return 'WACHTWOORD_GEWEIGERD';
  if (/invalid credentials|credentials do not match|ongeldige inloggegevens|ongeldige combinatie/i.test(message)) return 'GEGEVENS_GEWEIGERD';
  return '';
}

async function submitLogin(page, origin, user, password) {
  if (new URL(page.url()).origin !== origin) return 'FORMULIER_ONBEKEND';
  const challenge = page.locator('input:is([autocomplete="one-time-code"],[name="otp"],[name="authcode"],[name="wfls-token"]):visible, iframe[title*="captcha" i]:visible');
  if (await challenge.count()) return 'EXTRA_CONTROLE';
  const form = page.locator('form:visible').filter({ has: page.locator('input[type="password"]:visible') });
  const smg = origin === new URL(SMG_BASE).origin;
  if (smg) {
    // SMG renders its sign-in form after DOMContentLoaded.
    await form.first().waitFor({ state: 'visible', timeout: 10000 }).catch(() => {});
    if (await challenge.count()) return 'EXTRA_CONTROLE';
  }
  if (await form.count() !== 1) return 'FORMULIER_ONBEKEND';
  const username = form.locator('input:is([type="email"],[type="text"],[autocomplete="username"]):visible');
  const secret = form.locator('input[type="password"]:visible');
  const submit = form.locator('button[type="submit"]:visible,input[type="submit"]:visible,button:not([type]):visible');
  if (await username.count() !== 1 || await secret.count() !== 1 || await submit.count() !== 1) return 'FORMULIER_ONBEKEND';
  const trusted = () => submit.evaluate((button, { expected, smg }) => {
    const form = button.form;
    if (location.origin !== expected || !form ||
        new URL(button.hasAttribute('formaction') ? button.formAction : form.action).origin !== expected) return false;
    if ((button.hasAttribute('formmethod') ? button.formMethod : form.method).toLowerCase() === 'post') return true;
    // The SMG SPA authenticates via JavaScript. Never allow native GET submission.
    if (!smg || location.pathname !== '/login' || form.hasAttribute('method') ||
        form.hasAttribute('action') || button.hasAttribute('formaction') ||
        button.hasAttribute('formmethod') || button.type !== 'submit' ||
        !/^(inloggen|log in|sign in)$/i.test(button.textContent.trim())) return false;
    form.addEventListener('submit', event => event.preventDefault(), { capture: true });
    return true;
  }, { expected: origin, smg });
  if (!(await trusted())) return 'FORMULIER_ONBEKEND';
  await username.fill(user);
  await secret.fill(password);
  if (!(await trusted())) return 'FORMULIER_ONBEKEND';
  const feedback = page.locator('#login_error:visible, .alert-danger:visible, .invalid-feedback:visible, [role="alert"]:visible');
  await submit.click({ timeout: 10000 });
  // Both a WordPress POST back to wp-login.php and an asynchronous login can finish on the same URL.
  await Promise.any([
    secret.waitFor({ state: 'hidden', timeout: 12000 }),
    feedback.first().waitFor({ state: 'visible', timeout: 12000 }),
    challenge.first().waitFor({ state: 'visible', timeout: 12000 }),
  ]).catch(() => {});
  if (new URL(page.url()).origin !== origin) return 'FORMULIER_ONBEKEND';
  if (await challenge.count()) return 'EXTRA_CONTROLE';
  return loginFeedback((await feedback.allInnerTexts()).join(' ').replace(/\s+/g, ' '));
}

async function ensureAgenda(page, site, url, isReady, options, attempts) {
  if (await isReady()) {
    attempts.delete(site);
    return true;
  }
  if (await pageFailureState(page) !== 'LOGIN_REQUIRED') return false;
  const wordpress = site === 'WordPress';
  const origin = new URL(wordpress ? WP_BASE : SMG_BASE).origin;
  const prefix = wordpress ? 'wordpress' : 'smg';
  const user = options[prefix + '_username'];
  const password = options[prefix + '_password'];
  const key = createHash('sha256').update(JSON.stringify([user, password])).digest('hex');
  const previous = attempts.get(site);
  if (previous?.key === key && Date.now() < previous.next) return false;
  const delay = previous?.key === key ? Math.min(previous.delay * 2, 3600000) : 60000;
  let reason = 'ONBEVESTIGD';
  try {
    reason = user && password ? await submitLogin(page, origin, user, password) : 'GEGEVENS_ONTBREKEN';
    if (!reason) {
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 });
      if (await isReady()) {
        attempts.delete(site);
        console.log('AGENDA_LOGIN_HERSTELD | ' + site);
        return true;
      }
      reason = 'ONBEVESTIGD';
    }
  } catch {
    reason = 'ONBEVESTIGD';
  }
  const pause = reason.endsWith('_GEWEIGERD') || reason === 'GEGEVENS_ONTBREKEN';
  const next = pause ? Infinity : Date.now() + (reason === 'EXTRA_CONTROLE' ? Math.max(delay, 1800000) : delay);
  attempts.set(site, { key, reason, next, delay });
  console.log('AGENDA_LOGIN | ' + site + ' | ' + reason);
  return false;
}

function manualScanTrigger(input) {
  let wake;
  const lines = require('node:readline').createInterface({ input });
  lines.on('line', line => {
    if (line.trim() === '"sync_agenda"') wake?.();
  });
  return function waitForNextScan(delay) {
    return new Promise(resolve => {
      function finish(manual) {
        clearTimeout(timer);
        wake = undefined;
        resolve(manual);
      }
      const timer = setTimeout(() => finish(false), Math.max(0, delay));
      wake = () => finish(true);
    });
  };
}

async function main() {
  console.log('Agenda-automatisering gestart. Alleen ontbrekende toekomstige Bezet-blokken voor eigen website- en handmatige boekingen worden aangemaakt. Bestaande SMG-events en WordPress-boekingen worden niet aangepast of verwijderd. Controle elke tien minuten.');
  const notificationStates = await readJson(NOTIFICATION_STATE_FILE, {});
  const attemptedLogins = new Map();
  let session = null;
  let retryDelay = 60 * 1000;
  const waitForNextScan = manualScanTrigger(process.stdin);
  let manual = false;
  let scheduledAt = 0;

  while (true) {
    const started = new Date().toISOString();
    let retrySoon = false;
    try {
      if (!browserSessionAlive(session)) {
        if (session) await session.context.close().catch(() => {});
        session = await openBrowserSession();
        console.log('PI_BROWSER_OPNIEUW_VERBONDEN | Chromium-sessie geopend');
      }
      const options = await readJson(OPTIONS_FILE, {});
      const result = await scan(session.wpPage, session.smgPage, options, attemptedLogins);
      if (result.state === 'LOGIN_REQUIRED') result.loginReason = attemptedLogins.get(result.site)?.reason;
      if (result.state === 'VERBINDING_VERLOREN' && retryDelay > 60000) {
        await session.context.close().catch(() => {});
        session = null;
      }
      const report = { checkedAt: started, ...result };
      await writeJson(STATUS_FILE, report);
      console.log(report.state + ' | ' + (report.checked || 0) + ' boekingen gecontroleerd' +
        (report.site ? ' | site ' + report.site : '') +
        (report.loginReason ? ' | ' + report.loginReason : '') +
        (report.testRef ? ' | tijdelijke test ' + report.testRef : '') + ' | ' + started);
      await notifyConnection(report, notificationStates).catch((error) =>
        console.log('DASHBOARD_MELDING_MISLUKT | ' + error.message)
      );
      await notifyBookingResults(report.results || [], notificationStates).catch((error) =>
        console.log('DASHBOARD_MELDING_MISLUKT | ' + error.message)
      );
      const connectionLost = ['LOGIN_REQUIRED', 'VERBINDING_VERLOREN', 'SCANFOUT'].includes(report.state);
      if (connectionLost) {
        retrySoon = true;
        console.log('OPNIEUW_PROBEREN | volgende poging over ' + Math.round(retryDelay / 1000) + ' seconden');
      } else {
        retryDelay = 60 * 1000;
      }
      for (const item of report.results || []) {
        if (!['OK', 'GESLOTEN', 'VERLEDEN_BLOK_ONTBREEKT'].includes(item.status)) {
          console.log(item.status + ' ' + item.ref + ' ' + item.date + ' ' + item.start + '-' +
            item.bookingEnd + '; verwacht SMG tot ' + item.smgExpectedEnd);
        } else if (item.status === 'GESLOTEN') {
          console.log('SMG_GESLOTEN ' + item.ref + ' ' + item.date + ' ' + item.start +
            '-' + item.smgExpectedEnd);
        }
      }
    } catch (error) {
      retrySoon = true;
      console.log('SCANFOUT | ' + error.message);
      await notifyConnection({ state: 'SCANFOUT' }, notificationStates).catch((notifyError) =>
        console.log('DASHBOARD_MELDING_MISLUKT | ' + notifyError.message)
      );
      console.log('OPNIEUW_PROBEREN | volgende poging over ' + Math.round(retryDelay / 1000) + ' seconden');
    }
    const now = Date.now();
    if (!manual || now >= scheduledAt) scheduledAt = now + (retrySoon ? retryDelay : INTERVAL_MS);
    retryDelay = retrySoon ? Math.min(retryDelay * 2, INTERVAL_MS) : 60000;
    manual = await waitForNextScan(scheduledAt - now);
    if (manual) console.log('Handmatige agendasynchronisatie gestart.');
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error('FATAAL | ' + error.message);
    process.exit(1);
  });
}

module.exports = {
  manualScanTrigger,
  ensureAgenda,
  loginFeedback,
  addDays,
  bookingsToCheck,
  expectedWindow,
  inferSmgEventEnds,
  isAvailabilityEvent,
  isValidDate,
  monthList,
  matchingBezet,
  parseBookingRow,
  smgDateFromAriaLabel,
  smgTimeTokens,
  sourceMatchesBookingRow,
};

