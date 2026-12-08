/* ==========================================================================
   /partnerschedule rep-flow API tests (no dependencies, no network).

     npm run test:partner

   Covers api/_partner.js (code challenge, session cookie, opportunity
   status), /api/partner-session (start / verify / register / check_client)
   and /api/partner-book follow-ups (ownership, eligibility, who books,
   guests, the client association when the rep books alone). HubSpot and
   Resend are replaced by a fake globalThis.fetch.
   ========================================================================== */
import assert from 'node:assert/strict';

process.env.IBO_HUBSPOT_SERVICE_KEY = 'test-token';
process.env.IBO_BLACKOUT = 'none';
process.env.PARTNER_SESSION_SECRET = 'test-secret-test-secret';
process.env.RESEND_API_KEY = 'test-resend';

const P = await import('../api/_partner.js');
const session = (await import('../api/partner-session.js')).default;
const book = await import('../api/partner-book.js');
const sched = await import('../api/_scheduler.js');

let passed = 0;
const failures = [];
const log = (...a) => process.stdout.write(a.join(' ') + '\n');
console.warn = () => {}; console.info = () => {}; console.error = () => {};
async function test(name, fn) {
  try { P.resetLimits(); await fn(); passed++; log(`  ok  ${name}`); } catch (err) {
    failures.push(name);
    log(`  FAIL ${name}\n       ${err && err.stack ? err.stack.split('\n').slice(0, 3).join('\n       ') : err}`);
  }
}

const HALF = 1800000;
const DAY = 86400000;
const now = Date.now();
const base = Math.ceil((now + 2 * DAY) / HALF) * HALF;

function jsonResponse(status, body) {
  const text = body === undefined ? '' : JSON.stringify(body);
  return { ok: status >= 200 && status < 300, status, json: async () => JSON.parse(text), text: async () => text };
}

/* A tiny fake portal: contacts (by id), meetings (by id), contact->meeting links. */
let calls = [];
let emails = [];
function portal({ contacts = [], meetings = [], links = {}, bookOk = true, questions = [] } = {}) {
  calls = []; emails = [];
  const byId = Object.fromEntries(contacts.map((c) => [String(c.id), c]));
  globalThis.fetch = async (url, init = {}) => {
    const u = String(url);
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ url: u, method, body });
    if (u.startsWith('https://api.resend.com/')) { emails.push(body); return jsonResponse(200, { id: 'e1' }); }
    if (u.endsWith('/crm/v3/objects/contacts/search')) {
      const f = body.filterGroups[0].filters[0];
      const hits = contacts.filter((c) => String(c.properties[f.propertyName] || '').toLowerCase() === String(f.value).toLowerCase());
      return jsonResponse(200, { results: hits });
    }
    const one = u.match(/\/crm\/v3\/objects\/contacts\/(\d+)\?/);
    if (one && method === 'GET') return byId[one[1]] ? jsonResponse(200, byId[one[1]]) : jsonResponse(404, { category: 'OBJECT_NOT_FOUND' });
    if (u.endsWith('/crm/v4/associations/contacts/meetings/batch/read')) {
      return jsonResponse(200, { results: body.inputs.map((i) => ({ from: { id: i.id }, to: (links[i.id] || []).map((m) => ({ toObjectId: Number(m) })) })) });
    }
    if (u.endsWith('/crm/v3/objects/meetings/batch/read')) {
      return jsonResponse(200, { results: meetings.filter((m) => body.inputs.some((i) => i.id === String(m.id))) });
    }
    if (u.includes('/crm/v4/objects/meetings/') && method === 'PUT') return jsonResponse(200, {});
    if (u.endsWith('/crm/v3/objects/contacts') && method === 'POST') return jsonResponse(201, { id: '900' });
    if (/\/crm\/v3\/objects\/contacts\/\d+$/.test(u) && method === 'PATCH') return jsonResponse(200, { id: u.split('/').pop() });
    if (u.includes('/availability-page/')) {
      return jsonResponse(200, { linkAvailability: { linkAvailabilityByDuration: { 1800000: { meetingDurationMillis: 1800000, availabilities: [{ startMillisUtc: base, endMillisUtc: base + HALF }] } }, hasMore: false } });
    }
    if (method === 'GET' && u.startsWith(sched.SCHEDULER_BASE + '/')) return jsonResponse(200, { linkId: '1', customParams: { formFields: questions } });
    if (method === 'POST' && u.startsWith(sched.SCHEDULER_BASE + '?')) {
      return bookOk ? jsonResponse(200, { start: base, end: base + HALF }) : jsonResponse(400, { message: 'time slot not available' });
    }
    throw new Error(`unexpected fetch ${method} ${u}`);
  };
}

