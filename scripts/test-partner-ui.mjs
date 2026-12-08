/* ==========================================================================
   /partnerschedule browser tests (Playwright, every API mocked).

     npm run test:partner-ui            run the scenarios
     SHOTS=dir npm run test:partner-ui  also save desktop and phone screenshots

   Serves the site from disk, fakes /api/partner-session, /api/partner-
   availability, /api/partner-book and the HubSpot Forms API, and drives the
   page in headless Chromium. Nothing reaches HubSpot.
   ========================================================================== */
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let chromium;
let devices;
try { ({ chromium, devices } = require('playwright')); } catch {
  console.log('playwright is not installed; skipping /partnerschedule browser tests');
  process.exit(0);
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SHOTS = process.env.SHOTS || '';
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.avif': 'image/avif', '.woff2': 'font/woff2' };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p.endsWith('/')) p += 'index.html';
  let file = path.join(ROOT, p);
  if (!file.startsWith(ROOT)) { res.writeHead(403); return res.end(); }
  if (!fs.existsSync(file) && fs.existsSync(file + '.html')) file += '.html';
  if (fs.existsSync(file) && fs.statSync(file).isDirectory()) file = path.join(file, 'index.html');
  if (!fs.existsSync(file)) { res.writeHead(404); return res.end(); }
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
});
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const ORIGIN = `http://127.0.0.1:${server.address().port}`;

const HALF = 1800000;
const DAY = 86400000;
const slotStart = Math.ceil((Date.now() + 3 * DAY) / HALF) * HALF;
const REP = { firstName: 'Riley', lastName: 'Rep', email: 'riley@cookma.com', cell: '555-222-3333' };
const OPPS = [
  { id: '20', firstName: 'Ada', name: 'Ada Lovelace', email: 'ada@acme.com', company: 'Acme Fabrication', ebitda: '$7M EBITDA', status: 'active', meetingsHeld: 2, lastMeeting: Date.now() - 6 * DAY, nextMeeting: null },
  { id: '22', firstName: 'Carl', name: 'Carl Mendez', email: 'carl@mendez.com', company: 'Mendez Logistics', ebitda: '$12M EBITDA', status: 'active', meetingsHeld: 1, lastMeeting: Date.now() - 20 * DAY, nextMeeting: Date.now() + 9 * DAY },
  { id: '21', firstName: 'Ben', name: 'Ben Owner', email: 'ben@beta.com', company: 'Beta Builders', ebitda: '$4M EBITDA', status: 'first_upcoming', meetingsHeld: 0, lastMeeting: null, nextMeeting: Date.now() + 4 * DAY },
];

let passed = 0;
const failures = [];
const log = (s) => process.stdout.write(s + '\n');
const browser = await chromium.launch();

