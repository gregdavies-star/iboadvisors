/* ==========================================================================
   IBO Advisors - shared helpers for the /partnerschedule rep flow (not a
   route: the leading underscore keeps Vercel from deploying it).

   Used by /api/partner-session, /api/partner-availability and
   /api/partner-book.

   Who is who
     rep          A salesperson at a referral firm (buy side or sell side). A
                  HubSpot contact, marked with REP_PROPERTY = true. Firms
                  themselves live on the dashboard (Partners page), matched to
                  reps by email domain; nothing here knows about firms.
     opportunity  A prospective client the rep referred: a HubSpot contact
                  whose referring_partner_email is the rep's email. Reps see
                  only their own (never a colleague's at the same firm).

   Opportunity status, from the meetings associated with the client contact
   (a meeting counts unless its outcome is CANCELED or NO_SHOW):
     active          a counted meeting has started: the first meeting is
                     held, so the rep can book follow-ups (a chip).
     first_upcoming  no held meeting, but a counted one is still ahead (a
                     greyed chip; nothing to book, and the client cannot be
                     entered again as a new opportunity).
     none            no counted meeting (never booked, or only cancelled /
                     no-show). Not shown; the rep books a fresh first meeting
                     through the new-opportunity form, which re-uses the
                     existing HubSpot contact.

   Sign-in (Greg, Dec 2026): a rep who has never referred a client types an
   email and their details, with no code (there is nothing of theirs to
   show). A rep with at least one referred client gets a 6-digit code by
   email first, because the next screen lists their clients. The code is
   stateless: the browser holds a signed challenge (email, expiry, nonce)
   whose HMAC covers the code, so the server keeps nothing between the two
   calls. Wrong guesses are limited per challenge and per IP in memory (per
   warm instance; the 10-minute expiry bounds the rest).

   Session cookie ibo_ps (HttpOnly, Secure, SameSite=Lax, Path=/api; a path of
   /api/partner would not match /api/partner-session):
   "<base64url(json)>.<hmac>", json = { e: email, x: expiry ms, v: verified }.
   Verified sessions (code entered) last 30 days. Unverified ones (a first
   time rep who registered without a code) last 2 hours and only ever see
   what that rep has just created; once the rep has referred anyone, coming
   back means a code.

   Environment
     IBO_HUBSPOT_SERVICE_KEY   HubSpot service key. Scopes used here:
                               crm.objects.contacts.read/write (reps,
                               opportunities, meetings via associations).
     PARTNER_SESSION_SECRET    HMAC secret for the cookie and the code
                               challenge (any long random string). Unset ->
                               /api/partner-session answers 503.
     RESEND_API_KEY            Sends the sign-in code (same Resend account as
                               the dashboard; iboadvisors.com is verified).
     PARTNER_CODE_FROM         Optional sender, default
                               "IBO Advisors <partners@iboadvisors.com>".

   Logging: status codes and counts only. Never names, emails, phones, codes.
   ========================================================================== */

import crypto from 'node:crypto';
import { header } from './_scheduler.js';

export const HS_BASE = 'https://api.hubapi.com';
export const REP_PROPERTY = 'ibo_partner_rep';
export const COOKIE_NAME = 'ibo_ps';
export const VERIFIED_MS = 30 * 24 * 3600 * 1000;
export const UNVERIFIED_MS = 2 * 3600 * 1000;
export const CODE_TTL_MS = 10 * 60 * 1000;
export const MAX_CODE_TRIES = 5;
const HS_TIMEOUT_MS = 8000;
const MAX_OPPORTUNITIES = 100;

export const CLIENT_PROPS = [
  'firstname', 'lastname', 'email', 'company', 'mobilephone', 'phone', 'annualrevenue',
  'exact_annual_ebitda', 'what_is_your_approximate_annual_ebitda_profit', 'referring_partner_email',
];
export const REP_PROPS = ['firstname', 'lastname', 'email', 'mobilephone', 'phone', REP_PROPERTY];

/* ---- signing ---- */

function secret() {
  return process.env.PARTNER_SESSION_SECRET || '';
}

