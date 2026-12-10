/* ==========================================================================
   /book browser tests for the cell-phone step (Playwright, APIs mocked).

     npm run test:book-ui

   Serves the site from disk on a local port, replaces /api/availability,
   /api/book and /api/book-event with fakes, and drives the page in
   headless Chromium. Nothing reaches HubSpot or the dashboard. Needs the
   `playwright` package (preinstalled in CI images and Claude sessions;
   otherwise `npm i -D playwright && npx playwright install chromium`).
   ========================================================================== */
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
let chromium;
try { ({ chromium } = require('playwright')); } catch {
  console.log('playwright is not installed; skipping /book browser tests');
  process.exit(0);
}

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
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
const slotStart = Math.ceil((Date.now() + 3 * 86400000) / HALF) * HALF;

let passed = 0;
const failures = [];
const log = (s) => process.stdout.write(s + '\n');
const browser = await chromium.launch();

async function scenario(name, opts, fn) {
  const page = await browser.newPage({ timezoneId: 'America/New_York' });
  const state = { bookBodies: [], events: [], availUrls: [], bookResponses: [...(opts.bookResponses || [])] };
  // Only our own origin: analytics and fonts are irrelevant here.
  await page.route(/^https?:\/\/(?!127\.0\.0\.1)/, (r) => r.abort());
  await page.route('**/api/availability*', (r) => (state.availUrls.push(r.request().url()), r.fulfill({
    contentType: 'application/json',
    body: JSON.stringify({
      timezone: 'America/New_York', monthOffset: 0, calendar: opts.calendar || 'michael', band: '$10M+', bandSource: 'request',
      slots: [{ start: slotStart, end: slotStart + HALF }], hasMore: false, questions: opts.questions || [], increment: 15,
      requirePhone: opts.requirePhone !== false,
    }),
  })));
  await page.route('**/api/book-event', (r) => { state.events.push(JSON.parse(r.request().postData())); return r.fulfill({ status: 204, body: '' }); });
  await page.route('**/api/book', (r) => {
    const body = JSON.parse(r.request().postData());
    state.bookBodies.push(body);
    const next = state.bookResponses.shift();
    if (next) return r.fulfill({ status: next.status, contentType: 'application/json', body: JSON.stringify(next.body) });
    return r.fulfill({ contentType: 'application/json', body: JSON.stringify({
      ok: true, start: slotStart, end: slotStart + HALF, calendar: 'michael', band: '$10M+',
      hubspot: { organizer: { email: 'michael@iboadvisors.com', firstName: 'Michael', lastName: 'Chasen' } },
    }) });
  });
  await page.route('**/api/client-error', (r) => r.fulfill({ status: 204, body: '' }));
  try {
    await page.goto(`${ORIGIN}/book/${opts.query || ''}`);
    await page.locator('#book-cal-body button').first().waitFor({ timeout: 10000 });
    await fn(page, state);
    passed++;
    log(`  ok  ${name}`);
  } catch (err) {
    failures.push(name);
    log(`  FAIL ${name}\n       ${err && err.stack ? err.stack.split('\n').slice(0, 4).join('\n       ') : err}`);
  } finally {
    await page.close();
  }
}

async function pickSlot(page) {
  // The only open day is selected by default or must be clicked; then the time.
  const day = page.locator('#book-cal-body button:not([disabled])').first();
  if (await day.count()) await day.click();
  await page.locator('#book-times button').first().click();
}
const KNOWN = '?firstName=Pat&lastName=Owner&email=pat%40example.com&ebitda=%2410M%2B&src=modal';
const settle = (page) => page.waitForTimeout(300);
const names = (state) => state.events.map((e) => e.event);

log('/book cell-phone step (browser)');

await scenario('gate on, details known, no phone: "One last step" asks only for the cell', { query: KNOWN }, async (page, state) => {
  await pickSlot(page);
  await page.click('#book-confirm');
  await page.locator('#book-phone').waitFor({ state: 'visible' });
  assert.equal(await page.textContent('#book-details-title'), 'One last step');
  assert.equal(await page.isVisible('#book-first'), false, 'name fields stay hidden');
  assert.equal(await page.isVisible('#book-who'), true, '"Booking for" line stays');
  assert.equal(state.bookBodies.length, 0, 'nothing booked yet');
  // Empty, then too short.
  await page.click('#book-confirm');
  assert.match(await page.textContent('#book-phone-error'), /cell phone/i);
  await page.fill('#book-phone', '555-1234');
  await page.click('#book-confirm');
  assert.match(await page.textContent('#book-phone-error'), /area code/i);
  assert.equal(state.bookBodies.length, 0);
  await page.fill('#book-phone', '(212) 555-0100');
  await page.click('#book-confirm');
  await page.locator('#book-state-confirmed').waitFor({ state: 'visible' });
  const body = state.bookBodies[0];
  assert.equal(body.phone, '(212) 555-0100');
  assert.match(body.sid, /^[a-f0-9]{24}$/);
  await settle(page);
  assert.deepEqual(names(state), ['confirm_clicked', 'phone_step_shown', 'confirm_clicked', 'confirm_clicked', 'confirm_clicked', 'phone_submitted']);
  const shown = state.events.find((e) => e.event === 'phone_step_shown');
  assert.equal(shown.email, 'pat@example.com');
  assert.equal(shown.firstName, 'Pat');
  assert.equal(shown.gateOn, true);
  assert.equal(shown.phoneFromForm, false);
  assert.equal(shown.slotStart, slotStart);
  assert.ok(state.events.every((e) => e.sid === body.sid), 'one sid per page view');
  assert.ok(state.events.every((e) => !JSON.stringify(e).includes('555-0100')), 'no phone in events');
});