async function scenario(name, opts, fn) {
  const context = await browser.newContext({ timezoneId: 'America/New_York', ...(opts.device || { viewport: { width: 1280, height: 900 } }) });
  // The rep's browser already has a HubSpot visitor cookie, as a real one would.
  await context.addInitScript(() => { document.cookie = 'hubspotutk=rep-browser-cookie; path=/'; });
  const page = await context.newPage();
  const state = { session: [], books: [], forms: [], availability: [], signedIn: !!opts.signedIn };
  await page.route(/^https?:\/\/(?!127\.0\.0\.1)/, (r) => {
    if (r.request().url().includes('api.hsforms.com')) { state.forms.push(JSON.parse(r.request().postData())); return r.fulfill({ contentType: 'application/json', body: '{"inlineMessage":"ok"}' }); }
    return r.abort();
  });
  await page.route('**/api/partner-session', async (r) => {
    const req = r.request();
    if (req.method() === 'GET') {
      return r.fulfill({ contentType: 'application/json', body: JSON.stringify(state.signedIn ? { status: 'signed_in', verified: true, rep: REP, opportunities: opts.opps || OPPS } : { status: 'none' }) });
    }
    const body = JSON.parse(req.postData());
    state.session.push(body);
    const reply = (opts.session && opts.session(body, state)) || { status: 'none' };
    if (opts.slow) await new Promise((done) => setTimeout(done, opts.slow));
    return r.fulfill({ status: reply.httpStatus || 200, contentType: 'application/json', body: JSON.stringify(reply) });
  });
  await page.route('**/api/partner-availability*', (r) => {
    state.availability.push(r.request().url());
    return r.fulfill({ contentType: 'application/json', body: JSON.stringify({ slots: [{ start: slotStart, end: slotStart + HALF }, { start: slotStart + HALF, end: slotStart + 2 * HALF }], hasMore: false }) });
  });
  await page.route('**/api/partner-book', (r) => {
    const body = JSON.parse(r.request().postData());
    state.books.push(body);
    const follow = body.kind === 'followup';
    const attendees = [{ role: 'host', name: 'Michael Chasen', email: 'michael@iboadvisors.com' }];
    if (!follow || body.includeClient) attendees.push(follow ? { role: 'client', name: 'Ada Lovelace', email: 'ada@acme.com' } : { role: 'client', name: `${body.client.firstName} ${body.client.lastName}`, email: body.client.email });
    if (!follow || body.includeRep || !body.includeClient) attendees.push({ role: 'rep', name: 'Riley Rep', email: REP.email });
    (body.guests || []).forEach((g) => attendees.push({ role: 'guest', name: g.name, email: g.email }));
    return r.fulfill({ contentType: 'application/json', body: JSON.stringify({
      ok: true, kind: body.kind, start: slotStart, end: slotStart + HALF, attendees,
      meetingTitle: follow ? 'Follow-up re: Independent Buyout (IBO) Meeting' : 'Independent Buyout Discussion (IBO) with Michael Chasen',
    }) });
  });
  try {
    await page.goto(`${ORIGIN}/partnerschedule`);
    await fn(page, state);
    passed++;
    log(`  ok  ${name}`);
  } catch (err) {
    failures.push(name);
    log(`  FAIL ${name}\n       ${err && err.stack ? err.stack.split('\n').slice(0, 4).join('\n       ') : err}`);
    if (SHOTS) await page.screenshot({ path: path.join(SHOTS, `FAIL-${name.replace(/\W+/g, '-').slice(0, 40)}.png`), fullPage: true });
  } finally {
    await context.close();
  }
}

const shot = async (page, file, full = false) => { if (SHOTS) await page.screenshot({ path: path.join(SHOTS, file), fullPage: full }); };
const visible = (page, sel) => page.locator(sel).first().waitFor({ state: 'visible', timeout: 8000 });
async function pickFirstTime(page) {
  await visible(page, '#ps-times button');
  await page.locator('#ps-times button').first().click();
}

log('/partnerschedule (browser)');

