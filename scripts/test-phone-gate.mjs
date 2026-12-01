/* ==========================================================================
   Cell-phone gate and booking funnel tests (no dependencies, no network).

     npm run test:phone

   Covers: /api/book with IBO_REQUIRE_PHONE on and off (missing_phone before
   anything reaches HubSpot, the number answering the link's phone question,
   validation), the `booked` event forwarded to the dashboard (and a
   dashboard failure never affecting the booking), /api/availability's
   requirePhone flag, /api/book-event's validation, and that the partner
   booking is untouched by the switch. HubSpot and the dashboard are a fake
   globalThis.fetch.
   ========================================================================== */
import assert from 'node:assert/strict';

process.env.IBO_HUBSPOT_SERVICE_KEY = 'test-token';
process.env.IBO_BLACKOUT = 'none';
process.env.BOOKING_EVENT_SECRET = 'event-secret';
process.env.BOOKING_EVENTS_URL = 'https://dash.test/dashboard/api/booking-events';

const sched = await import('../api/_scheduler.js');
const book = await import('../api/book.js');
const availability = await import('../api/availability.js');
const bookEvent = await import('../api/book-event.js');
const partnerBook = await import('../api/partner-book.js');
const events = await import('../api/_events.js');
const { EBITDA_PROPERTY, LINK_BANDS } = sched;

let passed = 0;
const failures = [];
async function test(name, fn) {
  try {
    await fn();
    passed++;
    log(`  ok  ${name}`);
  } catch (err) {
    failures.push(name);
    log(`  FAIL ${name}\n       ${err && err.stack ? err.stack.split('\n').slice(0, 3).join('\n       ') : err}`);
  }
}

const realFetch = globalThis.fetch;
let calls = [];
function jsonResponse(status, body) {
  const text = body === undefined ? '' : JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, json: async () => JSON.parse(text), text: async () => text };
}
function useFetch(routes) {
  calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET', headers: init.headers || {}, body: init.body ? JSON.parse(init.body) : undefined });
    for (const [match, respond] of routes) if (match(String(url), init)) return respond(String(url), init);
    throw new Error(`unexpected fetch ${init.method || 'GET'} ${url}`);
  };
}
const isContactSearch = (u) => u.includes('/crm/v3/objects/contacts/search');
const isAvailability = (u) => u.includes('/availability-page/');
const isBookPost = (u, i) => i.method === 'POST' && u.startsWith(sched.SCHEDULER_BASE + '?');
const isDetails = (u, i) => (i.method || 'GET') === 'GET' && u.startsWith(sched.SCHEDULER_BASE + '/') && !isAvailability(u);
const isDashboard = (u) => u.startsWith('https://dash.test/');

console.warn = () => {}; console.info = () => {}; console.error = () => {};
const log = (...a) => process.stdout.write(a.join(' ') + '\n');

const HALF = 1800000;
const base = Math.ceil((Date.now() + 2 * 86400000) / HALF) * HALF;

function availabilityBody(starts) {
  return {
    linkAvailability: {
      linkAvailabilityByDuration: {
        1800000: { meetingDurationMillis: 1800000, availabilities: starts.map((s) => ({ startMillisUtc: s, endMillisUtc: s + HALF })) },
      },
      hasMore: false,
    },
  };
}
// Michael's link as it is live: an optional mobilephone question.
const MICHAEL_DETAILS = {
  linkId: 1,
  customParams: {
    formFields: [
      { label: 'Mobile Phone Number', name: 'mobilephone', fieldType: 'phonenumber', isRequired: false },
      { label: 'EBITDA', name: EBITDA_PROPERTY, fieldType: 'enumeration', isRequired: true, enumeratedValues: [...LINK_BANDS, '$3M - $10M', '$10M+'] },
    ],
  },
};
// The round robin as it is live: no custom questions.
const TEAM_DETAILS = { linkId: 2, customParams: { formFields: [] } };

function fakeReq(body, headers = {}, method = 'POST') {
  return {
    method,
    headers: { 'content-type': 'application/json', host: 'www.iboadvisors.com', origin: 'https://www.iboadvisors.com', 'x-forwarded-for': '203.0.113.9', ...headers },
    body,
  };
}
function fakeRes() {
  return {
    statusCode: 0, headers: {}, raw: '',
    setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
    end(s) { this.raw = s || ''; },
    get json() { return JSON.parse(this.raw); },
  };
}
function bookBody(extra = {}) {
  return {
    startTime: base, timezone: 'America/New_York', band: '$10M+',
    firstName: 'Pat', lastName: 'Owner', email: 'pat@example.com', ...extra,
  };
}
function bookingRoutes(details, dashboard = () => jsonResponse(204)) {
  return [
    [isContactSearch, () => jsonResponse(403, {})],
    [isAvailability, () => jsonResponse(200, availabilityBody([base]))],
    [isDetails, () => jsonResponse(200, details)],
    [isBookPost, () => jsonResponse(200, { postResponse: { organizer: { email: 'michael@iboadvisors.com' }, timerange: { start: base, end: base + HALF } } })],
    [isDashboard, dashboard],
  ];
}