function req(method, body, headers = {}) {
  return { method, headers: { 'content-type': 'application/json', host: 'www.iboadvisors.com', origin: 'https://www.iboadvisors.com', 'x-forwarded-for': '203.0.113.9', ...headers }, body };
}
function res() {
  return { statusCode: 0, headers: {}, raw: '', setHeader(k, v) { this.headers[k.toLowerCase()] = v; }, end(s) { this.raw = s; }, get json() { return JSON.parse(this.raw); } };
}
const cookieFor = (email, verified = true) => P.sessionCookie(email, verified).split(';')[0];

const REP = { id: '10', properties: { email: 'rep@firm.com', firstname: 'Riley', lastname: 'Rep', mobilephone: '555-222-3333', ibo_partner_rep: 'true' } };
const CLIENT_ACTIVE = { id: '20', properties: { email: 'ceo@acme.com', firstname: 'Ada', lastname: 'Ceo', company: 'Acme', exact_annual_ebitda: '7000000', referring_partner_email: 'rep@firm.com', mobilephone: '555-444-5555' } };
const CLIENT_UPCOMING = { id: '21', properties: { email: 'owner@beta.com', firstname: 'Ben', lastname: 'Owner', referring_partner_email: 'rep@firm.com' } };
const CLIENT_CANCELLED = { id: '22', properties: { email: 'x@gamma.com', firstname: 'Gil', lastname: 'X', referring_partner_email: 'rep@firm.com' } };
const OTHER_REP_CLIENT = { id: '23', properties: { email: 'boss@delta.com', firstname: 'Dee', lastname: 'Boss', referring_partner_email: 'someone@else.com' } };
const iso = (ms) => new Date(ms).toISOString();
const MEETINGS = [
  { id: '100', properties: { hs_meeting_start_time: iso(now - 7 * DAY), hs_meeting_end_time: iso(now - 7 * DAY + HALF), hs_meeting_outcome: 'COMPLETED' } },
  { id: '101', properties: { hs_meeting_start_time: iso(now + 3 * DAY), hs_meeting_end_time: iso(now + 3 * DAY + HALF), hs_meeting_outcome: 'SCHEDULED' } },
  { id: '102', properties: { hs_meeting_start_time: iso(now - 2 * DAY), hs_meeting_end_time: iso(now - 2 * DAY + HALF), hs_meeting_outcome: 'CANCELED' } },
  { id: '103', properties: { hs_meeting_start_time: iso(now - 9 * DAY), hs_meeting_outcome: 'SCHEDULED' } },
];
const LINKS = { 20: ['100'], 21: ['101'], 22: ['102'], 23: ['103'] };
const fullPortal = (extra = {}) => portal({ contacts: [REP, CLIENT_ACTIVE, CLIENT_UPCOMING, CLIENT_CANCELLED, OTHER_REP_CLIENT], meetings: MEETINGS, links: LINKS, ...extra });

log('partner flow tests');

