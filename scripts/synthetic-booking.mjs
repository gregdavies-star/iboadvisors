/* ==========================================================================
   Daily synthetic test booking (production), with full clean-up.

     node scripts/synthetic-booking.mjs            both flows
     FLOWS=ibo node scripts/synthetic-booking.mjs  one flow

   Run once a day by .github/workflows/synthetic-booking.yml. Drives the live
   site in headless Chromium exactly as a visitor would, then asks the
   dashboard to delete everything the run created (HubSpot contacts,
   meetings, tasks; the event on Michael's or Darren's Google Calendar; the
   dashboard's rows), and fails if anything is left behind.

     Flow "ibo":     /?learn-more=1 (the Learn More form, as a qualifying
                     owner) -> /book -> the latest open slot -> Confirm ->
                     the cell-phone step (when the switch is on and no
                     number was given on the form) -> confirmation.
                     Alternates by date: odd days $10M+ (Michael's own
                     link), even days $3M - $10M (the round robin). Every
                     third day the cell number is given on the form, to test
                     that the step is skipped.
     Flow "partner": /partnerschedule as a first-time rep: email -> the
                     rep's details (name, cell; no code, the rep has no
                     clients yet) -> a new test client ($12M EBITDA) ->
                     Michael's link -> confirmation. The rep's own HubSpot
                     contact is created too and cleaned up with the client.
                     Follow-ups are not exercised daily: they need a first
                     meeting that has already taken place
                     (npm run test:partner / test:partner-ui cover them).

   Identities: greg+synthetic-<flow>-<run id>@iboadvisors.com (and
   greg+synthetic-partnerref-<run id>@... for the referring partner). The
   dashboard's clean-up refuses any email that does not start with
   greg+synthetic-, so it can never touch a real record. Gmail filters on
   "greg+synthetic" keep the invitations and HubSpot notices out of inboxes.

   The browser only talks to the site, HubSpot's Forms API (the forms the
   pages submit) and Google Fonts: Google Ads, GA4, LinkedIn, Meta and the
   HubSpot tracking script are blocked, so no conversion or analytics fires.

   The latest open slot is used so the test never sits on near-term time a
   prospect might want; it is held for the minute or two the run takes.

   Environment:
     SYNTHETIC_CLEANUP_SECRET  required (shared with the dashboard)
     SITE_URL                  default https://www.iboadvisors.com
     CLEANUP_URL               default https://iboadvisors-dashboard.vercel.app/dashboard/api/synthetic/cleanup
     FLOWS                     default "ibo,partner"
     IBO_BAND                  force '$10M+' or '$3M - $10M'
     IBO_FORM_PHONE            '1' / '0' to force giving the cell on the form
     RUN_ID                    default <yyyymmdd>-<hhmm> UTC
     SUMMARY_FILE              where to write the JSON summary (optional)
     SCREENSHOT_DIR            where to save failure screenshots (optional)
     DRY_RUN=1                 check the live pages without creating anything:
                               HubSpot form posts and /api/book and
                               /api/partner-book are answered by fakes, the
                               clean-up is skipped (availability is real)
   Exit code 1 when a flow fails or its clean-up is not complete.
   ========================================================================== */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { chromium } = require('playwright');

const SITE = (process.env.SITE_URL || 'https://www.iboadvisors.com').replace(/\/$/, '');
const CLEANUP_URL = process.env.CLEANUP_URL || 'https://iboadvisors-dashboard.vercel.app/dashboard/api/synthetic/cleanup';
const SECRET = process.env.SYNTHETIC_CLEANUP_SECRET || '';
const FLOWS = (process.env.FLOWS || 'ibo,partner').split(',').map((s) => s.trim()).filter(Boolean);
const now = new Date();
const RUN_ID = process.env.RUN_ID || now.toISOString().replace(/[-:]/g, '').replace('T', '-').slice(0, 13).toLowerCase();
const DAY = now.getUTCDate();
const TEST_PHONE = '(212) 555-0142'; // a fictional 555-01xx number
const DRY_RUN = process.env.DRY_RUN === '1';
const SYNTHETIC_RE = /^greg\+synthetic-[a-z0-9-]{1,60}@iboadvisors\.com$/;

const log = (...a) => console.log(`[synthetic ${new Date().toISOString().slice(11, 19)}]`, ...a);
const email = (tag) => {
  const e = `greg+synthetic-${tag}-${RUN_ID}@iboadvisors.com`;
  if (!SYNTHETIC_RE.test(e)) throw new Error(`bad synthetic email ${e}`);
  return e;
};

