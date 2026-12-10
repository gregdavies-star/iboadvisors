/* ==========================================================================
   Blackout-date tests (no dependencies, no network).

     npm run test:blackout

   Covers the dated blackout in api/_scheduler.js (default closes 11-16 Dec, 19 Dec - 3 Jan
   and, until 4 Jan, 16 Jan on; America/New_York, both ends inclusive): range parsing and boundaries, the
   hasMore hint, and that all four scheduler endpoints refuse a blacked-out
   time while still offering and booking times outside it. HubSpot is replaced
   by a fake globalThis.fetch. Run test-scheduler.mjs for everything else.
   ========================================================================== */
import assert from 'node:assert/strict';

process.env.IBO_HUBSPOT_SERVICE_KEY = 'test-token';
process.env.PARTNER_SESSION_SECRET = 'test-secret-test-secret';
const errors = [];
const realError = console.error;
console.error = (...a) => errors.push(a.join(' '));

// 1. The shipped default, on a module instance of its own.
delete process.env.IBO_BLACKOUT;
const def = await import('../api/_scheduler.js?default');
// 2. A malformed override falls back to the default.
process.env.IBO_BLACKOUT = 'next week please';
const bad = await import('../api/_scheduler.js?bad');
// 3. A blackout around "now", so the handlers (which use the real clock) can be driven.
const HALF = 1800000;
const DAY = 86400000;
const MIN = 60000;
const now = Date.now();
const etDate = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
// the second range always ends in a later month, so the hasMore hint is on for the current month
process.env.IBO_BLACKOUT = `${etDate(now + DAY)}/${etDate(now + 10 * DAY)},${etDate(now + 45 * DAY)}/${etDate(now + 46 * DAY)}`;
const sched = await import('../api/_scheduler.js');
const book = await import('../api/book.js');
const partnerBook = await import('../api/partner-book.js');
const partnerAvailability = await import('../api/partner-availability.js');
const availability = await import('../api/availability.js');
const { LINKS, EBITDA_PROPERTY, LINK_BANDS } = sched;

let passed = 0;
const failures = [];
async function test(name, fn) {
  try { await fn(); passed++; console.log(`  ok  ${name}`); } catch (err) {
    failures.push(name);
    console.log(`  FAIL ${name}\n       ${err && err.stack ? err.stack.split('\n').slice(0, 3).join('\n       ') : err}`);
  }
}

const realFetch = globalThis.fetch;
let calls = [];
const jsonResponse = (status, body) => {
  const text = body === undefined ? '' : JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, json: async () => JSON.parse(text), text: async () => text };
};
function useFetch(routes) {
  calls = [];
  globalThis.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method || 'GET', body: init.body ? JSON.parse(init.body) : undefined });
    for (const [match, respond] of routes) if (match(String(url), init)) return respond(String(url), init);
    throw new Error(`unexpected fetch ${init.method || 'GET'} ${url}`);
  };
}
const isContactSearch = (u) => u.includes('/crm/v3/objects/contacts/search');
const isAvailability = (u) => u.includes('/availability-page/');
const isBookPost = (u, i) => i.method === 'POST' && u.startsWith(sched.SCHEDULER_BASE + '?');
const isDetails = (u, i) => (i.method || 'GET') === 'GET' && u.startsWith(sched.SCHEDULER_BASE + '/') && !isAvailability(u);
const details = { linkId: 1, customParams: { startTimeIncrementMinutes: 30, formFields: [{ name: EBITDA_PROPERTY, label: 'EBITDA', isRequired: true, enumeratedValues: LINK_BANDS }] } };
const detailsResponse = () => (u) => (/[?&]timezone=[^&]+/.test(u) ? jsonResponse(200, details) : jsonResponse(400, {}));
const availabilityBody = (starts, hasMore = false) => ({
  linkAvailability: {
    linkAvailabilityByDuration: { 1800000: { meetingDurationMillis: HALF, availabilities: starts.map((s) => ({ startMillisUtc: s, endMillisUtc: s + HALF })) } },
    hasMore,
  },
});

const quiet = { warn: console.warn, info: console.info, error: realError };
console.warn = () => {}; console.info = () => {};
console.log = (...a) => process.stdout.write(a.join(' ') + '\n');

function fakeReq(body) {
  return { method: 'POST', headers: { 'content-type': 'application/json', host: 'www.iboadvisors.com', origin: 'https://www.iboadvisors.com' }, body };
}
function fakeRes() {
  return { statusCode: 0, headers: {}, raw: '', setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, end(s) { this.raw = s; }, get json() { return JSON.parse(this.raw); } };
}

const inside = Math.ceil((now + 3 * DAY) / HALF) * HALF; // inside the around-now blackout
const outside = Math.ceil((now + 20 * DAY) / HALF) * HALF; // after it
const before = Math.ceil((now + 3 * 3600000) / HALF) * HALF; // today, before it starts