await test('opportunityStatus: held, upcoming, cancelled and no-show', () => {
  assert.equal(P.opportunityStatus([{ start: now - DAY, outcome: 'SCHEDULED' }], now).status, 'active');
  assert.equal(P.opportunityStatus([{ start: now + DAY, outcome: 'SCHEDULED' }], now).status, 'first_upcoming');
  assert.equal(P.opportunityStatus([{ start: now - DAY, outcome: 'CANCELED' }, { start: now - DAY, outcome: 'NO_SHOW' }], now).status, 'none');
  const s = P.opportunityStatus([{ start: now - 5 * DAY, outcome: 'COMPLETED' }, { start: now - DAY, outcome: '' }, { start: now + DAY, outcome: 'SCHEDULED' }], now);
  assert.deepEqual([s.meetingsHeld, s.lastMeeting, s.nextMeeting], [2, now - DAY, now + DAY]);
  assert.equal(P.opportunityStatus([], now).status, 'none');
});

await test('code challenge: right code, wrong code, other email, expired, tampered', () => {
  const c = P.makeChallenge('rep@firm.com', '123456', now);
  assert.equal(P.checkChallenge(c, 'rep@firm.com', '123456', now), 'ok');
  assert.equal(P.checkChallenge(c, 'rep@firm.com', '123457', now), 'wrong');
  assert.equal(P.checkChallenge(c, 'other@firm.com', '123456', now), 'invalid');
  assert.equal(P.checkChallenge(c, 'rep@firm.com', '123456', now + P.CODE_TTL_MS + 1), 'expired');
  assert.equal(P.checkChallenge(c.slice(0, -2) + 'xx', 'rep@firm.com', '123456', now), 'invalid');
  assert.ok(!c.includes('123456'));
});

await test('session cookie: round trip, expiry, tampering, path covers /api', () => {
  const header = P.sessionCookie('rep@firm.com', true, now);
  assert.match(header, /Path=\/api;/);
  assert.match(header, /HttpOnly; Secure; SameSite=Lax/);
  const cookie = header.split(';')[0];
  const s = P.readSession({ headers: { cookie: `a=b; ${cookie}` } }, now);
  assert.deepEqual([s.email, s.verified], ['rep@firm.com', true]);
  assert.equal(P.readSession({ headers: { cookie } }, now + P.VERIFIED_MS + 1), null);
  assert.equal(P.readSession({ headers: { cookie: cookie.slice(0, -3) + 'abc' } }, now), null);
  const un = P.sessionCookie('new@firm.com', false, now);
  assert.equal(P.readSession({ headers: { cookie: un.split(';')[0] } }, now + P.UNVERIFIED_MS + 1), null);
});

await test('start: an email that referred nobody is "new" and gets no code', async () => {
  fullPortal();
  const r = res();
  await session(req('POST', { action: 'start', email: 'fresh@firm.com' }), r);
  assert.equal(r.statusCode, 200, r.raw);
  assert.equal(r.json.status, 'new');
  assert.equal(emails.length, 0);
});

await test('start: a rep with clients gets a code by email, then verify signs in with a 30-day cookie', async () => {
  fullPortal();
  const r = res();
  await session(req('POST', { action: 'start', email: 'Rep@Firm.com' }), r);
  assert.equal(r.json.status, 'code_sent', r.raw);
  assert.equal(emails.length, 1);
  assert.deepEqual(emails[0].to, ['rep@firm.com']);
  const code = emails[0].text.match(/\b(\d{6})\b/)[1];
  assert.ok(!JSON.stringify(r.json).includes(code));

  const bad = res();
  await session(req('POST', { action: 'verify', email: 'rep@firm.com', challenge: r.json.challenge, code: code === '000000' ? '111111' : '000000' }), bad);
  assert.equal(bad.statusCode, 400);
  assert.equal(bad.json.error, 'wrong_code');

  const ok = res();
  await session(req('POST', { action: 'verify', email: 'rep@firm.com', challenge: r.json.challenge, code }), ok);
  assert.equal(ok.statusCode, 200, ok.raw);
  assert.match(ok.headers['set-cookie'], /Max-Age=2592000/);
  assert.equal(ok.json.verified, true);
  assert.equal(ok.json.rep.firstName, 'Riley');
  // Only the rep's own clients; the cancelled-only one and another rep's client are left out.
  assert.deepEqual(ok.json.opportunities.map((o) => [o.id, o.status]), [['20', 'active'], ['21', 'first_upcoming']]);
  assert.equal(ok.json.opportunities[0].ebitda, '$7M EBITDA');
  assert.equal(ok.json.opportunities[0].company, 'Acme');
});