const ALLOWED_HOSTS = new Set([new URL(SITE).host, 'api.hsforms.com', 'fonts.googleapis.com', 'fonts.gstatic.com']);

async function newPage(browser) {
  const context = await browser.newContext({ timezoneId: 'America/New_York', locale: 'en-US', viewport: { width: 1280, height: 900 } });
  const blocked = new Set();
  await context.route('**/*', (route) => {
    let host = '';
    let pathname = '';
    try { ({ host, pathname } = new URL(route.request().url())); } catch { /* data: etc. */ }
    if (DRY_RUN && route.request().method() === 'POST') {
      if (host === 'api.hsforms.com') return route.fulfill({ contentType: 'application/json', body: '{"inlineMessage":"dry run"}' });
      if (pathname === '/api/book-event') return route.fulfill({ status: 204, body: '' });
      // The rep sign-in creates the rep's HubSpot contact on 'register'.
      if (pathname === '/api/partner-session') {
        const b = JSON.parse(route.request().postData() || '{}');
        const reply = b.action === 'start' ? { status: 'new' }
          : b.action === 'register' ? { status: 'signed_in', verified: false, rep: { firstName: b.firstName, lastName: b.lastName, email: b.email, cell: b.cell }, opportunities: [] }
            : b.action === 'check_client' ? { result: 'ok' } : { status: 'none' };
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify(reply) });
      }
      if (pathname === '/api/book' || pathname === '/api/partner-book') {
        const b = JSON.parse(route.request().postData() || '{}');
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify({
          ok: true, start: b.startTime, end: b.startTime + 1800000, calendar: 'michael', band: b.band || null,
          hubspot: { organizer: { email: 'michael@iboadvisors.com', firstName: 'Michael', lastName: 'Chasen' } },
        }) });
      }
    }
    if (!host || ALLOWED_HOSTS.has(host)) return route.continue();
    blocked.add(host);
    return route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(30000);
  return { context, page, blocked };
}

// Pages forward through every month with open times and picks the last open
// day of the last such month, then its last time. prefix is 'book' or 'ps'.
async function pickLatestSlot(page, prefix, timeClass) {
  const openDays = `#${prefix}-cal-body button[data-day]`;
  const next = page.locator(`#${prefix}-month-next`);
  const prev = page.locator(`#${prefix}-month-prev`);
  const monthLabel = page.locator(`#${prefix}-cal-month`);
  // A month's open days, waiting up to `ms` for them to render (0 = none).
  const daysIn = async (ms) => {
    const until = Date.now() + ms;
    for (;;) {
      const n = await page.locator(openDays).count();
      if (n || Date.now() > until) return n;
      await page.waitForTimeout(400);
    }
  };
  const move = async (button) => {
    const before = await monthLabel.textContent();
    await button.click();
    await page.waitForFunction(([sel, was]) => document.querySelector(sel).textContent !== was,
      [`#${prefix}-cal-month`, before], { timeout: 15000 });
  };
  if (!(await daysIn(45000))) throw new Error('no open days found');
  let steps = 0;
  let best = 0;
  while (steps < 4 && (await next.isEnabled())) {
    await move(next);
    steps++;
    if (await daysIn(10000)) best = steps;
  }
  while (steps > best) {
    await move(prev);
    steps--;
  }
  const days = page.locator(openDays);
  const n = await daysIn(20000);
  if (!n) throw new Error('open days vanished');
  await days.nth(n - 1).click();
  const times = page.locator(`#${prefix}-times .${timeClass}`);
  await times.first().waitFor();
  const t = await times.count();
  await times.nth(t - 1).click();
  const day = await days.nth(n - 1).getAttribute('data-day');
  return `${day} ${(await times.nth(t - 1).textContent()).trim()}`;
}

async function failShot(page, name) {
  const dir = process.env.SCREENSHOT_DIR;
  if (!dir || !page) return;
  try {
    fs.mkdirSync(dir, { recursive: true });
    await page.screenshot({ path: path.join(dir, `${name}-${RUN_ID}.png`), fullPage: true });
  } catch { /* best effort */ }
}