console.log('blackout tests');

// ---- the shipped default ----
await test('default blackout: three ranges, the last a cap that ends 5 Jan 2027 00:00 ET', () => {
  assert.equal(def.BLACKOUTS.length, 3);
  const iso = (ms) => new Date(ms).toISOString();
  const [a, b, c] = def.BLACKOUTS;
  assert.equal(iso(a.start), '2026-12-11T05:00:00.000Z');
  assert.equal(iso(a.end), '2026-12-17T05:00:00.000Z');
  assert.equal(iso(b.start), '2026-12-19T05:00:00.000Z');
  assert.equal(iso(b.end), '2027-01-04T05:00:00.000Z');
  assert.equal(iso(c.start), '2027-01-16T05:00:00.000Z');
  assert.equal(iso(c.until), '2027-01-05T05:00:00.000Z');
  assert.equal(a.until, undefined);
});
await test('default: Dec 10, 17, 18 and Jan 4-15 are open; Dec 11-16, Dec 19 - Jan 3 and Jan 16+ are not (while the cap is active)', () => {
  const t = (iso) => Date.parse(iso);
  const now = t('2026-12-10T14:00:00Z');
  const open = ['2026-12-10T20:00:00Z', '2026-12-17T15:00:00Z', '2026-12-18T23:30:00Z' /* 6:30 PM ET */, '2026-12-18T04:59:00Z' /* Dec 17 23:59 ET */, '2027-01-04T05:00:00Z', '2027-01-15T23:30:00Z'];
  const shut = ['2026-12-11T05:00:00Z', '2026-12-14T15:00:00Z', '2026-12-17T04:59:00Z' /* Dec 16 23:59 ET */, '2026-12-19T05:00:00Z', '2026-12-24T15:00:00Z', '2027-01-03T23:00:00Z', '2027-01-04T04:30:00Z', '2027-01-16T05:00:00Z', '2027-02-01T15:00:00Z'];
  for (const iso of open) assert.equal(def.inBlackout(t(iso), def.BLACKOUTS, now), false, iso);
  for (const iso of shut) assert.equal(def.inBlackout(t(iso), def.BLACKOUTS, now), true, iso);
});
await test('default: the cap switches itself off on Jan 5 (Jan 16+ opens; closed ranges stay expired)', () => {
  const t = (iso) => Date.parse(iso);
  assert.equal(def.inBlackout(t('2027-01-20T15:00:00Z'), def.BLACKOUTS, t('2027-01-04T22:00:00Z')), true); // Jan 4 evening: still capped
  assert.equal(def.inBlackout(t('2027-01-20T15:00:00Z'), def.BLACKOUTS, t('2027-01-05T05:00:00Z')), false); // Jan 5 00:00 ET: moving window
  assert.equal(def.inBlackout(t('2027-01-20T15:00:00Z'), def.BLACKOUTS, t('2027-01-05T15:00:00Z')), false);
});
await test('extractSlots drops blacked-out starts (and explicit options.blackouts overrides the default)', () => {
  const t = (iso) => Date.parse(iso);
  const starts = [t('2026-12-10T20:00:00Z'), t('2026-12-14T15:00:00Z'), t('2026-12-17T15:00:00Z')];
  const data = availabilityBody(starts);
  const ref = t('2026-12-10T14:00:00Z');
  assert.deepEqual(def.extractSlots(data, ref, { halfHourOnly: true }).map((s) => s.start), [starts[0], starts[2]]);
  assert.deepEqual(def.extractSlots(data, ref, { halfHourOnly: true, blackouts: [] }).map((s) => s.start), starts);
});
await test('a malformed IBO_BLACKOUT is reported and the default is used', () => {
  assert.deepEqual(bad.BLACKOUTS, def.BLACKOUTS);
  assert.ok(errors.some((e) => e.includes('IBO_BLACKOUT')));
});

// ---- parsing ----
await test('parseBlackouts: none/empty, several ranges, DST day, malformed', () => {
  assert.deepEqual(def.parseBlackouts('none'), []);
  assert.deepEqual(def.parseBlackouts(''), []);
  const two = def.parseBlackouts('2026-11-30/2026-12-07, 2026-12-24/2026-12-26');
  assert.equal(two.length, 2);
  // 14 Mar 2027 is the spring-forward day: 23 hours long
  const [dst] = def.parseBlackouts('2027-03-14/2027-03-14');
  assert.equal(new Date(dst.start).toISOString(), '2027-03-14T05:00:00.000Z');
  assert.equal(new Date(dst.end).toISOString(), '2027-03-15T04:00:00.000Z');
  // '@date' makes a cap that applies through that day, inclusive
  const [cap] = def.parseBlackouts('2027-01-16/2027-12-31@2027-01-04');
  assert.equal(new Date(cap.until).toISOString(), '2027-01-05T05:00:00.000Z');
  for (const s of ['2027-01-16/2027-12-31@2027-02-30', '2027-01-16/2027-12-31@soon', '2027-01-16/2027-12-31@']) {
    assert.equal(def.parseBlackouts(s), null, s);
  }
  for (const s of ['soon', '2026-12-07/2026-11-30', '2026-11-30', '2026-13-01/2026-13-02', '2026-02-30/2026-03-02', '2026-11-30/2026-12-07;x']) {
    assert.equal(def.parseBlackouts(s), null, s);
  }
});