log('cell-phone gate tests');

await test('gate on: no phone -> 400 missing_phone and HubSpot is never called', async () => {
  process.env.IBO_REQUIRE_PHONE = '1';
  useFetch(bookingRoutes(MICHAEL_DETAILS));
  const res = fakeRes();
  await book.default(fakeReq(bookBody()), res);
  assert.equal(res.statusCode, 400);
  assert.equal(res.json.error, 'missing_phone');
  assert.equal(calls.length, 0);
});

await test('gate on: a short number is invalid_request, not booked', async () => {
  process.env.IBO_REQUIRE_PHONE = 'true';
  useFetch(bookingRoutes(MICHAEL_DETAILS));
  const res = fakeRes();
  await book.default(fakeReq(bookBody({ phone: '555-1234' })), res);
  assert.equal(res.statusCode, 400);
  assert.equal(res.json.error, 'invalid_request');
  assert.ok(res.json.details.some((d) => d.startsWith('phone')));
  assert.equal(calls.filter((c) => isBookPost(c.url, c)).length, 0);
});

await test('gate on: the phone answers mobilephone; booked event carries sid, names, host, no phone', async () => {
  process.env.IBO_REQUIRE_PHONE = 'on';
  useFetch(bookingRoutes(MICHAEL_DETAILS));
  const res = fakeRes();
  await book.default(fakeReq(bookBody({ phone: '(212) 555-0100', sid: 'abcdef123456' })), res);
  assert.equal(res.statusCode, 200, res.raw);
  const post = calls.find((c) => isBookPost(c.url, c));
  assert.deepEqual(post.body.formFields, [
    { name: 'mobilephone', value: '(212) 555-0100' },
    { name: EBITDA_PROPERTY, value: '$10M+' },
  ]);
  const dash = calls.find((c) => isDashboard(c.url));
  assert.ok(dash, 'booked event forwarded');
  assert.equal(dash.headers.Authorization, 'Bearer event-secret');
  const [ev] = dash.body.events;
  assert.equal(ev.event, 'booked');
  assert.equal(ev.sid, 'abcdef123456');
  assert.equal(ev.email, 'pat@example.com');
  assert.equal(ev.firstName, 'Pat');
  assert.equal(ev.calendar, 'michael');
  assert.equal(ev.host, 'michael@iboadvisors.com');
  assert.equal(ev.slotStart, base);
  assert.equal(ev.gateOn, true);
  assert.ok(!JSON.stringify(dash.body).includes('555-0100'), 'the phone number is never sent to the dashboard');
});

await test('gate off: booking without a phone still works (and gets a server sid)', async () => {
  process.env.IBO_REQUIRE_PHONE = '';
  useFetch(bookingRoutes(MICHAEL_DETAILS));
  const res = fakeRes();
  await book.default(fakeReq(bookBody()), res);
  assert.equal(res.statusCode, 200, res.raw);
  const post = calls.find((c) => isBookPost(c.url, c));
  assert.deepEqual(post.body.formFields, [{ name: EBITDA_PROPERTY, value: '$10M+' }]);
  const ev = calls.find((c) => isDashboard(c.url)).body.events[0];
  assert.match(ev.sid, /^server-/);
  assert.equal(ev.gateOn, false);
});

await test('a dashboard failure or timeout never affects the booking', async () => {
  process.env.IBO_REQUIRE_PHONE = '1';
  useFetch(bookingRoutes(MICHAEL_DETAILS, () => { throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }); }));
  const res = fakeRes();
  await book.default(fakeReq(bookBody({ phone: '2125550100' })), res);
  assert.equal(res.statusCode, 200, res.raw);
  assert.equal(res.json.ok, true);
});

await test('no BOOKING_EVENT_SECRET: nothing is forwarded', async () => {
  const saved = process.env.BOOKING_EVENT_SECRET;
  delete process.env.BOOKING_EVENT_SECRET;
  process.env.IBO_REQUIRE_PHONE = '1';
  useFetch(bookingRoutes(MICHAEL_DETAILS));
  const res = fakeRes();
  await book.default(fakeReq(bookBody({ phone: '2125550100' })), res);
  process.env.BOOKING_EVENT_SECRET = saved;
  assert.equal(res.statusCode, 200);
  assert.equal(calls.filter((c) => isDashboard(c.url)).length, 0);
});

await test('team link without a phone question still books (number cannot be stored there)', async () => {
  process.env.IBO_REQUIRE_PHONE = '1';
  useFetch(bookingRoutes(TEAM_DETAILS));
  const res = fakeRes();
  await book.default(fakeReq(bookBody({ band: '$3M - $10M', phone: '2125550100' })), res);
  assert.equal(res.statusCode, 200, res.raw);
  const post = calls.find((c) => isBookPost(c.url, c));
  assert.equal(post.body.slug, sched.LINKS.team.slug);
  assert.deepEqual(post.body.formFields, []);
});