function b64url(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function hmac(text) {
  return b64url(crypto.createHmac('sha256', secret()).update(text).digest());
}

function safeEqual(a, b) {
  const x = Buffer.from(String(a));
  const y = Buffer.from(String(b));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

function sealed(obj) {
  const body = b64url(JSON.stringify(obj));
  return `${body}.${hmac(body)}`;
}

function unseal(text) {
  if (typeof text !== 'string' || text.length > 2000) return null;
  const dot = text.lastIndexOf('.');
  if (dot < 1) return null;
  const body = text.slice(0, dot);
  if (!safeEqual(text.slice(dot + 1), hmac(body))) return null;
  try {
    return JSON.parse(Buffer.from(body.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8'));
  } catch {
    return null;
  }
}

export function isConfigured() {
  return secret().length >= 16;
}

/* ---- code challenge ---- */

export function newCode() {
  return String(crypto.randomInt(0, 1000000)).padStart(6, '0');
}

// -> the opaque challenge the browser keeps; the code itself is not in it.
export function makeChallenge(email, code, now = Date.now()) {
  const c = { e: email, x: now + CODE_TTL_MS, n: b64url(crypto.randomBytes(9)) };
  c.h = hmac(`code|${c.e}|${c.x}|${c.n}|${code}`);
  return sealed(c);
}

// -> 'ok' | 'expired' | 'wrong' | 'invalid'
export function checkChallenge(challenge, email, code, now = Date.now()) {
  const c = unseal(challenge);
  if (!c || c.e !== email || typeof c.x !== 'number' || typeof c.n !== 'string' || typeof c.h !== 'string') return 'invalid';
  if (c.x < now) return 'expired';
  if (!/^\d{6}$/.test(String(code || ''))) return 'wrong';
  return safeEqual(c.h, hmac(`code|${c.e}|${c.x}|${c.n}|${code}`)) ? 'ok' : 'wrong';
}

export function challengeNonce(challenge) {
  const c = unseal(challenge);
  return c && typeof c.n === 'string' ? c.n : null;
}

/* ---- in-memory limiter (per warm instance) ---- */

const buckets = new Map();
export function limited(key, max, windowMs, now = Date.now()) {
  const b = buckets.get(key);
  if (!b || now - b.t > windowMs) {
    buckets.set(key, { t: now, n: 1 });
    if (buckets.size > 5000) buckets.delete(buckets.keys().next().value);
    return false;
  }
  b.n += 1;
  return b.n > max;
}
export function resetLimits() { buckets.clear(); }

export function clientIp(req) {
  return String(header(req, 'x-forwarded-for') || header(req, 'x-real-ip') || '').split(',')[0].trim() || 'unknown';
}

/* ---- session cookie ---- */

export function readSession(req, now = Date.now()) {
  const raw = header(req, 'cookie');
  if (!raw || !isConfigured()) return null;
  for (const part of String(raw).split(';')) {
    const i = part.indexOf('=');
    if (i < 0 || part.slice(0, i).trim() !== COOKIE_NAME) continue;
    const s = unseal(decodeURIComponent(part.slice(i + 1).trim()));
    if (s && typeof s.e === 'string' && typeof s.x === 'number' && s.x > now) return { email: s.e, verified: s.v === true, expires: s.x, viewAs: s.a === 1 };
    return null;
  }
  return null;
}

export function sessionCookie(email, verified, now = Date.now()) {
  const x = now + (verified ? VERIFIED_MS : UNVERIFIED_MS);
  const value = encodeURIComponent(sealed({ e: email, x, v: !!verified }));
  return `${COOKIE_NAME}=${value}; Path=/api; Max-Age=${Math.floor((x - now) / 1000)}; HttpOnly; Secure; SameSite=Lax`;
}

// View as a rep (Greg, 8 Dec 2026): IBO staff type a rep's email and the
// passphrase in PARTNER_VIEW_AS_SECRET (12+ characters; unset turns it off)
// and see the page as that rep for 2 hours. View only: /api/partner-book
// refuses the session and the page sends nothing to HubSpot.
export const VIEW_AS_MS = 2 * 3600 * 1000;

export function viewAsEnabled() {
  return String(process.env.PARTNER_VIEW_AS_SECRET || '').length >= 12;
}

export function checkViewAs(passphrase) {
  if (!viewAsEnabled() || typeof passphrase !== 'string' || !passphrase) return false;
  const a = crypto.createHash('sha256').update(passphrase.trim()).digest();
  const b = crypto.createHash('sha256').update(String(process.env.PARTNER_VIEW_AS_SECRET).trim()).digest();
  return crypto.timingSafeEqual(a, b);
}

export function viewAsCookie(email, now = Date.now()) {
  const x = now + VIEW_AS_MS;
  const value = encodeURIComponent(sealed({ e: email, x, v: true, a: 1 }));
  return `${COOKIE_NAME}=${value}; Path=/api; Max-Age=${Math.floor(VIEW_AS_MS / 1000)}; HttpOnly; Secure; SameSite=Lax`;
}

export function clearCookie() {
  return `${COOKIE_NAME}=; Path=/api; Max-Age=0; HttpOnly; Secure; SameSite=Lax`;
}

/* ---- HubSpot ---- */

export async function hs(token, method, path, body) {
  const response = await globalThis.fetch(`${HS_BASE}${path}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, Accept: 'application/json', ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(HS_TIMEOUT_MS),
  });
  let data = null;
  try { const t = await response.text(); data = t ? JSON.parse(t) : null; } catch { data = null; }
  if (!response.ok) {
    const err = new Error(`HubSpot ${method} ${path.split('?')[0]} failed`);
    err.upstreamStatus = response.status;
    err.category = data && typeof data.category === 'string' ? data.category : null;
    throw err;
  }
  return data;
}

export async function findContactByEmail(token, email, properties) {
  const data = await hs(token, 'POST', '/crm/v3/objects/contacts/search', {
    filterGroups: [{ filters: [{ propertyName: 'email', operator: 'EQ', value: email }] }],
    properties,
    limit: 1,
  });
  return data && Array.isArray(data.results) && data.results[0] ? data.results[0] : null;
}

export async function getContact(token, id, properties) {
  return hs(token, 'GET', `/crm/v3/objects/contacts/${encodeURIComponent(id)}?properties=${properties.map(encodeURIComponent).join(',')}`);
}

// Contacts this rep referred (referring_partner_email = rep email).
export async function referredContacts(token, repEmail) {
  const data = await hs(token, 'POST', '/crm/v3/objects/contacts/search', {
    filterGroups: [{ filters: [{ propertyName: 'referring_partner_email', operator: 'EQ', value: repEmail }] }],
    properties: CLIENT_PROPS,
    sorts: [{ propertyName: 'createdate', direction: 'DESCENDING' }],
    limit: MAX_OPPORTUNITIES,
  });
  const results = data && Array.isArray(data.results) ? data.results : [];
  // The search is case-insensitive; keep exact (lower-cased) matches only.
  return results.filter((c) => String((c.properties || {}).referring_partner_email || '').trim().toLowerCase() === repEmail);
}

export async function countReferred(token, repEmail) {
  return (await referredContacts(token, repEmail)).length;
}

function chunk(list, size) {
  const out = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

// { contactId: [meeting] } with start, end, outcome, title.
export async function meetingsFor(token, contactIds) {
  const byContact = {};
  contactIds.forEach((id) => { byContact[String(id)] = []; });
  if (!contactIds.length) return byContact;
  const links = {};
  const meetingIds = new Set();
  for (const ids of chunk(contactIds.map(String), 100)) {
    const data = await hs(token, 'POST', '/crm/v4/associations/contacts/meetings/batch/read', { inputs: ids.map((id) => ({ id })) });
    for (const r of (data && data.results) || []) {
      const from = String(r.from && r.from.id);
      links[from] = (r.to || []).map((t) => String(t.toObjectId));
      links[from].forEach((m) => meetingIds.add(m));
    }
  }
  const meetings = {};
  for (const ids of chunk([...meetingIds], 100)) {
    const data = await hs(token, 'POST', '/crm/v3/objects/meetings/batch/read', {
      properties: ['hs_meeting_start_time', 'hs_meeting_end_time', 'hs_meeting_outcome', 'hs_meeting_title'],
      inputs: ids.map((id) => ({ id })),
    });
    for (const m of (data && data.results) || []) {
      const p = m.properties || {};
      meetings[String(m.id)] = {
        id: String(m.id),
        start: Date.parse(p.hs_meeting_start_time) || null,
        end: Date.parse(p.hs_meeting_end_time) || null,
        outcome: String(p.hs_meeting_outcome || '').trim().toUpperCase().replace(/[\s-]+/g, '_'),
        title: typeof p.hs_meeting_title === 'string' ? p.hs_meeting_title : '',
      };
    }
  }
  for (const [cid, mids] of Object.entries(links)) {
    byContact[cid] = mids.map((m) => meetings[m]).filter((m) => m && m.start);
  }
  return byContact;
}

const NOT_COUNTED = new Set(['CANCELED', 'CANCELLED', 'NO_SHOW', 'NOSHOW']);

// Pure: status and chip details from a client's meetings.
export function opportunityStatus(meetings, now = Date.now()) {
  const counted = (meetings || []).filter((m) => m && m.start && !NOT_COUNTED.has(m.outcome)).sort((a, b) => a.start - b.start);
  const held = counted.filter((m) => m.start <= now);
  const ahead = counted.filter((m) => m.start > now);
  const status = held.length ? 'active' : ahead.length ? 'first_upcoming' : 'none';
  return {
    status,
    meetingsHeld: held.length,
    lastMeeting: held.length ? held[held.length - 1].start : null,
    nextMeeting: ahead.length ? ahead[0].start : null,
  };
}

function ebitdaLabel(p) {
  const exact = Number(p.exact_annual_ebitda);
  if (Number.isFinite(exact) && exact > 0) {
    const m = Math.round(exact / 1e5) / 10;
    return `$${String(m).replace(/\.0$/, '')}M EBITDA`;
  }
  return p.what_is_your_approximate_annual_ebitda_profit ? `${p.what_is_your_approximate_annual_ebitda_profit} EBITDA` : '';
}

// The rep's opportunities, shaped for the page. Status 'none' is left out.
export async function listOpportunities(token, repEmail, now = Date.now()) {
  const contacts = await referredContacts(token, repEmail);
  const meetings = await meetingsFor(token, contacts.map((c) => c.id));
  const out = [];
  for (const c of contacts) {
    const p = c.properties || {};
    const s = opportunityStatus(meetings[String(c.id)], now);
    if (s.status === 'none') continue;
    const first = String(p.firstname || '').trim();
    const last = String(p.lastname || '').trim();
    out.push({
      id: String(c.id),
      firstName: first,
      name: `${first} ${last}`.trim() || String(p.email || ''),
      email: String(p.email || ''),
      company: String(p.company || '').trim(),
      ebitda: ebitdaLabel(p),
      ...s,
    });
  }
  // Booked follow-ups first by most recent activity; greyed ones last.
  out.sort((a, b) => (a.status === b.status ? (b.lastMeeting || 0) - (a.lastMeeting || 0) : a.status === 'active' ? -1 : 1));
  return out;
}

// One of the rep's own opportunities, with the details booking needs.
// -> { contact, status } or null when the contact is not this rep's.
export async function ownOpportunity(token, repEmail, contactId, now = Date.now()) {
  if (!/^\d{1,20}$/.test(String(contactId || ''))) return null;
  let contact;
  try {
    contact = await getContact(token, contactId, CLIENT_PROPS);
  } catch (err) {
    if (err.upstreamStatus === 404) return null;
    throw err;
  }
  const p = (contact && contact.properties) || {};
  if (String(p.referring_partner_email || '').trim().toLowerCase() !== repEmail) return null;
  const meetings = await meetingsFor(token, [String(contact.id)]);
  return { contact, ...opportunityStatus(meetings[String(contact.id)], now) };
}

export function repView(contact) {
  const p = (contact && contact.properties) || {};
  return {
    firstName: String(p.firstname || '').trim(),
    lastName: String(p.lastname || '').trim(),
    email: String(p.email || '').trim().toLowerCase(),
    cell: String(p.mobilephone || p.phone || '').trim(),
  };
}

// A rep HubSpot already knows in full: flagged ibo_partner_rep, with a first
// and last name and a cell (added on the dashboard's Partners page, or signed
// in before). They sign in with a code, like a rep with clients, rather than
// typing their details again (Adam Gelsomino, 8 Dec 2026); and nobody can
// overwrite those details through 'register' without the code.
export function isKnownRep(contact) {
  const p = (contact && contact.properties) || {};
  if (String(p[REP_PROPERTY] || '').trim().toLowerCase() !== 'true') return false;
  const rep = repView(contact);
  return Boolean(rep.firstName && rep.lastName && rep.cell);
}

// Create or update the rep's contact. Name and cell are written only where
// the contact has none yet, unless the contact is already a rep (a stranger
// typing someone's email must not rename an existing prospect). Retries
// without REP_PROPERTY if HubSpot does not know it yet (and reports that).
export async function upsertRep(token, rep) {
  const existing = await findContactByEmail(token, rep.email, REP_PROPS);
  const ep = (existing && existing.properties) || {};
  const isRep = String(ep[REP_PROPERTY]) === 'true';
  const props = { [REP_PROPERTY]: 'true' };
  const put = (key, value) => { if (value && (isRep || !existing || !String(ep[key] || '').trim())) props[key] = value; };
  put('firstname', rep.firstName);
  put('lastname', rep.lastName);
  put('mobilephone', rep.cell);
  let missingProperty = false;
  async function write(p) {
    if (existing) return hs(token, 'PATCH', `/crm/v3/objects/contacts/${existing.id}`, { properties: p });
    return hs(token, 'POST', '/crm/v3/objects/contacts', { properties: { email: rep.email, ...p } });
  }
  let saved;
  try {
    saved = await write(props);
  } catch (err) {
    if (err.upstreamStatus !== 400) throw err;
    missingProperty = true;
    const { [REP_PROPERTY]: _, ...rest } = props;
    saved = await write(rest);
  }
  return { id: String((saved && saved.id) || (existing && existing.id)), created: !existing, missingProperty };
}

// After a first-meeting booking: make sure the client carries the rep in
// referring_partner* (normally written by the "IBO Partner Referral Form (via
// API)" a moment earlier). The form submission can be dropped or held by
// HubSpot; without these properties the client would never show among the
// rep's opportunities. Only fills properties that are empty, so a value the
// form (or a person) wrote is never overwritten.
// -> 'filled' | 'already' | 'no_contact'
export async function ensureReferral(token, { contactId, clientEmail, rep, exactEbitda }) {
  let contact = null;
  if (contactId && /^\d{1,20}$/.test(String(contactId))) {
    try { contact = await getContact(token, contactId, CLIENT_PROPS); } catch (err) { if (err.upstreamStatus !== 404) throw err; }
  }
  if (!contact) contact = await findContactByEmail(token, clientEmail, CLIENT_PROPS);
  if (!contact) return 'no_contact';
  const p = contact.properties || {};
  const props = {};
  const fill = (key, value) => { if (value && !String(p[key] || '').trim()) props[key] = String(value); };
  fill('referring_partner_email', rep.email);
  fill('referring_partner', `${rep.firstName || ''} ${rep.lastName || ''}`.trim());
  fill('referring_partner_cell', rep.cell);
  fill('exact_annual_ebitda', exactEbitda);
  if (!Object.keys(props).length) return 'already';
  await hs(token, 'PATCH', `/crm/v3/objects/contacts/${encodeURIComponent(contact.id)}`, { properties: props });
  return 'filled';
}

// Link a meeting to another contact (a rep-booked follow-up without the
// client on it still belongs on the client's timeline).
export async function associateMeeting(token, meetingId, contactId) {
  return hs(token, 'PUT', `/crm/v4/objects/meetings/${encodeURIComponent(meetingId)}/associations/default/contacts/${encodeURIComponent(contactId)}`);
}

// The meeting just booked for this booker at this start, found through the
// booker's associations (HubSpot logs it a moment after the booking call).
export async function findBookedMeeting(token, bookerEmail, start, tries = 3, waitMs = 1500) {
  for (let i = 0; i < tries; i++) {
    if (i) await new Promise((r) => setTimeout(r, waitMs));
    const booker = await findContactByEmail(token, bookerEmail, ['email']);
    if (booker) {
      const byContact = await meetingsFor(token, [String(booker.id)]);
      const hit = (byContact[String(booker.id)] || []).find((m) => m.start === start);
      if (hit) return hit.id;
    }
  }
  return null;
}

/* ---- sign-in email ---- */

export async function sendCodeEmail(to, code) {
  const key = process.env.RESEND_API_KEY;
  if (!key) {
    const err = new Error('RESEND_API_KEY is not set');
    err.notConfigured = true;
    throw err;
  }
  const from = process.env.PARTNER_CODE_FROM || 'IBO Advisors <partners@iboadvisors.com>';
  const text = `Your IBO Advisors sign-in code is ${code}.\n\nEnter it on the scheduling page to see your clients and book a call with Michael Chasen. It expires in 10 minutes.\n\nIf you didn't ask for this code, you can ignore this email.`;
  const html = `<p>Your IBO Advisors sign-in code is</p><p style="font-size:28px;font-weight:700;letter-spacing:6px;margin:16px 0">${code}</p>` +
    '<p>Enter it on the scheduling page to see your clients and book a call with Michael Chasen. It expires in 10 minutes.</p>' +
    '<p style="color:#6b7280">If you didn’t ask for this code, you can ignore this email.</p>';
  const response = await globalThis.fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from, to: [to], subject: `${code} is your IBO Advisors sign-in code`, text, html }),
    signal: AbortSignal.timeout(HS_TIMEOUT_MS),
  });
  if (!response.ok) {
    const err = new Error('Resend rejected the email');
    err.upstreamStatus = response.status;
    throw err;
  }
}