await scenario('first-time rep: email, details (cell required), new client, guest, booked with every attendee listed', {
  session: (b) => (b.action === 'start' ? { status: 'new' }
    : b.action === 'register' ? { status: 'signed_in', verified: false, rep: { firstName: b.firstName, lastName: b.lastName, email: b.email, cell: b.cell }, opportunities: [] }
      : b.action === 'check_client' ? { result: 'ok' } : null),
}, async (page, state) => {
  await visible(page, '#ps-rep-email');
  await shot(page, 'desktop-1-email.png');
  await page.fill('#ps-rep-email', 'new.rep@andrapartners.com');
  await page.click('#ps-email-submit');
  await visible(page, '#ps-rep-first');
  await page.fill('#ps-rep-first', 'Nora');
  await page.fill('#ps-rep-last', 'Newrep');
  await page.click('#ps-rep-submit');
  assert.match(await page.textContent('#ps-rep-cell-error'), /cell/i);
  assert.equal(state.session.filter((s) => s.action === 'register').length, 0, 'not sent without a cell');
  await page.fill('#ps-rep-cell', '(312) 555-0188');
  await page.click('#ps-rep-submit');
  await visible(page, '#ps-client-name');
  assert.equal(await page.isVisible('#ps-tabs'), false, 'no tabs without clients');
  assert.equal(await page.isVisible('#ps-panel-existing'), false);
  await page.fill('#ps-client-name', 'James Carter');
  await page.fill('#ps-client-email', 'james@carterindustrial.com');
  await page.fill('#ps-client-revenue', '45M');
  await page.fill('#ps-client-ebitda', '7.4M');
  await page.press('#ps-client-ebitda', 'Tab');
  await page.click('#ps-form-submit');
  await visible(page, '#ps-picker');
  const form = state.forms[0];
  assert.equal(form.context.hutk, undefined, 'a referral never carries the rep\'s HubSpot cookie');
  assert.match(form.context.pageUri, /partnerschedule/);
  const f = Object.fromEntries(form.fields.map((x) => [x.name, x.value]));
  assert.equal(f.referring_partner, 'Nora Newrep');
  assert.equal(f.referring_partner_email, 'new.rep@andrapartners.com');
  assert.equal(f.referring_partner_cell, '(312) 555-0188');
  assert.match(state.availability[0], /kind=first/);
  assert.match(await page.textContent('#ps-people'), /James Carter/);
  assert.equal(await page.locator('#ps-people input[type=checkbox]').count(), 0, 'first meeting: client and rep are fixed');
  await page.click('#ps-addguest');
  await page.fill('.ps-guest__name input', 'Sam Cfo');
  await page.fill('.ps-guest__email input', 'sam@carterindustrial.com');
  await pickFirstTime(page);
  await shot(page, 'desktop-4-pick-first.png', true);
  await page.click('#ps-confirm');
  await visible(page, '#ps-attending li');
  const b = state.books[0];
  assert.equal(b.kind, 'first');
  assert.deepEqual(b.guests, [{ name: 'Sam Cfo', email: 'sam@carterindustrial.com' }]);
  assert.ok(!('partner' in b), 'the rep comes from the session, not the body');
  const roles = await page.locator('.ps-attending__role').allTextContents();
  assert.deepEqual(roles, ['Host', 'Client', 'Referring partner (you)', 'Guest']);
  assert.match(await page.textContent('[data-meeting-title]'), /Independent Buyout Discussion/);
  assert.equal(await page.isVisible('#ps-cover'), true);
});

await scenario('returning rep: code step, split screen with chips, greyed upcoming chip, follow-up without the client', {
  session: (b) => (b.action === 'start' ? { status: 'code_sent', challenge: 'abc.def' }
    : b.action === 'verify' ? (b.code === '123456' ? { status: 'signed_in', verified: true, rep: REP, opportunities: OPPS } : { httpStatus: 400, error: 'wrong_code' }) : null),
}, async (page, state) => {
  await visible(page, '#ps-rep-email');
  await page.fill('#ps-rep-email', REP.email);
  await page.click('#ps-email-submit');
  await visible(page, '#ps-code');
  await shot(page, 'desktop-2-code.png');
  // Six digits submit by themselves.
  await page.fill('#ps-code', '999999');
  await page.locator('#ps-code-error:not([hidden])').waitFor();
  assert.match(await page.textContent('#ps-code-error'), /isn.t right/);
  await page.fill('#ps-code', '123456');
  await visible(page, '#ps-chips .ps-chip');
  assert.equal(await page.isVisible('#ps-tabs'), false, 'desktop: side by side, no tabs');
  assert.equal(await page.isVisible('#ps-panel-new'), true);
  assert.equal(await page.locator('.ps-chip').count(), 3);
  assert.equal(await page.locator('.ps-chip[aria-disabled="true"]').count(), 1);
  await shot(page, 'desktop-3-choose.png', true);
  await page.locator('.ps-chip[aria-disabled="true"]').click({ force: true });
  assert.equal(await page.isVisible('#ps-state-pick'), false, 'greyed chip books nothing');
  await page.locator('.ps-chip[data-id="20"]').click();
  await visible(page, '#ps-picker');
  assert.match(state.availability[0], /kind=followup/);
  assert.match(await page.textContent('#ps-pick-title'), /follow-up with Michael about Ada/);
  assert.equal(await page.locator('#ps-people input[type=checkbox]').count(), 2);
  await page.uncheck('#ps-person-client');
  await page.uncheck('#ps-person-rep');
  await pickFirstTime(page);
  await page.click('#ps-confirm');
  assert.match(await page.textContent('#ps-people-error'), /client, yourself, or both/);
  assert.equal(state.books.length, 0);
  await page.check('#ps-person-rep');
  await page.click('#ps-addguest');
  await page.fill('.ps-guest__email input', 'not-an-email');
  await page.click('#ps-confirm');
  assert.equal(state.books.length, 0, 'bad guest email blocks');
  await page.fill('.ps-guest__email input', 'lawyer@lawfirm.com');
  await shot(page, 'desktop-5-pick-followup.png', true);
  await page.click('#ps-confirm');
  await visible(page, '#ps-attending li');
  const b = state.books[0];
  assert.deepEqual([b.kind, b.opportunityId, b.includeClient, b.includeRep], ['followup', '20', false, true]);
  assert.match(await page.textContent('#ps-confirmed-title'), /follow-up with Michael about Ada/);
  assert.match(await page.textContent('[data-meeting-title]'), /^Follow-up re: Independent Buyout \(IBO\) Meeting$/);
  assert.equal(await page.isVisible('#ps-cover'), false);
  assert.deepEqual(await page.locator('.ps-attending__role').allTextContents(), ['Host', 'Referring partner (you)', 'Guest']);
  await shot(page, 'desktop-6-confirmed-followup.png', true);
});

