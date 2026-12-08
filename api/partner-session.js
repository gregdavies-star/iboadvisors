/* ==========================================================================
   IBO Advisors - /api/partner-session (the rep sign-in for /partnerschedule)

   GET  /api/partner-session
     -> 200 { status: 'signed_in', verified, rep, opportunities } with a
        valid ibo_ps cookie, else 200 { status: 'none' }.

   POST /api/partner-session   Content-Type: application/json
     { action: 'start', email }
       -> { status: 'signed_in', ... }      a session for this email exists
       -> { status: 'new' }                 never referred anyone and not a
                                            known rep: ask for the rep's
                                            details, no code
       -> { status: 'code_sent', challenge } has referred clients, or is a
                                            known rep (flagged, with name and
                                            cell): a 6-digit code by email
     { action: 'verify', email, challenge, code }
       -> { status: 'signed_in', verified: true, ... } and a 30-day cookie
       -> 400 wrong_code | code_expired | too_many_tries
     { action: 'register', email, firstName, lastName, cell }
       Only for an email that has referred nobody and is not a known rep
       (409 needs_code otherwise).
       Creates or updates the rep's HubSpot contact (ibo_partner_rep = true;
       cell is required) and sets a 2-hour unverified cookie.
       -> { status: 'signed_in', verified: false, rep, opportunities: [] }
     { action: 'check_client', email }   (needs a session)
       Before the new-opportunity form goes to HubSpot: is this client free
       to book as a first meeting by this rep?
       -> { result: 'ok' }
       -> { result: 'existing_opportunity', opportunity }  the rep's own
          client with a held or upcoming first meeting (the page points at
          the chip instead)
       -> { result: 'contact_michael' }   someone else's referral, or a
          contact already in conversation; the page says to email Michael.
          Deliberately says no more than that.
     { action: 'signout' } -> { status: 'none' } and the cookie cleared.

   Errors: invalid_request 400, forbidden_origin 403, not_configured 503,
   rate_limited 429, unauthorized 401, upstream_error 502.

   Safety: same-origin JSON POSTs only (as /api/partner-book); rate limits per
   IP and per email on 'start' (each one may send an email) and per challenge
   on 'verify'. 'start' never says whether an email belongs to a rep beyond
   new / code_sent. Logs carry status codes only.
   See ./_partner.js for the data model and the cookie.
   ========================================================================== */

import { send, header, sameOrigin, readBody, cleanEmail, cleanPhone, clean } from './_scheduler.js';
import {
  isConfigured, readSession, sessionCookie, clearCookie, newCode, makeChallenge, checkChallenge, challengeNonce,
  limited, clientIp, findContactByEmail, countReferred, isKnownRep, listOpportunities, repView, upsertRep, sendCodeEmail,
  meetingsFor, opportunityStatus, REP_PROPS, CLIENT_PROPS, MAX_CODE_TRIES, checkViewAs, viewAsCookie,
} from './_partner.js';
import { sendAlert } from './_alert.js';

const WINDOW_MS = 15 * 60 * 1000;

function fail(res, status, error, message) {
  return send(res, status, { ok: false, error, message });
}

async function signedIn(token, session, now) {
  const contact = await findContactByEmail(token, session.email, REP_PROPS);
  const rep = contact ? repView(contact) : { firstName: '', lastName: '', email: session.email, cell: '' };
  rep.email = session.email;
  const opportunities = await listOpportunities(token, session.email, now);
  const out = { status: 'signed_in', verified: session.verified, rep, opportunities };
  if (session.viewAs) out.viewAs = true;
  return out;
}

function upstream(res, where, err) {
  const timedOut = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
  console.warn(`[partner-session] ${where} failed`, { status: err && err.upstreamStatus ? err.upstreamStatus : null, timedOut });
  return fail(res, 502, 'upstream_error', 'Could not reach HubSpot. Try again in a minute.');
}

