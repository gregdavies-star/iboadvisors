/* ==========================================================================
   IBO Advisors - POST /api/book-event

   The /book page's funnel beacons (see api/_events.js): confirm_clicked,
   phone_step_shown, phone_submitted and booking_failed. `booked` is never
   accepted here; /api/book reports it after HubSpot confirms the booking.

     POST /api/book-event   Content-Type: application/json
       { sid, event, occurredAt?, src?, band?, calendar?, email?,
         firstName?, lastName?, slotStart?, reason?, gateOn?, phoneFromForm? }
       -> 204 (also when forwarding is not configured or fails: the page
          never waits on or reacts to this)
       -> 400 / 403 / 405 / 415 / 429 on a bad request

   Public by nature, so: same-origin only, JSON only, small body, strict
   field validation, a per-IP cap. Nothing is logged.
   ========================================================================== */

import { send, header, sameOrigin, readBody } from './_scheduler.js';
import { normaliseEvent, forwardEvents } from './_events.js';

const MAX_PER_IP = 60;
const IP_WINDOW_MS = 10 * 60 * 1000;
const hits = new Map();

function overLimit(ip, now) {
  const entry = hits.get(ip);
  if (!entry || now - entry.start > IP_WINDOW_MS) {
    hits.set(ip, { start: now, count: 1 });
    if (hits.size > 500) hits.delete(hits.keys().next().value);
    return false;
  }
  entry.count++;
  return entry.count > MAX_PER_IP;
}

export function resetEventLimits() { hits.clear(); }

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return send(res, 405, { ok: false, error: 'method_not_allowed' });
  }
  if (!sameOrigin(req)) return send(res, 403, { ok: false, error: 'forbidden_origin' });
  if (!/^application\/json\b/i.test(header(req, 'content-type'))) {
    return send(res, 415, { ok: false, error: 'unsupported_media_type' });
  }

  let body;
  try { body = await readBody(req); } catch { return send(res, 400, { ok: false, error: 'invalid_request' }); }
  const event = normaliseEvent(body);
  if (!event) return send(res, 400, { ok: false, error: 'invalid_request' });

  const ip = String(header(req, 'x-forwarded-for')).split(',')[0].trim() || 'unknown';
  if (overLimit(ip, Date.now())) return send(res, 429, { ok: false, error: 'rate_limited' });

  if (!event.occurredAt || Math.abs(event.occurredAt - Date.now()) > 10 * 60 * 1000) event.occurredAt = Date.now();
  await forwardEvents([event]);
  res.statusCode = 204;
  res.setHeader('Cache-Control', 'no-store');
  res.end();
}