await test('start: a known rep with no clients yet (flagged, name and cell on file) gets a code, not the details form', async () => {
  const known = { id: '40', properties: { email: 'adam@firm.com', firstname: 'Adam', lastname: 'Known', mobilephone: '555-333-4444', ibo_partner_rep: 'true' } };
  const partial = { id: '41', properties: { email: 'half@firm.com', firstname: 'Half', lastname: 'Known', mobilephone: '', ibo_partner_rep: 'true' } };
  portal({ contacts: [known, partial] });
  const r = res();
  await session(req('POST', { action: 'start', email: 'adam@firm.com' }), r);
  assert.equal(r.json.status, 'code_sent', r.raw);
  assert.equal(emails.length, 1);
  const code = emails[0].text.match(/\b(\d{6})\b/)[1];
  const ok = res();
  await session(req('POST', { action: 'verify', email: 'adam@firm.com', challenge: r.json.challenge, code }), ok);
  assert.deepEqual([ok.json.rep.firstName, ok.json.rep.lastName, ok.json.rep.cell], ['Adam', 'Known', '555-333-4444']);
  // A rep without a cell on file still fills in the form.
  const half = res();
  await session(req('POST', { action: 'start', email: 'half@firm.com' }), half);
  assert.equal(half.json.status, 'new');
  // Nobody can overwrite a known rep's details without the code.
  const evil = res();
  await session(req('POST', { action: 'register', email: 'adam@firm.com', firstName: 'Evil', lastName: 'Twin', cell: '555-000-1111' }), evil);
  assert.equal(evil.statusCode, 409);
  assert.equal(evil.json.error, 'needs_code');
});

await test('verify: locks the challenge after too many wrong codes', async () => {
  fullPortal();
  const c = P.makeChallenge('rep@firm.com', '123456', now);
  let last;
  for (let i = 0; i < P.MAX_CODE_TRIES + 1; i++) {
    last = res();
    await session(req('POST', { action: 'verify', email: 'rep@firm.com', challenge: c, code: '000000' }), last);
  }
  assert.equal(last.json.error, 'too_many_tries');
  const right = res();
  await session(req('POST', { action: 'verify', email: 'rep@firm.com', challenge: c, code: '123456' }), right);
  assert.equal(right.json.error, 'too_many_tries');
});

await test('start: the per-email limit stops a flood of code emails', async () => {
  fullPortal();
  let last;
  for (let i = 0; i < 7; i++) { last = res(); await session(req('POST', { action: 'start', email: 'rep@firm.com' }), last); }
  assert.equal(last.statusCode, 429);
  assert.equal(emails.length, 5);
});

await test('register: cell is required; a new rep is created with the rep flag and an unverified 2-hour cookie', async () => {
  fullPortal();
  const missing = res();
  await session(req('POST', { action: 'register', email: 'fresh@firm.com', firstName: 'Fay', lastName: 'Fresh', cell: '' }), missing);
  assert.equal(missing.statusCode, 400);
  assert.deepEqual(missing.json.fields, ['cell']);

  const r = res();
  await session(req('POST', { action: 'register', email: 'fresh@firm.com', firstName: 'Fay', lastName: 'Fresh', cell: '(555) 777-8888' }), r);
  assert.equal(r.statusCode, 200, r.raw);
  assert.equal(r.json.verified, false);
  assert.match(r.headers['set-cookie'], /Max-Age=7200/);
  const create = calls.find((c) => c.method === 'POST' && c.url.endsWith('/crm/v3/objects/contacts'));
  assert.deepEqual(create.body.properties, { email: 'fresh@firm.com', ibo_partner_rep: 'true', firstname: 'Fay', lastname: 'Fresh', mobilephone: '(555) 777-8888' });
});