await scenario('gate on, phone from the Learn More form: no step, booked straight away', { query: KNOWN + '&phone=%2B1%20212%20555%200100' }, async (page, state) => {
  await pickSlot(page);
  await page.click('#book-confirm');
  await page.locator('#book-state-confirmed').waitFor({ state: 'visible' });
  assert.equal(state.bookBodies[0].phone, '+1 212 555 0100');
  await settle(page);
  assert.deepEqual(names(state), ['confirm_clicked']);
  assert.equal(state.events[0].phoneFromForm, true);
});

await scenario('gate on, a form phone without an area code is asked again', { query: KNOWN + '&phone=5550100' }, async (page, state) => {
  await pickSlot(page);
  await page.click('#book-confirm');
  await page.locator('#book-phone').waitFor({ state: 'visible' });
  assert.equal(state.bookBodies.length, 0);
});

await scenario('gate on, no details: name, email and cell together under "Your details"', { query: '?ebitda=%2410M%2B' }, async (page, state) => {
  await pickSlot(page);
  await page.click('#book-confirm');
  await page.locator('#book-first').waitFor({ state: 'visible' });
  assert.equal(await page.textContent('#book-details-title'), 'Your details');
  assert.equal(await page.isVisible('#book-phone'), true);
  await page.fill('#book-first', 'Sam');
  await page.fill('#book-last', 'Seller');
  await page.fill('#book-email', 'sam@example.com');
  await page.fill('#book-phone', '212.555.0100');
  await page.press('#book-phone', 'Enter');
  await page.locator('#book-state-confirmed').waitFor({ state: 'visible' });
  const b = state.bookBodies[0];
  assert.equal(b.email, 'sam@example.com');
  assert.equal(b.phone, '212.555.0100');
  await settle(page);
  assert.ok(names(state).includes('phone_step_shown') && names(state).includes('phone_submitted'));
});

await scenario('gate off: no phone asked, books without one', { query: KNOWN, requirePhone: false }, async (page, state) => {
  await pickSlot(page);
  await page.click('#book-confirm');
  await page.locator('#book-state-confirmed').waitFor({ state: 'visible' });
  assert.equal(state.bookBodies[0].phone, undefined);
  await settle(page);
  assert.deepEqual(names(state), ['confirm_clicked']);
  assert.equal(state.events[0].gateOn, false);
});

await scenario('server says missing_phone (switch flipped after load): the step opens', {
  query: KNOWN, requirePhone: false,
  bookResponses: [{ status: 400, body: { ok: false, error: 'missing_phone', message: 'x' } }],
}, async (page, state) => {
  await pickSlot(page);
  await page.click('#book-confirm');
  await page.locator('#book-phone').waitFor({ state: 'visible' });
  assert.match(await page.textContent('#book-details-notice'), /cell number/);
  await page.fill('#book-phone', '2125550100');
  await page.click('#book-confirm');
  await page.locator('#book-state-confirmed').waitFor({ state: 'visible' });
  assert.equal(state.bookBodies[1].phone, '2125550100');
  await settle(page);
  assert.ok(names(state).includes('booking_failed'));
  assert.equal(state.events.find((e) => e.event === 'booking_failed').reason, 'missing_phone');
});

await scenario('slot taken after the cell step: error shown, phone kept for the next try', {
  query: KNOWN,
  bookResponses: [{ status: 409, body: { ok: false, error: 'slot_unavailable' } }],
}, async (page, state) => {
  await pickSlot(page);
  await page.click('#book-confirm');
  await page.fill('#book-phone', '2125550100');
  await page.click('#book-confirm');
  await page.locator('#book-failed').waitFor({ state: 'visible' });
  assert.match(await page.textContent('#book-failed'), /just taken/);
  await settle(page);
  assert.equal(state.events.find((e) => e.event === 'booking_failed').reason, 'slot_unavailable');
  await pickSlot(page);
  await page.click('#book-confirm');
  await page.locator('#book-state-confirmed').waitFor({ state: 'visible' });
  assert.equal(state.bookBodies[1].phone, '2125550100');
});