/* ---- Flow A: Learn More -> /book ---- */
async function iboFlow(browser) {
  const band = process.env.IBO_BAND || (DAY % 2 ? '$10M+' : '$3M - $10M');
  const formPhone = process.env.IBO_FORM_PHONE ? process.env.IBO_FORM_PHONE === '1' : DAY % 3 === 0;
  const visitor = email('ibo');
  const result = { flow: 'ibo', emails: [visitor], band, formPhone, status: 'failed', startedAt: Date.now() };
  const { context, page, blocked } = await newPage(browser);
  try {
    log(`ibo: band ${band}, cell on form: ${formPhone}`);
    await page.goto(`${SITE}/?learn-more=1&utm_source=synthetic`);
    await page.locator('#ibo-modal-overlay').waitFor({ state: 'visible' });
    await page.fill('#ibo-fullName', `Synthetic Test${RUN_ID.replace(/\D/g, '').slice(-6)}`);
    await page.fill('#ibo-email', visitor);
    if (formPhone) await page.fill('#ibo-cellNumber', TEST_PHONE);
    await page.check('#ibo-role-owner');
    await page.selectOption('#ibo-ebitdaBand', band);
    const availability = page.waitForResponse((r) => r.url().includes('/api/availability'), { timeout: 60000 });
    await page.click('#ibo-modal-submit');
    await page.waitForURL(/\/book(\?|\/|$)/, { timeout: 60000 });
    const avail = await (await availability).json();
    result.requirePhone = avail.requirePhone === true;
    result.calendar = avail.calendar;

    result.slotLabel = await pickLatestSlot(page, 'book', 'bk-time');
    log(`ibo: picked ${result.slotLabel} on ${avail.calendar}`);
    const bookResponse = page.waitForResponse((r) => r.url().endsWith('/api/book') && r.request().method() === 'POST', { timeout: 90000 });
    await page.click('#book-confirm');

    const expectStep = result.requirePhone && !formPhone;
    if (expectStep) {
      await page.locator('#book-phone').waitFor({ state: 'visible', timeout: 15000 });
      result.phoneStepShown = true;
      await page.fill('#book-phone', TEST_PHONE);
      await page.click('#book-confirm');
    } else {
      result.phoneStepShown = await page.locator('#book-phone').isVisible();
      if (result.phoneStepShown) throw new Error('the cell-phone step appeared although it should have been skipped');
    }

    const res = await bookResponse;
    const data = await res.json().catch(() => null);
    if (!res.ok() || !data || !data.ok) throw new Error(`/api/book answered ${res.status()} ${data && data.error}`);
    result.slotStart = data.start;
    result.calendar = data.calendar;
    result.host = data.hubspot && data.hubspot.organizer && data.hubspot.organizer.email;
    await page.locator('#book-state-confirmed').waitFor({ state: 'visible', timeout: 30000 });
    result.confirmationHost = (await page.locator('#book-confirmed-title [data-host="name"]').textContent()).trim();
    if (expectStep && !result.phoneStepShown) throw new Error('cell-phone step expected but not shown');
    result.status = 'passed';
    log(`ibo: booked with ${result.confirmationHost} (${result.host || 'host unknown'})`);
  } catch (err) {
    result.error = String(err && err.message || err).slice(0, 500);
    log(`ibo: FAILED ${result.error}`);
    await failShot(page, 'ibo');
  } finally {
    result.blockedHosts = [...blocked].sort();
    await page.waitForTimeout(3000); // let keepalive funnel beacons land
    await context.close();
  }
  return result;
}

/* ---- Flow B: /partnerschedule ---- */
async function partnerFlow(browser) {
  const client = email('partner');
  const partner = email('partnerref');
  const result = { flow: 'partner', emails: [client, partner], status: 'failed', startedAt: Date.now(), calendar: 'michael' };
  const { context, page, blocked } = await newPage(browser);
  try {
    await page.goto(`${SITE}/partnerschedule`);
    const tag = RUN_ID.replace(/\D/g, '').slice(-6);
    await page.fill('#ps-rep-email', partner);
    await page.click('#ps-email-submit');
    await page.locator('#ps-rep-first').waitFor({ state: 'visible' });
    await page.fill('#ps-rep-first', 'Synthetic');
    await page.fill('#ps-rep-last', `Partner${tag}`);
    await page.fill('#ps-rep-cell', '(555) 010-0100');
    await page.click('#ps-rep-submit');
    await page.locator('#ps-client-name').waitFor({ state: 'visible' });
    await page.fill('#ps-client-name', `Synthetic Client${RUN_ID.replace(/\D/g, '').slice(-6)}`);
    await page.fill('#ps-client-email', client);
    await page.fill('#ps-client-revenue', '60M');
    await page.fill('#ps-client-ebitda', '12M');
    await page.keyboard.press('Escape').catch(() => {});
    await page.keyboard.press('Tab').catch(() => {});
    await page.click('#ps-form-submit');
    result.slotLabel = await pickLatestSlot(page, 'ps', 'ps-time');
    log(`partner: picked ${result.slotLabel}`);
    const bookResponse = page.waitForResponse((r) => r.url().endsWith('/api/partner-book') && r.request().method() === 'POST', { timeout: 90000 });
    await page.click('#ps-confirm');
    const res = await bookResponse;
    const data = await res.json().catch(() => null);
    if (!res.ok() || !data || !data.ok) throw new Error(`/api/partner-book answered ${res.status()} ${data && data.error}`);
    result.slotStart = data.start;
    result.host = data.hubspot && data.hubspot.organizer && data.hubspot.organizer.email;
    await page.locator('#ps-state-confirmed').waitFor({ state: 'visible', timeout: 30000 });
    result.status = 'passed';
    log(`partner: booked (${result.host || 'host unknown'})`);
  } catch (err) {
    result.error = String(err && err.message || err).slice(0, 500);
    log(`partner: FAILED ${result.error}`);
    await failShot(page, 'partner');
  } finally {
    result.blockedHosts = [...blocked].sort();
    await context.close();
  }
  return result;
}