// ---- the hasMore hint ----
await test('hasMore hint (default blackout): Dec opens onto Jan, Jan does not open onto Feb, no dead ends', () => {
  const tz = 'America/New_York';
  const dec10 = Date.parse('2026-12-10T15:00:00Z');
  const dec19 = Date.parse('2026-12-19T15:00:00Z');
  const jan4 = Date.parse('2027-01-04T15:00:00Z');
  const jan5 = Date.parse('2027-01-05T15:00:00Z');
  for (const now of [dec10, dec19]) {
    assert.equal(def.blackoutImpliesMore(now, tz, 0), true); // Dec asked: closed range ends in Jan
    assert.equal(def.blackoutImpliesMore(now, tz, 1), false); // Jan asked: nothing later is hinted
    assert.equal(def.capEndsMonth(now, tz, 0), false); // Jan is still to come
    assert.equal(def.capEndsMonth(now, tz, 1), true); // the cap starts Jan 16: ignore HubSpot's hasMore for Jan
  }
  assert.equal(def.blackoutImpliesMore(jan4, tz, 0), false); // Jan asked on Jan 4: closed ranges are over
  assert.equal(def.capEndsMonth(jan4, tz, 0), true);
  assert.equal(def.capEndsMonth(jan5, tz, 0), false); // cap over: HubSpot's hasMore is back in charge
  assert.equal(def.blackoutImpliesMore(jan5, tz, 0), false);
  assert.equal(def.blackoutImpliesMore(dec10, tz, 0, []), false);
});
await test('blackoutImpliesMore: a plain blackout ending in a later month hints; one ending in the same month does not', () => {
  const tz = 'America/New_York';
  const r = def.parseBlackouts('2026-11-30/2026-12-07');
  const nov24 = Date.parse('2026-11-24T15:00:00Z');
  assert.equal(def.blackoutImpliesMore(nov24, tz, 0, r), true);
  assert.equal(def.blackoutImpliesMore(nov24, tz, 1, r), false);
});

// ---- endpoints ----
await test('fetchAvailability: drops the blacked-out slot, keeps the others, and says hasMore even when HubSpot does not', async () => {
  useFetch([[isAvailability, () => jsonResponse(200, availabilityBody([before, inside, outside], false))]]);
  const r = await sched.fetchAvailability('t', 'America/New_York', 0, { slug: LINKS.team.slug, halfHourOnly: true });
  assert.deepEqual(r.slots.map((s) => s.start), [before, outside]);
  assert.equal(r.hasMore, true);
});
await test('/api/availability: both calendars hide the blacked-out slot', async () => {
  for (const [band, cal] of [['%245M%20-%20%2410M', 'team'], ['%2420M%2B', 'michael']]) {
    useFetch([[isAvailability, () => jsonResponse(200, availabilityBody([inside, outside]))], [isDetails, detailsResponse()]]);
    const res = fakeRes();
    await availability.default({ method: 'GET', url: `/api/availability?band=${band}` }, res);
    assert.equal(res.statusCode, 200, res.raw);
    assert.equal(res.json.calendar, cal);
    assert.deepEqual(res.json.slots.map((s) => s.start), [outside]);
    assert.equal(res.json.hasMore, true);
    assert.deepEqual(Object.keys(res.json.slots[0]).sort(), ['end', 'start']);
  }
});
await test('/api/partner-availability hides the blacked-out slot', async () => {
  useFetch([[isAvailability, () => jsonResponse(200, availabilityBody([inside, outside]))]]);
  const res = fakeRes();
  await partnerAvailability.default({ method: 'GET', url: '/api/partner-availability' }, res);
  assert.equal(res.statusCode, 200, res.raw);
  assert.deepEqual(res.json.slots.map((s) => s.start), [outside]);
  assert.equal(res.json.hasMore, true);
});