await scenario('"Change" shows name and email with the cell field', { query: KNOWN }, async (page) => {
  await pickSlot(page);
  await page.click('#book-confirm');
  await page.locator('#book-phone').waitFor({ state: 'visible' });
  await page.click('#book-change').catch(() => {});
  // The who line is visible above "One last step", so Change is clickable.
  await page.locator('#book-first').waitFor({ state: 'visible' });
  assert.equal(await page.textContent('#book-details-title'), 'Your details');
  assert.equal(await page.isVisible('#book-phone'), true);
});

await scenario('phone step at phone width: no horizontal scroll', { query: KNOWN }, async (page) => {
  await page.setViewportSize({ width: 375, height: 800 });
  await pickSlot(page);
  await page.click('#book-confirm');
  await page.locator('#book-phone').waitFor({ state: 'visible' });
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  assert.ok(overflow <= 0, `horizontal overflow ${overflow}px`);
  await page.screenshot({ path: process.env.BOOK_UI_SHOT || '/dev/null' }).catch(() => {});
});

await scenario('/book from /schedule (route=direct): route sent to both endpoints', {
  query: '?firstName=Pat&lastName=Owner&email=pat%40example.com&phone=2125550100&src=schedule&route=direct',
}, async (page, state) => {
  assert.ok(state.availUrls.length && state.availUrls.every((u) => u.includes('route=direct')));
  assert.ok(state.availUrls.every((u) => !u.includes('band=')), 'no band');
  await pickSlot(page);
  await page.click('#book-confirm');
  await page.locator('#book-state-confirmed').waitFor({ state: 'visible' });
  assert.equal(state.bookBodies[0].route, 'direct');
  assert.equal(state.bookBodies[0].band, undefined);
});
await scenario('plain /book never sends route', { query: KNOWN }, async (page, state) => {
  assert.ok(state.availUrls.every((u) => !u.includes('route=')));
  await pickSlot(page);
  await page.click('#book-confirm');
  await page.fill('#book-phone', '2125550100');
  await page.click('#book-confirm');
  await page.locator('#book-state-confirmed').waitFor({ state: 'visible' });
  assert.equal(state.bookBodies[0].route, undefined);
});

// ---- /schedule: name, email, optional phone, then /book?route=direct ----
log('\n/schedule (browser)');
for (const [name, viewport] of [['desktop', { width: 1280, height: 900 }], ['phone width', { width: 375, height: 800 }]]) {
  const page = await browser.newPage({ viewport });
  const submissions = [];
  try {
    await page.route(/^https?:\/\/(?!127\.0\.0\.1)/, (r) => r.abort());
    await page.route('https://api.hsforms.com/**', (r) => {
      submissions.push({ url: r.request().url(), body: JSON.parse(r.request().postData()) });
      return r.fulfill({ contentType: 'application/json', body: '{}' });
    });
    await page.route('**/api/**', (r) => r.fulfill({ status: 204, body: '' }));
    await page.goto(`${ORIGIN}/schedule/`);
    assert.equal(await page.locator('input[type=radio], select').count(), 0, 'no role or EBITDA question');
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(overflow <= 0, `horizontal overflow ${overflow}px`);
    await page.click('#sc-submit');
    assert.match(await page.textContent('#sc-form-error'), /required/);
    assert.equal(submissions.length, 0);
    await page.fill('#sc-fullName', 'Pat Q. Owner');
    await page.fill('#sc-email', 'pat@example.com');
    await page.fill('#sc-cellNumber', '(212) 555-0100');
    await Promise.all([page.waitForURL(/\/book\?/), page.click('#sc-submit')]);
    assert.equal(submissions.length, 1);
    assert.match(submissions[0].url, /245308986\/ec6307ff-aa5a-4e75-b423-11846eab6ad7$/);
    const f = Object.fromEntries(submissions[0].body.fields.map((x) => [x.name, x.value]));
    assert.equal(f.firstname, 'Pat');
    assert.equal(f.lastname, 'Owner');
    assert.equal(f.email, 'pat@example.com');
    assert.equal(f.phone, '(212) 555-0100');
    assert.equal(f.role, undefined);
    assert.equal(f.what_is_your_approximate_annual_ebitda_profit, undefined);
    assert.equal(f.ibo_qualified, undefined);
    const u = new URL(page.url());
    assert.equal(u.searchParams.get('route'), 'direct');
    assert.equal(u.searchParams.get('src'), 'schedule');
    assert.equal(u.searchParams.get('email'), 'pat@example.com');
    assert.equal(u.searchParams.get('phone'), '(212) 555-0100');
    assert.equal(u.searchParams.get('ebitda'), null);
    passed++;
    log(`  ok  /schedule submits and hands off to /book (${name})`);
  } catch (err) {
    failures.push(`/schedule ${name}`);
    log(`  FAIL /schedule ${name}\n       ${err && err.stack ? err.stack.split('\n').slice(0, 4).join('\n       ') : err}`);
  } finally {
    await page.close();
  }
}

await browser.close();
server.close();
log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);