await scenario('sign-in buttons show they are working and ignore a second click', {
  slow: 700,
  session: (b) => (b.action === 'start' ? { status: 'code_sent', challenge: 'abc.def' }
    : b.action === 'verify' ? { status: 'signed_in', verified: true, rep: REP, opportunities: OPPS } : null),
}, async (page, state) => {
  await visible(page, '#ps-rep-email');
  await page.fill('#ps-rep-email', REP.email);
  await page.click('#ps-email-submit');
  const email = page.locator('#ps-email-submit');
  await page.waitForFunction(() => document.getElementById('ps-email-submit').classList.contains('is-busy'));
  assert.equal(await email.isDisabled(), true);
  assert.match(await email.textContent(), /Checking/);
  assert.equal(await email.evaluate((el) => getComputedStyle(el).opacity), '1', 'busy is solid, not faded like disabled');
  assert.notEqual(await email.evaluate((el) => getComputedStyle(el, '::before').content), 'none', 'spinner shows');
  await page.press('#ps-rep-email', 'Enter');
  await visible(page, '#ps-code');
  await page.fill('#ps-code', '123456');
  await page.waitForFunction(() => document.getElementById('ps-code-submit').classList.contains('is-busy'));
  assert.match(await page.textContent('#ps-code-submit'), /Signing in/);
  await page.press('#ps-code', 'Enter');
  await visible(page, '#ps-chips .ps-chip');
  assert.equal(state.session.filter((b) => b.action === 'start').length, 1, 'one start request');
  assert.equal(state.session.filter((b) => b.action === 'verify').length, 1, 'one verify request');
});

await scenario('new client who is already one of the rep\'s: pointed at the chip, nothing sent to HubSpot', {
  signedIn: true,
  session: (b) => (b.action === 'check_client' ? { result: 'existing_opportunity', opportunity: { id: '21', status: 'first_upcoming', nextMeeting: Date.now() + 4 * DAY } } : null),
}, async (page, state) => {
  await visible(page, '#ps-client-name');
  await page.fill('#ps-client-name', 'Ben Owner');
  await page.fill('#ps-client-email', 'ben@beta.com');
  await page.fill('#ps-client-revenue', '20M');
  await page.fill('#ps-client-ebitda', '4M');
  await page.press('#ps-client-ebitda', 'Tab');
  await page.click('#ps-form-submit');
  await page.locator('#ps-form-error:not([hidden])').waitFor();
  assert.match(await page.textContent('#ps-form-error'), /already has a first meeting booked/);
  assert.equal(state.forms.length, 0);
});

