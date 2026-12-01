/* ==========================================================================
   IBO Advisors - booking funnel events (not a route: the underscore keeps
   Vercel from deploying it).

   The /book funnel (confirm clicked, cell-phone step shown, cell submitted,
   booking failed, booked) is stored in the dashboard's Supabase so the
   dashboard can count, per day, how many visitors abandon at the cell-phone
   step. The site holds no database credentials: events are forwarded
   server-to-server to the dashboard's ingest route with a shared secret.

     BOOKING_EVENTS_URL    the dashboard ingest route; default
                           https://iboadvisors-dashboard.vercel.app/dashboard/api/booking-events
     BOOKING_EVENT_SECRET  shared with the dashboard project. Unset = events
                           are dropped silently (nothing on the page or in a
                           booking ever depends on them).

   Also the home of the cell-phone gate switch, IBO_REQUIRE_PHONE ("1", "true"
   or "on" turns it on), read per request so it can be flipped in Vercel
   without a code change (a redeploy applies the new value).

   Events carry the visitor's name and email (the dashboard lists who
   abandoned so they can be followed up) but never the phone number, and
   nothing here is logged.
   ========================================================================== */

import { clean, cleanEmail } from './_scheduler.js';

const DEFAULT_EVENTS_URL = 'https://iboadvisors-dashboard.vercel.app/dashboard/api/booking-events';
const FORWARD_TIMEOUT_MS = 1500;

export const FUNNEL_EVENTS = ['confirm_clicked', 'phone_step_shown', 'phone_submitted', 'booking_failed', 'booked'];
// The browser may report every event except `booked`, which only /api/book sends.
export const BROWSER_EVENTS = FUNNEL_EVENTS.filter((e) => e !== 'booked');
const SID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const SRC_RE = /^[a-z0-9_.-]{1,40}$/;

export function requirePhone() {
  return /^(1|true|on|yes)$/i.test(String(process.env.IBO_REQUIRE_PHONE || '').trim());
}

export function validSid(value) {
  return typeof value === 'string' && SID_RE.test(value) ? value : null;
}

function ms(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

// One event in the dashboard's shape, or null when it is not acceptable.
// Unknown fields are dropped; strings are clipped.
export function normaliseEvent(raw, allowed = BROWSER_EVENTS) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  if (!allowed.includes(raw.event)) return null;
  const sid = validSid(raw.sid);
  if (!sid) return null;
  const out = { sid, event: raw.event };
  const occurredAt = ms(raw.occurredAt);
  if (occurredAt) out.occurredAt = occurredAt;
  const src = typeof raw.src === 'string' ? raw.src.toLowerCase() : '';
  if (SRC_RE.test(src)) out.src = src;
  for (const key of ['band', 'reason', 'host']) {
    const v = clean(raw[key], 100);
    if (v) out[key] = v;
  }
  if (raw.calendar === 'michael' || raw.calendar === 'team') out.calendar = raw.calendar;
  const email = raw.email ? cleanEmail(raw.email) : null;
  if (email) out.email = email.toLowerCase();
  for (const [from, max] of [['firstName', 100], ['lastName', 100]]) {
    const v = clean(raw[from], max);
    if (v) out[from] = v;
  }
  const slotStart = ms(raw.slotStart);
  if (slotStart) out.slotStart = slotStart;
  if (typeof raw.gateOn === 'boolean') out.gateOn = raw.gateOn;
  if (typeof raw.phoneFromForm === 'boolean') out.phoneFromForm = raw.phoneFromForm;
  return out;
}

// POST events to the dashboard. Never throws; resolves true when accepted.
export async function forwardEvents(events) {
  const secret = process.env.BOOKING_EVENT_SECRET;
  if (!secret || !events.length) return false;
  const url = process.env.BOOKING_EVENTS_URL || DEFAULT_EVENTS_URL;
  try {
    const response = await globalThis.fetch(url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ events }),
      signal: AbortSignal.timeout(FORWARD_TIMEOUT_MS),
    });
    if (!response.ok) console.warn('[events] dashboard refused events', { status: response.status });
    return response.ok;
  } catch (err) {
    console.warn('[events] could not reach the dashboard', { timedOut: !!(err && (err.name === 'TimeoutError' || err.name === 'AbortError')) });
    return false;
  }
}