export default async function handler(req, res) {
  if (req.method !== 'GET' && req.method !== 'POST') {
    res.setHeader('Allow', 'GET, POST');
    return fail(res, 405, 'method_not_allowed', 'Use GET or POST.');
  }
  const token = process.env.IBO_HUBSPOT_SERVICE_KEY;
  if (!token || !isConfigured()) {
    console.error('[partner-session] IBO_HUBSPOT_SERVICE_KEY or PARTNER_SESSION_SECRET is not set');
    return fail(res, 503, 'not_configured', 'Sign-in is not configured on this deployment.');
  }
  const now = Date.now();
  const session = readSession(req, now);

  if (req.method === 'GET') {
    if (!session) return send(res, 200, { status: 'none' });
    try { return send(res, 200, await signedIn(token, session, now)); } catch (err) { return upstream(res, 'session read', err); }
  }

  if (!sameOrigin(req)) return fail(res, 403, 'forbidden_origin', 'Cross-origin requests are not accepted.');
  if (!/^application\/json\b/i.test(header(req, 'content-type'))) return fail(res, 415, 'unsupported_media_type', 'Send JSON.');
  let body;
  try { body = await readBody(req); } catch { return fail(res, 400, 'invalid_request', 'Body must be valid JSON.'); }
  if (!body || typeof body !== 'object') return fail(res, 400, 'invalid_request', 'Body must be a JSON object.');
  const action = body.action;
  const ip = clientIp(req);

  if (action === 'signout') {
    res.setHeader('Set-Cookie', clearCookie());
    return send(res, 200, { status: 'none' });
  }

  if (action === 'start') {
    const email = cleanEmail(body.email);
    if (!email) return fail(res, 400, 'invalid_request', 'Enter a valid email address.');
    if (typeof body.viewAs === 'string' && body.viewAs) {
      // Staff viewing the page as this rep: the passphrase, never a code.
      if (limited(`viewas:${ip}`, 5, WINDOW_MS, now)) return fail(res, 429, 'rate_limited', 'Too many attempts. Wait a few minutes and try again.');
      if (!checkViewAs(body.viewAs)) {
        console.warn('[partner-session] view-as refused');
        return fail(res, 403, 'view_as_refused', 'That didn’t work.');
      }
      console.info('[partner-session] view-as started', { rep: email });
      res.setHeader('Set-Cookie', viewAsCookie(email, now));
      try { return send(res, 200, await signedIn(token, { email, verified: true, viewAs: true }, now)); } catch (err) { return upstream(res, 'session read', err); }
    }
    if (session && session.email === email && !session.viewAs) {
      try { return send(res, 200, await signedIn(token, session, now)); } catch (err) { return upstream(res, 'session read', err); }
    }
    if (limited(`ip:${ip}`, 30, WINDOW_MS, now) || limited(`start:${email}`, 5, WINDOW_MS, now)) {
      return fail(res, 429, 'rate_limited', 'Too many attempts. Wait a few minutes and try again.');
    }
    let count;
    let known = false;
    try {
      count = await countReferred(token, email);
      if (!count) known = isKnownRep(await findContactByEmail(token, email, REP_PROPS));
    } catch (err) { return upstream(res, 'referral lookup', err); }
    if (!count && !known) {
      // A different rep's cookie in this browser no longer applies.
      if (session) res.setHeader('Set-Cookie', clearCookie());
      return send(res, 200, { status: 'new' });
    }
    const code = newCode();
    try {
      await sendCodeEmail(email, code);
    } catch (err) {
      console.warn('[partner-session] code email failed', { status: err && err.upstreamStatus ? err.upstreamStatus : null, notConfigured: !!(err && err.notConfigured) });
      sendAlert({ title: 'Partner sign-in code email failed', fields: { status: err && err.upstreamStatus, notConfigured: !!(err && err.notConfigured) } }).catch(() => {});
      return fail(res, 502, 'email_failed', 'We couldn’t send your code.');
    }
    return send(res, 200, { status: 'code_sent', challenge: makeChallenge(email, code, now) });
  }

  if (action === 'verify') {
    const email = cleanEmail(body.email);
    const challenge = typeof body.challenge === 'string' ? body.challenge : '';
    const code = String(body.code || '').replace(/\s+/g, '');
    if (!email || !challenge) return fail(res, 400, 'invalid_request', 'Start again.');
    const nonce = challengeNonce(challenge);
    if (!nonce) return fail(res, 400, 'invalid_request', 'Start again.');
    if (limited(`verify:${nonce}`, MAX_CODE_TRIES, 15 * 60 * 1000, now) || limited(`vip:${ip}`, 30, WINDOW_MS, now)) {
      return fail(res, 400, 'too_many_tries', 'Too many tries. Send a new code.');
    }
    const result = checkChallenge(challenge, email, code, now);
    if (result === 'expired') return fail(res, 400, 'code_expired', 'That code has expired. Send a new one.');
    if (result !== 'ok') return fail(res, 400, result === 'invalid' ? 'invalid_request' : 'wrong_code', 'That code isn’t right.');
    const s = { email, verified: true };
    res.setHeader('Set-Cookie', sessionCookie(email, true, now));
    try { return send(res, 200, await signedIn(token, s, now)); } catch (err) { return upstream(res, 'session read', err); }
  }

  if (action === 'register') {
    const email = cleanEmail(body.email);
    const firstName = clean(body.firstName, 100);
    const lastName = clean(body.lastName, 100);
    const cell = cleanPhone(body.cell);
    const errors = [];
    if (!email) errors.push('email');
    if (!firstName) errors.push('firstName');
    if (!lastName) errors.push('lastName');
    if (!cell) errors.push('cell');
    if (errors.length) return send(res, 400, { ok: false, error: 'invalid_request', message: 'Check the highlighted fields.', fields: errors });
    if (limited(`reg:${ip}`, 20, WINDOW_MS, now)) return fail(res, 429, 'rate_limited', 'Too many attempts. Wait a few minutes and try again.');
    try {
      if (await countReferred(token, email)) return fail(res, 409, 'needs_code', 'This email already has clients with us. Sign in with a code.');
      if (isKnownRep(await findContactByEmail(token, email, REP_PROPS))) return fail(res, 409, 'needs_code', 'We already have your details. Sign in with a code.');
      const saved = await upsertRep(token, { email, firstName, lastName, cell });
      if (saved.missingProperty) {
        sendAlert({ title: 'Partner rep saved without the ibo_partner_rep flag', fields: { fix: 'Create the contact property ibo_partner_rep (single checkbox) in HubSpot.' } }).catch(() => {});
      }
    } catch (err) {
      return upstream(res, 'rep save', err);
    }
    res.setHeader('Set-Cookie', sessionCookie(email, false, now));
    return send(res, 200, { status: 'signed_in', verified: false, rep: { firstName, lastName, email, cell }, opportunities: [] });
  }

  if (action === 'check_client') {
    if (!session) return fail(res, 401, 'unauthorized', 'Sign in again.');
    const email = cleanEmail(body.email);
    if (!email) return fail(res, 400, 'invalid_request', 'Enter a valid email address.');
    if (email === session.email) return send(res, 200, { result: 'same_as_rep' });
    try {
      const contact = await findContactByEmail(token, email, CLIENT_PROPS);
      if (!contact) return send(res, 200, { result: 'ok' });
      const p = contact.properties || {};
      const referrer = String(p.referring_partner_email || '').trim().toLowerCase();
      const s = opportunityStatus((await meetingsFor(token, [String(contact.id)]))[String(contact.id)], now);
      if (referrer && referrer !== session.email) return send(res, 200, { result: 'contact_michael' });
      if (s.status === 'none') return send(res, 200, { result: 'ok' });
      if (referrer === session.email) {
        return send(res, 200, { result: 'existing_opportunity', opportunity: { id: String(contact.id), status: s.status, nextMeeting: s.nextMeeting } });
      }
      return send(res, 200, { result: 'contact_michael' });
    } catch (err) {
      return upstream(res, 'client check', err);
    }
  }

  return fail(res, 400, 'invalid_request', 'Unknown action.');
}