await scenario('phone: tabs at the top, both choices above the fold, existing clients first', { signedIn: true, device: devices['iPhone 13'] }, async (page) => {
  await visible(page, '#ps-tabs');
  const vh = page.viewportSize().height;
  const tabsBox = await page.locator('#ps-tabs').boundingBox();
  assert.ok(tabsBox.y + tabsBox.height < vh, 'tabs fully inside the first screen');
  assert.equal(await page.getAttribute('#ps-tab-existing', 'aria-selected'), 'true');
  const firstChip = await page.locator('.ps-chip').first().boundingBox();
  assert.ok(firstChip.y < vh, 'first client chip above the fold');
  assert.equal(await page.isVisible('#ps-client-name'), false, 'new-client form behind its tab');
  await shot(page, 'phone-1-choose-existing.png');
  await page.click('#ps-tab-new');
  await visible(page, '#ps-client-name');
  assert.equal(await page.isVisible('.ps-chip'), false);
  const nameBox = await page.locator('#ps-client-name').boundingBox();
  assert.ok(nameBox.y < vh, 'new-client form starts above the fold');
  await shot(page, 'phone-2-choose-new.png');
  await page.click('#ps-tab-existing');
  await page.locator('.ps-chip[data-id="20"]').click();
  await visible(page, '#ps-picker');
  await shot(page, 'phone-3-pick.png', true);
});

await scenario('view as: rep email plus passphrase shows the rep\'s page, view only (no form sent, nothing booked)', {
  session: (b) => (b.action === 'start' && b.viewAs === 'open sesame please' ? { status: 'signed_in', verified: true, viewAs: true, rep: REP, opportunities: OPPS }
    : b.action === 'start' && b.viewAs ? { httpStatus: 403, error: 'view_as_refused' }
      : b.action === 'check_client' ? { result: 'ok' } : null),
}, async (page, state) => {
  await visible(page, '#ps-rep-email');
  await page.fill('#ps-rep-email', `${REP.email} wrong`);
  await page.click('#ps-email-submit');
  await page.locator('#ps-email-error:not([hidden])').waitFor();
  assert.equal(await page.isVisible('#ps-viewas'), false);
  await page.fill('#ps-rep-email', `  ${REP.email}   open sesame please `);
  await page.click('#ps-email-submit');
  await visible(page, '#ps-chips .ps-chip');
  assert.deepEqual(state.session.at(-1), { action: 'start', email: REP.email, viewAs: 'open sesame please' });
  assert.equal(await page.isVisible('#ps-viewas'), true);
  assert.match(await page.textContent('#ps-viewas'), /Viewing as riley@cookma\.com/);
  await shot(page, 'viewas-choose.png', true);
  // New client: straight to the picker, nothing sent to HubSpot; confirm books nothing.
  await page.fill('#ps-client-name', 'James Carter');
  await page.fill('#ps-client-email', 'james@carterindustrial.com');
  await page.fill('#ps-client-revenue', '45M');
  await page.fill('#ps-client-ebitda', '7.4M');
  await page.press('#ps-client-ebitda', 'Tab');
  await page.click('#ps-form-submit');
  await visible(page, '#ps-picker');
  await pickFirstTime(page);
  await page.click('#ps-confirm');
  await page.locator('#ps-book-error:not([hidden])').waitFor();
  assert.match(await page.textContent('#ps-book-error'), /View only/);
  assert.equal(state.forms.length, 0, 'no HubSpot form submission');
  assert.equal(state.books.length, 0, 'nothing booked');
  await page.click('#ps-viewas-stop');
  await visible(page, '#ps-rep-email');
  assert.equal(await page.isVisible('#ps-viewas'), false);
  assert.equal(state.session.at(-1).action, 'signout');
});

await scenario('reload keeps the session and the picker', { signedIn: true }, async (page) => {
  await visible(page, '.ps-chip');
  await page.locator('.ps-chip[data-id="22"]').click();
  await visible(page, '#ps-picker');
  await page.reload();
  await visible(page, '#ps-picker');
  assert.match(await page.textContent('#ps-pick-title'), /Carl/);
});

await browser.close();
server.close();
log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);