const bookBody = (startTime) => ({
  startTime, timezone: 'America/New_York', band: '$5M - $10M', firstName: 'Jane', lastName: 'Doe', email: 'jane@example.com', answers: {},
});
const partnerBody = (startTime) => ({
  startTime, timezone: 'America/Chicago',
  client: { firstName: 'Jane', lastName: 'Doe', email: 'jane@example.com' },
  partner: { name: 'Pat Partner', email: 'pat@example.com', cell: '' }, ebitdaBand: '$3M - $5M',
});
const organizer = { postResponse: { organizer: { email: 'darren@iboadvisors.com' } } };
const noBookPost = (c) => c.method === 'POST' && !isContactSearch(c.url);

await test('/api/book: a blacked-out start is 409 slot_unavailable and nothing is booked, even if HubSpot offers it', async () => {
  useFetch([
    [isContactSearch, () => jsonResponse(403, {})],
    [isAvailability, () => jsonResponse(200, availabilityBody([inside, outside]))],
    [isDetails, detailsResponse()],
    [isBookPost, () => { throw new Error('must not book'); }],
  ]);
  const res = fakeRes();
  await book.default(fakeReq(bookBody(inside)), res);
  assert.equal(res.statusCode, 409, res.raw);
  assert.equal(res.json.error, 'slot_unavailable');
  assert.ok(!calls.some(noBookPost));
});
await test('/api/book: a start outside the blackout still books, payload unchanged', async () => {
  useFetch([
    [isContactSearch, () => jsonResponse(403, {})],
    [isAvailability, () => jsonResponse(200, availabilityBody([inside, outside]))],
    [isDetails, detailsResponse()],
    [isBookPost, () => jsonResponse(200, organizer)],
  ]);
  const res = fakeRes();
  await book.default(fakeReq(bookBody(outside)), res);
  assert.equal(res.statusCode, 200, res.raw);
  assert.equal(res.json.calendar, 'team');
  assert.equal(res.json.hubspot.organizer.email, 'darren@iboadvisors.com');
  const post = calls.find(noBookPost);
  assert.deepEqual(post.body, {
    slug: LINKS.team.slug, duration: HALF, startTime: outside, email: 'jane@example.com', firstName: 'Jane', lastName: 'Doe',
    timezone: 'America/New_York', locale: 'en-us', formFields: [{ name: EBITDA_PROPERTY, value: '$5M - $10M' }],
  });
});
await test('/api/book: the Michael-only route is blacked out too', async () => {
  useFetch([
    [isContactSearch, () => jsonResponse(403, {})],
    [isAvailability, () => jsonResponse(200, availabilityBody([inside]))],
    [isDetails, detailsResponse()],
    [isBookPost, () => { throw new Error('must not book'); }],
  ]);
  const b = bookBody(inside); b.band = '$20M+';
  const res = fakeRes();
  await book.default(fakeReq(b), res);
  assert.equal(res.statusCode, 409, res.raw);
  assert.ok(calls.some((c) => isAvailability(c.url) && c.url.includes(encodeURIComponent(LINKS.michael.slug))));
  assert.ok(!calls.some(noBookPost));
});
await test('/api/partner-book: a blacked-out start is 409, an open one books with the partner as guest', async () => {
  // The rep comes from the session cookie (see api/_partner.js).
  const { sessionCookie } = await import('../api/_partner.js');
  const cookie = sessionCookie('pat@example.com', true).split(';')[0];
  const partnerReq = (body) => ({ ...fakeReq(body), headers: { ...fakeReq(body).headers, cookie } });
  useFetch([
    [isContactSearch, () => jsonResponse(200, { results: [] })],
    [isAvailability, () => jsonResponse(200, availabilityBody([inside, outside]))],
    [isBookPost, () => { throw new Error('must not book'); }],
  ]);
  const res = fakeRes();
  await partnerBook.default(partnerReq(partnerBody(inside)), res);
  assert.equal(res.statusCode, 409, res.raw);
  assert.equal(res.json.error, 'slot_unavailable');
  assert.ok(!calls.some((c) => c.method === 'POST' && isBookPost(c.url, c)));

  useFetch([
    [isContactSearch, () => jsonResponse(200, { results: [] })],
    [isAvailability, () => jsonResponse(200, availabilityBody([inside, outside]))],
    [isBookPost, () => jsonResponse(200, { postResponse: { organizer: { email: 'michael@iboadvisors.com' } } })],
  ]);
  const ok = fakeRes();
  await partnerBook.default(partnerReq(partnerBody(outside)), ok);
  assert.equal(ok.statusCode, 200, ok.raw);
  const post = calls.find((c) => isBookPost(c.url, c));
  assert.equal(post.body.slug, 'michael-chasen/ibo-discussion');
  assert.deepEqual(post.body.guestEmails, ['pat@example.com']);
  assert.equal(post.body.startTime, outside);
});

globalThis.fetch = realFetch;
Object.assign(console, quiet);
console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);
