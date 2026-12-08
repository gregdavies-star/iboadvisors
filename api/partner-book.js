/* ==========================================================================
   IBO Advisors - POST /api/partner-book

   Books a 30-minute call on Michael Chasen's calendar from /partnerschedule.
   The rep must be signed in (ibo_ps cookie from /api/partner-session); who
   the rep is comes from that cookie, never from the body.

     POST /api/partner-book   Content-Type: application/json

     First meeting (a new opportunity, Michael's "IBO Discussion" link):
       { kind: 'first', startTime, timezone,
         client: { firstName, lastName, email, phone? },
         ebitdaBand, ebitdaExact?, industry?, guests?: [{ name?, email }] }
       The client books (the HubSpot contact the meeting is logged against);
       the rep and any extra guests are invited as guests. After booking,
       referring_partner* (and exact_annual_ebitda) are written to the
       client's contact where still empty, in case HubSpot dropped the
       referral form submission (ensureReferral in ./_partner.js).

     Follow-up (second or later meeting, LINKS.partnerFollowup, whose meeting
     name is "Follow-up re: Independent Buyout (IBO) Meeting"):
       { kind: 'followup', startTime, timezone, opportunityId,
         includeClient, includeRep, guests?: [{ name?, email }] }
       opportunityId is the client's HubSpot contact id. It must be one of the
       rep's own opportunities (referring_partner_email = the rep) with a held
       first meeting. The client's name, email and EBITDA band are read from
       HubSpot, not taken from the body. At least one of client and rep must
       be on the call. The client books when included; otherwise the rep
       books, and the meeting is then also associated with the client's
       contact so it shows on the client's timeline.

     guests: up to MAX_GUESTS extra attendees, invited only. HubSpot may make
     contacts of them; nothing here does, and nothing creates deals.

       -> 200 { ok: true, kind, start, end, meetingTitle,
                attendees: [{ role: 'host'|'client'|'rep'|'guest', name, email }],
                hubspot: { organizer, contact, guestEmails, start, end } }
       -> 4xx/5xx { ok: false, error, message, status? }

   Errors (error code -> HTTP status):
     invalid_request 400, unauthorized 401 (no session), forbidden_origin 403,
     not_found 404 (not this rep's opportunity), existing_opportunity 409 (a
     first meeting for a client who already has one), not_eligible 409 (a
     follow-up before the first meeting is held), slot_unavailable 409,
     unsupported_media_type 415, not_configured 503, rate_limited 503,
     upstream_timeout 504 (the booking MAY have gone through), upstream_error
     502.

   Safety: slugs and duration fixed server-side (./_scheduler.js); the start
   must be one of the open :00/:30 slots HubSpot reports right now; same-
   origin JSON only; logs carry status codes only.

   Environment: IBO_HUBSPOT_SERVICE_KEY (HubSpot service key),
   PARTNER_SESSION_SECRET (session cookie), IBO_PARTNER_FOLLOWUP_SLUG
   (optional, the follow-up page's slug).
   ========================================================================== */

import {
  findSlot, isValidTimeZone, hubspotSubset, fetchLinkDetails, LINK_BANDS, CONFLICT_RE, LINKS, DURATION_MS, SCHEDULER_BASE,
  send, clean, cleanEmail, cleanPhone, header, sameOrigin, readBody,
} from './_scheduler.js';
import {
  isConfigured, readSession, findContactByEmail, meetingsFor, opportunityStatus, ownOpportunity, repView,
  findBookedMeeting, associateMeeting, ensureReferral, CLIENT_PROPS, REP_PROPS,
} from './_partner.js';
import { sendAlert } from './_alert.js';

const MAX_LEAD_MS = 90 * 24 * 3600 * 1000; // ~90 days ahead
const BOOK_TIMEOUT_MS = 20000;
export const MAX_GUESTS = 8;
export const FIRST_TITLE = 'Independent Buyout Discussion (IBO) with Michael Chasen';
export const FOLLOWUP_TITLE = 'Follow-up re: Independent Buyout (IBO) Meeting';
const HOST = { role: 'host', name: 'Michael Chasen', email: 'michael@iboadvisors.com' };
const EBITDA_PROPERTY = 'what_is_your_approximate_annual_ebitda_profit';