await test('register: refused for an email that already has clients (needs a code)', async () => {
  fullPortal();
  const r = res();
  await session(req('POST', { action: 'register', email: 'rep@firm.com', firstName: 'Evil', lastName: 'Twin', cell: '555-000-1111' }), r);
  assert.equal(r.statusCode, 409);
  assert.equal(r.json.error, 'needs_code');
  assert.ok(!calls.some((c) => c.method === 'PATCH' || (c.method === 'POST' && c.url.endsWith('/objects/contacts'))));
});

await test('register: an existing non-rep contact keeps its own name; only blanks are filled', async () => {
  const prospect = { id: '30', properties: { email: 'mixed@firm.com', firstname: 'Real', lastname: 'Name', mobilephone: '' } };
  portal({ contacts: [prospect] });
  const r = res();
  await session(req('POST', { action: 'register', email: 'mixed@firm.com', firstName: 'Other', lastName: 'Person', cell: '555-000-2222' }), r);
  assert.equal(r.statusCode, 200, r.raw);
  const patch = calls.find((c) => c.method === 'PATCH');
  assert.deepEqual(patch.body.properties, { ibo_partner_rep: 'true', mobilephone: '555-000-2222' });
});

await test('check_client: free, own opportunity, another rep\'s client, needs a session', async () => {
  fullPortal();
  const cookie = cookieFor('rep@firm.com');
  const ask = async (email, c = cookie) => { const r = res(); await session(req('POST', { action: 'check_client', email }, c ? { cookie: c } : {}), r); return r; };
  assert.equal((await ask('nobody@new.com')).json.result, 'ok');
  assert.equal((await ask('x@gamma.com')).json.result, 'ok'); // cancelled only: book a fresh first meeting
  const own = await ask('owner@beta.com');
  assert.equal(own.json.result, 'existing_opportunity');
  assert.equal(own.json.opportunity.status, 'first_upcoming');
  assert.equal((await ask('boss@delta.com')).json.result, 'contact_michael');
  assert.equal((await ask('rep@firm.com')).json.result, 'same_as_rep');
  assert.equal((await ask('nobody@new.com', null)).statusCode, 401);
});

const followup = (extra = {}) => ({ kind: 'followup', startTime: base, timezone: 'America/New_York', opportunityId: '20', includeClient: true, includeRep: true, ...extra });
const bookPost = () => calls.find((c) => c.method === 'POST' && c.url.startsWith(sched.SCHEDULER_BASE + '?'));

await test('follow-up: client books on the follow-up page, rep and guests invited, title and attendees returned', async () => {
  fullPortal({ questions: [{ name: 'what_is_your_approximate_annual_ebitda_profit', isRequired: false }, { name: 'mobilephone' }] });
  const r = res();
  await book.default(req('POST', followup({ guests: [{ name: 'Cal CFO', email: 'cfo@acme.com' }, { email: 'CFO@acme.com' }, { email: 'rep@firm.com' }] }), { cookie: cookieFor('rep@firm.com') }), r);
  assert.equal(r.statusCode, 200, r.raw);
  const post = bookPost();
  assert.equal(post.body.slug, 'michael-chasen/ibo-follow-up');
  assert.equal(post.body.email, 'ceo@acme.com');
  assert.deepEqual(post.body.guestEmails, ['rep@firm.com', 'cfo@acme.com']);
  assert.deepEqual(post.body.formFields, [
    { name: 'what_is_your_approximate_annual_ebitda_profit', value: '$5M - $10M' },
    { name: 'mobilephone', value: '555-444-5555' },
  ]);
  assert.equal(r.json.meetingTitle, 'Follow-up re: Independent Buyout (IBO) Meeting');
  assert.deepEqual(r.json.attendees.map((a) => [a.role, a.email]), [
    ['host', 'michael@iboadvisors.com'], ['client', 'ceo@acme.com'], ['rep', 'rep@firm.com'], ['guest', 'cfo@acme.com'],
  ]);
  assert.ok(!calls.some((c) => c.method === 'PUT'));
});