await test('buildFormFields: unknown questions send the phone as mobilephone; a phone question takes it', async () => {
  assert.deepEqual(book.buildFormFields(null, {}, null, '2125550100'), { missing: [], formFields: [{ name: 'mobilephone', value: '2125550100' }] });
  const q = [{ name: 'phone', label: 'Phone', required: true, type: 'text', options: [] }];
  assert.deepEqual(book.buildFormFields(q, {}, null, '2125550100'), { missing: [], formFields: [{ name: 'phone', value: '2125550100' }] });
  assert.deepEqual(book.buildFormFields(q, {}, null, null), { missing: ['phone'], formFields: [] });
});

await test('availability reports requirePhone from the switch', async () => {
  for (const [value, expected] of [['1', true], ['', false], ['off', false]]) {
    process.env.IBO_REQUIRE_PHONE = value;
    useFetch(bookingRoutes(MICHAEL_DETAILS));
    const res = fakeRes();
    await availability.default({ method: 'GET', headers: {}, query: { timezone: 'America/New_York', band: '$10M+' } }, res);
    assert.equal(res.statusCode, 200, res.raw);
    assert.equal(res.json.requirePhone, expected);
  }
});

await test('partner booking ignores the switch (no phone needed)', async () => {
  process.env.IBO_REQUIRE_PHONE = '1';
  useFetch(bookingRoutes(MICHAEL_DETAILS));
  const res = fakeRes();
  await partnerBook.default(fakeReq({
    startTime: base, timezone: 'America/New_York',
    client: { firstName: 'Cli', lastName: 'Ent', email: 'client@example.com', exactEbitda: '12000000' },
    partner: { firstName: 'Par', lastName: 'Tner', email: 'partner@example.com' },
  }), res);
  assert.notEqual(res.json.error, 'missing_phone', res.raw);
  assert.equal(calls.filter((c) => isDashboard(c.url)).length, 0, 'partner bookings send no funnel events');
});

log('book-event tests');

await test('book-event: forwards a valid browser event, drops unknown fields', async () => {
  bookEvent.resetEventLimits();
  useFetch([[isDashboard, () => jsonResponse(204)]]);
  const res = fakeRes();
  await bookEvent.default(fakeReq({
    sid: 'abcdef123456', event: 'phone_step_shown', src: 'modal', email: 'Pat@Example.com', firstName: 'Pat',
    calendar: 'team', gateOn: true, phoneFromForm: false, slotStart: base, phone: '2125550100', junk: 'x',
  }), res);
  assert.equal(res.statusCode, 204);
  const ev = calls[0].body.events[0];
  assert.equal(ev.event, 'phone_step_shown');
  assert.equal(ev.email, 'pat@example.com');
  assert.equal(ev.phone, undefined);
  assert.equal(ev.junk, undefined);
  assert.ok(ev.occurredAt > 0);
});

await test('book-event: refuses booked, bad sid, cross-origin, non-JSON and GET', async () => {
  bookEvent.resetEventLimits();
  useFetch([[isDashboard, () => jsonResponse(204)]]);
  for (const body of [{ sid: 'abcdef123456', event: 'booked' }, { sid: 'bad id!', event: 'confirm_clicked' }, { event: 'confirm_clicked' }]) {
    const res = fakeRes();
    await bookEvent.default(fakeReq(body), res);
    assert.equal(res.statusCode, 400, JSON.stringify(body));
  }
  let res = fakeRes();
  await bookEvent.default(fakeReq({ sid: 'abcdef123456', event: 'confirm_clicked' }, { origin: 'https://evil.example' }), res);
  assert.equal(res.statusCode, 403);
  res = fakeRes();
  await bookEvent.default(fakeReq({ sid: 'abcdef123456', event: 'confirm_clicked' }, { 'content-type': 'text/plain' }), res);
  assert.equal(res.statusCode, 415);
  res = fakeRes();
  await bookEvent.default(fakeReq(undefined, {}, 'GET'), res);
  assert.equal(res.statusCode, 405);
  assert.equal(calls.length, 0);
});

await test('book-event: per-IP cap', async () => {
  bookEvent.resetEventLimits();
  useFetch([[isDashboard, () => jsonResponse(204)]]);
  let last;
  for (let i = 0; i < 61; i++) {
    last = fakeRes();
    await bookEvent.default(fakeReq({ sid: 'abcdef123456', event: 'confirm_clicked' }), last);
  }
  assert.equal(last.statusCode, 429);
});

await test('normaliseEvent: server may send booked; browser list excludes it', async () => {
  assert.equal(events.normaliseEvent({ sid: 'abcdef123456', event: 'booked' }), null);
  assert.equal(events.normaliseEvent({ sid: 'abcdef123456', event: 'booked' }, events.FUNNEL_EVENTS).event, 'booked');
});

globalThis.fetch = realFetch;
log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);