// The options on the first-meeting link's (optional) industry question.
export const INDUSTRIES = [
  'Construction', 'Manufacturing', 'Healthcare', 'Recruiting', 'Technology / Software',
  'Consulting / Professional Services', 'Financial Services', 'Education', 'Real Estate', 'Other',
];
export const EBITDA_BANDS = LINK_BANDS;
export { hubspotSubset };

function fail(res, status, error, message, upstreamStatus) {
  const body = { ok: false, error, message };
  if (upstreamStatus) body.status = upstreamStatus;
  return send(res, status, body);
}

function present(v) {
  return v !== undefined && v !== null && v !== '';
}

// A link band for a client: from the exact EBITDA when known, else the
// stored band when it is one of the link's options.
export function linkBandFor(props) {
  const exact = Number(props && props.exact_annual_ebitda);
  if (Number.isFinite(exact) && exact > 0) {
    const m = exact / 1e6;
    return m < 3 ? '$0 - $3M' : m < 5 ? '$3M - $5M' : m < 10 ? '$5M - $10M' : m < 20 ? '$10M - $20M' : '$20M+';
  }
  const stored = props && props[EBITDA_PROPERTY];
  return LINK_BANDS.includes(stored) ? stored : '';
}

function cleanGuests(list, errors) {
  if (list === undefined || list === null) return [];
  if (!Array.isArray(list)) { errors.push('guests must be an array'); return []; }
  if (list.length > MAX_GUESTS) { errors.push(`at most ${MAX_GUESTS} guests`); return []; }
  const out = [];
  list.forEach((g, i) => {
    const email = cleanEmail(g && g.email);
    const name = clean(g && g.name, 200);
    if (!email) errors.push(`guests[${i}].email must be a valid email`);
    else if (name === null) errors.push(`guests[${i}].name is too long`);
    else if (!out.some((o) => o.email === email)) out.push({ role: 'guest', name: name || '', email });
  });
  return out;
}

export function validate(body, now = Date.now()) {
  const errors = [];
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { errors: ['body must be a JSON object'] };
  const kind = body.kind === undefined ? 'first' : body.kind;
  if (kind !== 'first' && kind !== 'followup') errors.push('kind must be first or followup');

  const startTime = body.startTime;
  if (!Number.isSafeInteger(startTime)) errors.push('startTime must be an integer (epoch ms)');
  else if (startTime <= now) errors.push('startTime must be in the future');
  else if (startTime > now + MAX_LEAD_MS) errors.push('startTime must be within 90 days');

  const timezone = typeof body.timezone === 'string' ? body.timezone : '';
  if (!isValidTimeZone(timezone)) errors.push('timezone must be an IANA time zone');
  const guests = cleanGuests(body.guests, errors);

  if (kind === 'followup') {
    const opportunityId = String(body.opportunityId || '');
    if (!/^\d{1,20}$/.test(opportunityId)) errors.push('opportunityId must be a HubSpot contact id');
    const includeClient = body.includeClient !== false;
    const includeRep = body.includeRep !== false;
    if (!includeClient && !includeRep) errors.push('include the client, yourself, or both');
    if (errors.length) return { errors };
    return { errors: [], value: { kind, startTime, timezone, guests, opportunityId, includeClient, includeRep } };
  }

  const client = body.client && typeof body.client === 'object' ? body.client : {};
  const firstName = clean(client.firstName, 100);
  const lastName = clean(client.lastName, 100);
  if (!firstName) errors.push('client.firstName is required (max 100 chars)');
  if (!lastName) errors.push('client.lastName is required (max 100 chars)');
  const clientEmail = cleanEmail(client.email);
  if (!clientEmail) errors.push('client.email must be a valid email');
  let clientPhone = '';
  if (present(client.phone)) {
    clientPhone = cleanPhone(client.phone);
    if (!clientPhone) errors.push('client.phone must be a phone number with 10-15 digits, or empty');
  }
  const industry = present(body.industry) ? body.industry : '';
  if (industry && !INDUSTRIES.includes(industry)) errors.push('industry must be one of the scheduling page options, or empty');
  if (!EBITDA_BANDS.includes(body.ebitdaBand)) errors.push('ebitdaBand must be one of the scheduling page options');
  let ebitdaExact = null;
  if (present(body.ebitdaExact)) {
    ebitdaExact = Number(body.ebitdaExact);
    if (!Number.isSafeInteger(ebitdaExact) || ebitdaExact <= 0) errors.push('ebitdaExact must be a whole number of dollars, or empty');
  }
  if (errors.length) return { errors };
  return {
    errors: [],
    value: {
      kind, startTime, timezone, guests, industry, ebitdaBand: body.ebitdaBand, ebitdaExact,
      client: { firstName, lastName, email: clientEmail, phone: clientPhone },
    },
  };
}