/* ---- Clean-up (always, even after a failure: a half-made booking still has to go) ---- */
async function cleanup(result) {
  const body = {
    runId: RUN_ID,
    flow: result.flow,
    emails: result.emails,
    test: {
      status: result.status,
      host: result.host,
      calendar: result.calendar,
      slotStart: result.slotStart,
      startedAt: result.startedAt,
      error: result.error,
    },
  };
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      const res = await fetch(CLEANUP_URL, {
        method: 'POST',
        headers: { Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(310000),
      });
      const data = await res.json().catch(() => null);
      if (res.ok && data) return data;
      log(`${result.flow}: clean-up answered ${res.status}`);
      if (res.status === 400 || res.status === 401) return { ok: false, error: `HTTP ${res.status}`, data };
    } catch (err) {
      log(`${result.flow}: clean-up request failed: ${err.message}`);
    }
    await new Promise((r) => setTimeout(r, 15000));
  }
  return { ok: false, error: 'clean-up did not answer' };
}

function funnelProblems(result, c) {
  // Only the /book flow sends funnel events, and only a booked run must have them.
  if (result.flow !== 'ibo' || result.status !== 'passed') return [];
  const by = (c.funnelEvents && c.funnelEvents.byEvent) || {};
  const problems = [];
  if (!by.booked) problems.push('no "booked" funnel event reached the dashboard');
  if (!by.confirm_clicked) problems.push('no "confirm_clicked" funnel event reached the dashboard');
  if (result.phoneStepShown && !by.phone_step_shown) problems.push('no "phone_step_shown" funnel event reached the dashboard');
  return problems;
}

if (!SECRET && !DRY_RUN) {
  console.error('SYNTHETIC_CLEANUP_SECRET is not set');
  process.exit(1);
}

log(`run ${RUN_ID} against ${SITE}: ${FLOWS.join(', ')}`);
const browser = await chromium.launch();
const summary = { runId: RUN_ID, site: SITE, flows: [] };
let failed = false;
for (const flow of FLOWS) {
  const result = flow === 'partner' ? await partnerFlow(browser) : flow === 'ibo' ? await iboFlow(browser) : null;
  if (!result) { log(`unknown flow ${flow}`); failed = true; continue; }
  const c = DRY_RUN ? { ok: true, cleanupStatus: 'clean', dryRun: true, funnelEvents: { byEvent: { booked: 1, confirm_clicked: 1, phone_step_shown: 1 } } } : await cleanup(result);
  result.cleanup = { ok: c.ok, status: c.cleanupStatus, deleted: c.deleted, remaining: c.remaining, warnings: c.warnings, funnelEvents: c.funnelEvents, error: c.error };
  result.funnelProblems = funnelProblems(result, c);
  log(`${flow}: test ${result.status}; clean-up ${c.cleanupStatus || c.error || 'unknown'}${c.deleted ? ' ' + JSON.stringify(c.deleted) : ''}`);
  for (const p of result.funnelProblems) log(`${flow}: ${p}`);
  if (result.status !== 'passed' || c.ok !== true || c.cleanupStatus !== 'clean' || result.funnelProblems.length) failed = true;
  summary.flows.push(result);
}
await browser.close();

if (process.env.SUMMARY_FILE) fs.writeFileSync(process.env.SUMMARY_FILE, JSON.stringify(summary, null, 2));
log(failed ? 'RESULT: FAILED' : 'RESULT: passed and cleaned up');
process.exit(failed ? 1 : 0);