await test('follow-up without the client: the rep books and the meeting is linked to the client', async () => {
  const booked = { id: '555', properties: { hs_meeting_start_time: iso(base), hs_meeting_outcome: 'SCHEDULED' } };
  fullPortal({ meetings: [...MEETINGS, booked], links: { ...LINKS, 10: ['555'] } });
  const r = res();
  await book.default(req('POST', followup({ includeClient: false, guests: [{ email: 'lawyer@law.com' }] }), { cookie: cookieFor('rep@firm.com') }), r);
  assert.equal(r.statusCode, 200, r.raw);
  const post = bookPost();
  assert.equal(post.body.email, 'rep@firm.com');
  assert.deepEqual([post.body.firstName, post.body.lastName], ['Riley', 'Rep']);
  assert.deepEqual(post.body.guestEmails, ['lawyer@law.com']);
  assert.ok(!JSON.stringify(post.body).includes('ceo@acme.com'));
  const put = calls.find((c) => c.method === 'PUT');
  assert.ok(put.url.includes('/meetings/555/associations/default/contacts/20'), put.url);
  assert.deepEqual(r.json.attendees.map((a) => a.role), ['host', 'rep', 'guest']);
});

await test('follow-up: refused for another rep\'s client, before the first meeting, with nobody on it, or without a session', async () => {
  fullPortal();
  const cookie = { cookie: cookieFor('rep@firm.com') };
  const r1 = res(); await book.default(req('POST', followup({ opportunityId: '23' }), cookie), r1);
  assert.equal(r1.statusCode, 404);
  const r2 = res(); await book.default(req('POST', followup({ opportunityId: '21' }), cookie), r2);
  assert.equal(r2.json.error, 'not_eligible');
  const r3 = res(); await book.default(req('POST', followup({ includeClient: false, includeRep: false }), cookie), r3);
  assert.equal(r3.statusCode, 400);
  const r4 = res(); await book.default(req('POST', followup()), r4);
  assert.equal(r4.statusCode, 401);
  assert.ok(!bookPost());
});

await test('first meeting: refused for a client who already has a meeting; extra guests invited', async () => {
  fullPortal();
  const cookie = { cookie: cookieFor('rep@firm.com') };
  const first = (email, guests) => ({ kind: 'first', startTime: base, timezone: 'America/New_York', client: { firstName: 'N', lastName: 'C', email }, ebitdaBand: '$5M - $10M', guests });
  const r1 = res(); await book.default(req('POST', first('owner@beta.com'), cookie), r1);
  assert.equal(r1.statusCode, 409);
  assert.equal(r1.json.error, 'existing_opportunity');
  const r2 = res(); await book.default(req('POST', first('new@client.com', [{ name: 'Co Founder', email: 'cofounder@client.com' }]), cookie), r2);
  assert.equal(r2.statusCode, 200, r2.raw);
  assert.deepEqual(bookPost().body.guestEmails, ['rep@firm.com', 'cofounder@client.com']);
  assert.equal(r2.json.meetingTitle, 'Independent Buyout Discussion (IBO) with Michael Chasen');
  const r3 = res(); await book.default(req('POST', first('rep@firm.com'), cookie), r3);
  assert.equal(r3.statusCode, 400);
});