// Booking questions the follow-up page asks, answered from what we know.
// Unknown or missing questions are simply not sent.
function followupFields(questions, client, isClientBooker) {
  const out = [];
  const names = new Set((questions || []).map((q) => q.name));
  const band = linkBandFor(client.properties);
  if (names.has(EBITDA_PROPERTY) && band) out.push({ name: EBITDA_PROPERTY, value: band });
  const phone = cleanPhone(client.properties.mobilephone || client.properties.phone || '');
  if (isClientBooker && names.has('mobilephone') && phone) out.push({ name: 'mobilephone', value: phone });
  return out;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return fail(res, 405, 'method_not_allowed', 'Use POST.');
  }
  if (!sameOrigin(req)) return fail(res, 403, 'forbidden_origin', 'Cross-origin requests are not accepted.');
  if (!/^application\/json\b/i.test(header(req, 'content-type'))) {
    return fail(res, 415, 'unsupported_media_type', 'Send the body as application/json.');
  }

  let body;
  try {
    body = await readBody(req);
  } catch (err) {
    return fail(res, 400, 'invalid_request', err instanceof RangeError ? 'Body too large.' : 'Body must be valid JSON.');
  }

  const now = Date.now();
  const { errors, value } = validate(body, now);
  if (errors.length) return send(res, 400, { ok: false, error: 'invalid_request', message: 'Invalid booking request.', details: errors });

  const token = process.env.IBO_HUBSPOT_SERVICE_KEY;
  if (!token || !isConfigured()) {
    console.error('[partner-book] IBO_HUBSPOT_SERVICE_KEY or PARTNER_SESSION_SECRET is not set');
    return fail(res, 503, 'not_configured', 'The scheduler is not configured on this deployment.');
  }
  const session = readSession(req, now);
  if (!session) return fail(res, 401, 'unauthorized', 'Your session has ended. Enter your email again.');
  if (session.viewAs) return fail(res, 403, 'view_only', 'Viewing as this rep is view only; nothing is booked.');
  const repEmail = session.email;

  // ---- who is on the call ----
  let rep;
  try {
    const repContact = await findContactByEmail(token, repEmail, REP_PROPS);
    rep = repContact ? repView(repContact) : { firstName: '', lastName: '', email: repEmail, cell: '' };
    rep.email = repEmail;
  } catch (err) {
    console.warn('[partner-book] rep lookup failed', { status: err && err.upstreamStatus });
    return fail(res, 502, 'upstream_error', 'Could not reach HubSpot.', err && err.upstreamStatus);
  }
  const repName = `${rep.firstName} ${rep.lastName}`.trim();

  let slug;
  let booker;
  let clientPerson = null;
  let clientContactId = null;
  let formFields;
  let meetingTitle;
  let invited;

  if (value.kind === 'first') {
    if (value.client.email === repEmail) return fail(res, 400, 'invalid_request', 'Use your client’s own email, not yours.');
    // A client who already has a held or upcoming meeting is not a first meeting.
    try {
      const existing = await findContactByEmail(token, value.client.email, CLIENT_PROPS);
      if (existing) {
        const s = opportunityStatus((await meetingsFor(token, [String(existing.id)]))[String(existing.id)], now);
        if (s.status !== 'none') return fail(res, 409, 'existing_opportunity', 'This client already has a meeting with Michael.');
      }
    } catch (err) {
      console.warn('[partner-book] existing-client check failed; booking anyway', { status: err && err.upstreamStatus });
    }
    slug = LINKS.partner.slug;
    meetingTitle = FIRST_TITLE;
    clientPerson = { role: 'client', name: `${value.client.firstName} ${value.client.lastName}`, email: value.client.email };
    booker = { email: value.client.email, firstName: value.client.firstName, lastName: value.client.lastName };
    invited = [{ role: 'rep', name: repName, email: repEmail }, ...value.guests];
    formFields = [
      ...(value.client.phone ? [{ name: 'mobilephone', value: value.client.phone }] : []),
      ...(value.industry ? [{ name: 'what_is_your_companys_industry', value: value.industry }] : []),
      { name: EBITDA_PROPERTY, value: value.ebitdaBand },
    ];
  } else {
    let opp;
    try {
      opp = await ownOpportunity(token, repEmail, value.opportunityId, now);
    } catch (err) {
      console.warn('[partner-book] opportunity lookup failed', { status: err && err.upstreamStatus });
      return fail(res, 502, 'upstream_error', 'Could not reach HubSpot.', err && err.upstreamStatus);
    }
    if (!opp) return fail(res, 404, 'not_found', 'That client isn’t one of yours.');
    if (opp.status !== 'active') return fail(res, 409, 'not_eligible', 'Follow-ups open once the first meeting has taken place.');
    const p = opp.contact.properties || {};
    const clientEmail = cleanEmail(p.email);
    if (value.includeClient && !clientEmail) return fail(res, 409, 'not_eligible', 'This client has no email address on file. Email Michael to set up the call.');
    clientContactId = String(opp.contact.id);
    const clientName = `${String(p.firstname || '').trim()} ${String(p.lastname || '').trim()}`.trim();
    slug = LINKS.partnerFollowup.slug;
    meetingTitle = FOLLOWUP_TITLE;
    if (value.includeClient) {
      clientPerson = { role: 'client', name: clientName, email: clientEmail };
      booker = { email: clientEmail, firstName: String(p.firstname || '').trim() || 'Client', lastName: String(p.lastname || '').trim() || '-' };
      invited = [...(value.includeRep ? [{ role: 'rep', name: repName, email: repEmail }] : []), ...value.guests];
    } else {
      booker = { email: repEmail, firstName: rep.firstName || 'Partner', lastName: rep.lastName || '-' };
      invited = [...value.guests];
    }
    let questions = [];
    try {
      questions = (await fetchLinkDetails(token, slug, value.timezone)).questions;
    } catch (err) {
      console.warn('[partner-book] follow-up link details failed', { status: err && err.upstreamStatus });
      if (err && err.upstreamStatus === 404) {
        sendAlert({ title: 'Partner follow-up scheduling page not found', fields: { slug, fix: 'Create the follow-up page in HubSpot or set IBO_PARTNER_FOLLOWUP_SLUG.' } }).catch(() => {});
        return fail(res, 503, 'not_configured', 'Follow-up booking isn’t set up yet.');
      }
    }
    formFields = followupFields(questions, opp.contact, !!value.includeClient);
  }

  // No one twice: the booker is never also a guest.
  invited = invited.filter((g, i, all) => g.email !== booker.email && all.findIndex((o) => o.email === g.email) === i);

  // 1. The slot must be open right now.
  let slot;
  try {
    slot = await findSlot(token, value.timezone, value.startTime, now, { slug, halfHourOnly: true });
  } catch (err) {
    const timedOut = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
    console.warn('[partner-book] availability check failed', { status: err && err.upstreamStatus ? err.upstreamStatus : null, timedOut });
    return fail(res, timedOut ? 504 : 502, timedOut ? 'upstream_timeout' : 'upstream_error',
      'Could not check availability with HubSpot.', err && err.upstreamStatus);
  }
  if (!slot) {
    console.info('[partner-book] requested time is not an open slot');
    return fail(res, 409, 'slot_unavailable', 'That time is no longer available.');
  }

  // 2. Book it.
  const payload = {
    slug,
    duration: DURATION_MS,
    startTime: value.startTime,
    email: booker.email,
    firstName: booker.firstName,
    lastName: booker.lastName,
    guestEmails: invited.map((g) => g.email),
    timezone: value.timezone,
    locale: 'en-us',
    formFields,
  };

  let response;
  try {
    response = await globalThis.fetch(`${SCHEDULER_BASE}?timezone=${encodeURIComponent(value.timezone)}`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(BOOK_TIMEOUT_MS),
    });
  } catch (err) {
    const timedOut = err && (err.name === 'TimeoutError' || err.name === 'AbortError');
    console.warn('[partner-book] book request failed', { timedOut });
    if (timedOut) return fail(res, 504, 'upstream_timeout', 'HubSpot did not confirm in time. The meeting may still have been booked.');
    return fail(res, 502, 'upstream_error', 'Could not reach HubSpot.');
  }

  let text = '';
  try { text = await response.text(); } catch { text = ''; }
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }

  if (!response.ok) {
    const status = response.status;
    const category = data && typeof data.category === 'string' ? data.category : null;
    const message = data && typeof data.message === 'string' ? data.message : '';
    console.warn('[partner-book] HubSpot rejected the booking', { status, category, kind: value.kind });
    if (status === 409 || (status === 400 && (CONFLICT_RE.test(message) || category === 'CONFLICT'))) {
      return fail(res, 409, 'slot_unavailable', 'That time is no longer available.', status);
    }
    if (status === 400) return fail(res, 400, 'invalid_request', 'HubSpot rejected the booking details.', status);
    if (status === 429) return fail(res, 503, 'rate_limited', 'HubSpot is busy. Try again in a minute.', status);
    return fail(res, 502, 'upstream_error', 'HubSpot could not book the meeting.', status);
  }

  const hubspot = hubspotSubset(data);
  const start = hubspot.start ?? slot.start;
  const end = hubspot.end && hubspot.end > start ? hubspot.end : start + DURATION_MS;

  // 3. First meeting: the client must carry the rep (see ensureReferral).
  if (value.kind === 'first') {
    try {
      const result = await ensureReferral(token, {
        contactId: hubspot.contact && hubspot.contact.contactId,
        clientEmail: value.client.email,
        rep: { ...rep, email: repEmail },
        exactEbitda: value.ebitdaExact,
      });
      if (result !== 'already') console.info('[partner-book] referral properties', { result });
    } catch (err) {
      console.warn('[partner-book] could not write the referral properties', { status: err && err.upstreamStatus });
      sendAlert({ title: 'Partner referral not recorded on the client', fields: { start: new Date(start).toISOString(), fix: 'Set Referring Partner Email on the client contact in HubSpot.' } }).catch(() => {});
    }
  }

  // 4. Rep-booked follow-up: put the meeting on the client's record too.
  if (value.kind === 'followup' && !value.includeClient && clientContactId) {
    try {
      const meetingId = await findBookedMeeting(token, repEmail, start);
      if (meetingId) await associateMeeting(token, meetingId, clientContactId);
      else throw new Error('meeting not found');
    } catch (err) {
      console.warn('[partner-book] could not associate the follow-up with the client', { status: err && err.upstreamStatus });
      sendAlert({ title: 'Partner follow-up not linked to the client record', fields: { clientContactId, start: new Date(start).toISOString(), fix: 'Associate the meeting with the client contact in HubSpot.' } }).catch(() => {});
    }
  }

  const attendees = [HOST];
  if (clientPerson) attendees.push(clientPerson);
  if (booker.email === repEmail || invited.some((g) => g.email === repEmail)) attendees.push({ role: 'rep', name: repName, email: repEmail });
  invited.filter((g) => g.role === 'guest').forEach((g) => attendees.push(g));

  console.info('[partner-book] booked', { status: response.status, kind: value.kind, guests: invited.length });
  return send(res, 200, { ok: true, kind: value.kind, start, end, meetingTitle, attendees, hubspot });
}