await test('first meeting: the rep is written onto the client when the referral form did not land, never over a value', async () => {
  const bare = { id: '40', properties: { email: 'bare@client.com', firstname: 'B', lastname: 'C' } };
  const done = { id: '41', properties: { email: 'done@client.com', firstname: 'D', lastname: 'C', referring_partner_email: 'rep@firm.com', referring_partner: 'Typed By Form' } };
  const first = (email) => ({ kind: 'first', startTime: base, timezone: 'America/New_York', client: { firstName: 'B', lastName: 'C', email }, ebitdaBand: '$5M - $10M', ebitdaExact: 7000000 });
  portal({ contacts: [REP, bare, done] });
  const r1 = res(); await book.default(req('POST', first('bare@client.com'), { cookie: cookieFor('rep@firm.com') }), r1);
  assert.equal(r1.statusCode, 200, r1.raw);
  const patch = calls.find((c) => c.method === 'PATCH' && c.url.endsWith('/contacts/40'));
  assert.deepEqual(patch.body.properties, { referring_partner_email: 'rep@firm.com', referring_partner: 'Riley Rep', referring_partner_cell: '555-222-3333', exact_annual_ebitda: '7000000' });
  portal({ contacts: [REP, bare, done] });
  const r2 = res(); await book.default(req('POST', first('done@client.com'), { cookie: cookieFor('rep@firm.com') }), r2);
  assert.equal(r2.statusCode, 200, r2.raw);
  const patch2 = calls.find((c) => c.method === 'PATCH');
  assert.deepEqual(patch2.body.properties, { referring_partner_cell: '555-222-3333', exact_annual_ebitda: '7000000' });
});

await test('view as: staff see a rep\'s page with the passphrase, view only, never with a wrong one', async () => {
  const ip = { 'x-forwarded-for': '198.51.100.77' };
  delete process.env.PARTNER_VIEW_AS_SECRET;
  fullPortal();
  const off = res();
  await session(req('POST', { action: 'start', email: 'rep@firm.com', viewAs: 'correct horse battery' }, ip), off);
  assert.equal(off.statusCode, 403, 'off while the secret is unset');
  process.env.PARTNER_VIEW_AS_SECRET = 'correct horse battery';
  const wrong = res();
  await session(req('POST', { action: 'start', email: 'rep@firm.com', viewAs: 'wrong horse' }, ip), wrong);
  assert.equal(wrong.statusCode, 403);
  assert.equal(wrong.headers['set-cookie'], undefined);
  assert.equal(emails.length, 0);
  const ok = res();
  await session(req('POST', { action: 'start', email: 'rep@firm.com', viewAs: 'correct horse battery' }, ip), ok);
  assert.equal(ok.statusCode, 200, ok.raw);
  assert.equal(ok.json.viewAs, true);
  assert.equal(ok.json.rep.firstName, 'Riley');
  assert.deepEqual(ok.json.opportunities.map((o) => o.id).sort(), ['20', '21']);
  assert.equal(emails.length, 0, 'no code is emailed to the rep');
  const cookie = String(ok.headers['set-cookie']).split(';')[0];
  assert.match(String(ok.headers['set-cookie']), /Max-Age=7200/);
  // The session reads back as view-as, and booking is refused.
  const again = res();
  await session(req('GET', undefined, { cookie }), again);
  assert.equal(again.json.viewAs, true);
  const b = res();
  await book.default(req('POST', followup(), { cookie }), b);
  assert.equal(b.statusCode, 403);
  assert.equal(b.json.error, 'view_only');
  assert.ok(!bookPost(), 'nothing reached the scheduler');
  // A rep's own session is not view-as.
  const own = res();
  await session(req('GET', undefined, { cookie: cookieFor('rep@firm.com') }), own);
  assert.equal(own.json.viewAs, undefined);
  delete process.env.PARTNER_VIEW_AS_SECRET;
});

await test('guests: at most 8, each a valid email', () => {
  const many = Array.from({ length: 9 }, (_, i) => ({ email: `g${i}@x.com` }));
  assert.ok(book.validate(followup({ guests: many }), now).errors.some((e) => e.includes('at most')));
  assert.ok(book.validate(followup({ guests: [{ email: 'nope' }] }), now).errors.some((e) => e.includes('guests[0]')));
});

log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);
