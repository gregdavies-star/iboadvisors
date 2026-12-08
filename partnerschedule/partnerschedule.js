/* ==========================================================================
   IBO Advisors - /partnerschedule (referral partner reps book with Michael)

   Michael emails this link to buy-side and sell-side firms. Their reps use it
   for a first meeting with a new client and, once that has happened, for
   follow-ups. Every line of copy talks to the rep. States:

     email    The rep's work email -> POST /api/partner-session {start}.
              'new' (never referred anyone): the rep's details, no code.
              'code_sent' (has clients): the 6-digit code step, because the
              next screen shows their clients. A live session skips both.
     code     The code -> {verify}; a 30-day cookie on this device.
     rep      First visit only: first and last name, cell (required) ->
              {register}, which creates the rep's HubSpot contact.
     form     "Who is the meeting for?" Left: a new client's form (name,
              email, optional cell, revenue, EBITDA) for a first meeting.
              Right: the rep's own clients as chips (follow-ups). A client
              whose first meeting is still ahead is a greyed chip. At
              <=860px the two are tabs at the top, so neither choice sits
              below the fold. On Next the client is checked
              ({check_client}: not someone else's, not already booked), then
              goes to HubSpot through the Forms API ("IBO Partner Referral
              Form (via API)", window.iboTracking.submitForm) with the rep on
              it as Referring Partner *. A failed submission keeps the rep on
              the form with an error: the lead is never dropped silently.
     pick     Our own picker over /api/partner-availability (kind=first: the
              "IBO Discussion" link; kind=followup: the follow-up page titled
              "Follow-up re: Independent Buyout (IBO) Meeting"). Under it,
              "Who's on the call": the client and the rep (tick boxes on a
              follow-up, at least one), plus extra attendees (invited only).
              Confirm -> POST /api/partner-book.
     confirmed  Modelled on /book: date block, every attendee, Michael's
              portrait, the steps (booked, accept the invitation, an optional
              note to Michael). Saved in sessionStorage so a reload shows it.

   Standing rules (CLAUDE.md): Michael is Managing Partner, never Founder;
   the call is 30 minutes; the confirmation never asks where the call will be
   taken or for a rescheduling commitment, and the optional note goes to
   Michael and the CRM, never to the client.

   EBITDA control: a text input with a listbox of $3M, $4M ... $50M and
   "Over $50M", parsed by parseMoney() and snapped to the nearest $1M.
   Under $3M blocks Next. See the "Money" section below.

   No Google Ads conversions here; GA4 events only (partner_*), each with src.
   ========================================================================== */
(function () {
  'use strict';

  // "IBO Partner Referral Form (via API)" in HubSpot (portal 245308986).
  // If this is ever emptied the page still shows the form but will not
  // submit it: the partner is told the form is not live yet and to email
  // Michael (fails closed, like the message form in /modal.js).
  var HUBSPOT_FORM_GUID = '03c60df3-5ed8-4984-91bd-e4a4cf9dffba';
  var HUBSPOT_PORTAL_ID = '245308986';
  // "Pre-call note" form (fields email, pre_call_note, pre_call_note_host); a
  // workflow forwards each note to the host. Empty hides the note step.
  var PRECALL_NOTE_FORM_GUID = 'a86c0176-58e8-437b-9474-f38bddd0a0a0';

  // Michael only: this page books his personal "IBO Discussion" link, so
  // there is no round robin and no HOSTS table. Title per standing rule 1.
  var HOST = {
    name: 'Michael Chasen',
    first: 'Michael',
    title: 'Managing Partner',
    email: 'michael@iboadvisors.com'
  };
  // The calendar invitation's title, as it appears in the inbox (verified on
  // the first test booking, 3 Nov 2026: hs_meeting_title on the record). The
  // follow-up page's meeting name is set on that scheduling page; the server
  // returns the title it booked under, these are the fallbacks.
  var MEETING_TITLE = 'Independent Buyout Discussion (IBO) with Michael Chasen';
  var FOLLOWUP_TITLE = 'Follow-up re: Independent Buyout (IBO) Meeting';
  var MAX_GUESTS = 8;
  var MINUTES = 30;

  var AVAILABILITY_URL = '/api/partner-availability';
  var BOOK_URL = '/api/partner-book';
  var SESSION_URL = '/api/partner-session';
  // v2: { v: 2, ... }. Older shapes (before the rep sign-in) are discarded.
  var BOOKING_KEY = 'ibo_partner_booking';
  var PICK_KEY = 'ibo_partner_pick';
  var STORE_VERSION = 2;
  var MAX_MONTH_OFFSET = 6;
  var EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  var BELOW_MIN_MESSAGE = 'The Independent Buyout works from about $3M in annual EBITDA. Enter $3M or more.';

  // US / Canada / Europe, plus the browser's own zone if it is not here.
  var TIME_ZONES = [
    ['America/New_York', 'Eastern Time (New York)'],
    ['America/Chicago', 'Central Time (Chicago)'],
    ['America/Denver', 'Mountain Time (Denver)'],
    ['America/Phoenix', 'Arizona (Phoenix)'],
    ['America/Los_Angeles', 'Pacific Time (Los Angeles)'],
    ['America/Anchorage', 'Alaska (Anchorage)'],
    ['Pacific/Honolulu', 'Hawaii (Honolulu)'],
    ['America/Halifax', 'Atlantic Time (Halifax)'],
    ['America/St_Johns', 'Newfoundland (St. John\u2019s)'],
    ['America/Toronto', 'Eastern Time (Toronto)'],
    ['America/Winnipeg', 'Central Time (Winnipeg)'],
    ['America/Edmonton', 'Mountain Time (Edmonton)'],
    ['America/Vancouver', 'Pacific Time (Vancouver)'],
    ['Europe/London', 'United Kingdom (London)'],
    ['Europe/Dublin', 'Ireland (Dublin)'],
    ['Europe/Lisbon', 'Portugal (Lisbon)'],
    ['Europe/Paris', 'Central Europe (Paris)'],
    ['Europe/Berlin', 'Central Europe (Berlin)'],
    ['Europe/Amsterdam', 'Central Europe (Amsterdam)'],
    ['Europe/Madrid', 'Central Europe (Madrid)'],
    ['Europe/Zurich', 'Central Europe (Zurich)'],
    ['Europe/Stockholm', 'Central Europe (Stockholm)'],
    ['Europe/Athens', 'Eastern Europe (Athens)'],
    ['Europe/Helsinki', 'Eastern Europe (Helsinki)']
  ];
  var DEFAULT_TZ = 'America/New_York';

  var tracking = window.iboTracking || null;

  function $(id) { return document.getElementById(id); }

  var STATES = {
    email: $('ps-state-email'),
    code: $('ps-state-code'),
    rep: $('ps-state-rep'),
    form: $('ps-state-form'),
    pick: $('ps-state-pick'),
    confirmed: $('ps-state-confirmed')
  };
  for (var sk in STATES) if (!STATES[sk]) return;

  /* ------------------------------------------------------------------
     Small helpers
     ------------------------------------------------------------------ */
  function track(name, params) {
    if (viewAs) return; // staff viewing as a rep: keep the funnel clean
    try {
      var p = params || {};
      p.src = SRC;
      if (tracking && typeof tracking.track === 'function') tracking.track(name, p);
      else if (typeof window.gtag === 'function') window.gtag('event', name, p);
    } catch (e) {}
  }

  function isNum(n) { return typeof n === 'number' && isFinite(n); }

  function str(value, limit) {
    return typeof value === 'string' ? value.replace(/[\x00-\x1f\x7f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, limit || 200) : '';
  }

  function setText(selector, text) {
    var nodes = document.querySelectorAll(selector);
    for (var i = 0; i < nodes.length; i++) nodes[i].textContent = text;
  }

  function storageGet(key) {
    try {
      var raw = window.sessionStorage.getItem(key);
      if (!raw) return null;
      var v = JSON.parse(raw);
      return v && typeof v === 'object' ? v : null;
    } catch (e) { return null; }
  }
  function storageSet(key, value) {
    try { window.sessionStorage.setItem(key, JSON.stringify(value)); } catch (e) {}
  }
  function storageRemove(key) {
    try { window.sessionStorage.removeItem(key); } catch (e) {}
  }

  function entrySource() {
    try {
      var src = new URLSearchParams(window.location.search).get('src');
      if (src) {
        src = String(src).replace(/[^a-z0-9_.-]/gi, '').slice(0, 40).toLowerCase();
        if (src) return src;
      }
    } catch (e) {}
    return 'partner-email';
  }
  var SRC = entrySource();

  function validTimeZone(tz) {
    if (typeof tz !== 'string' || !tz || tz.length > 64) return false;
    try { new Intl.DateTimeFormat('en-US', { timeZone: tz }); return true; } catch (e) { return false; }
  }

  function detectedTimeZone() {
    try {
      var tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (validTimeZone(tz)) return tz;
    } catch (e) {}
    return DEFAULT_TZ;
  }

  function showState(which) {
    for (var k in STATES) STATES[k].hidden = k !== which;
  }

  function versioned(v) { return v && v.v === STORE_VERSION ? v : null; }

  // JSON over fetch -> { status, ok, data } (never throws on HTTP errors).
  function api(url, method, body) {
    var init = { method: method || 'GET', headers: { Accept: 'application/json' }, credentials: 'same-origin', cache: 'no-store' };
    if (body) { init.headers['Content-Type'] = 'application/json'; init.body = JSON.stringify(body); }
    return fetch(url, init).then(function (res) {
      return res.json().catch(function () { return null; }).then(function (data) {
        return { status: res.status, ok: res.ok, data: data || {} };
      });
    });
  }

  function focusHeading(id) {
    try { window.scrollTo(0, 0); } catch (e) {}
    var h = $(id);
    if (h) { try { h.focus({ preventScroll: true }); } catch (e) { h.focus(); } }
  }

  /* ------------------------------------------------------------------
     Money. One parser for revenue and EBITDA.

     parseMoney(text) -> whole dollars, or null if it is not an amount.
       - "$", commas, spaces and "usd" are ignored; "over" / a trailing "+"
         are ignored too, so "Over $50M" and "50+" still read as amounts.
       - A suffix sets the unit: k / thousand = x1,000; m / mm / mn / mil /
         million(s) = x1,000,000; b / bn / billion(s) = x1,000,000,000.
       - A bare number under 1,000 means millions ("7", "7.4", "12.5");
         1,000 and up means dollars ("7400000", "7,400,000").
     ------------------------------------------------------------------ */
  var MONEY_RE = /^(\d+(?:\.\d*)?|\.\d+)(k|thousand|m|mm|mn|mil|mill|million|millions|b|bn|billion|billions)?$/;

  function parseMoney(text) {
    var s = String(text == null ? '' : text).toLowerCase()
      .replace(/usd|us\$/g, '').replace(/[$,\s]/g, '')
      .replace(/^over/, '').replace(/\+$/, '');
    var m = s.match(MONEY_RE);
    if (!m) return null;
    var n = parseFloat(m[1]);
    if (!isFinite(n)) return null;
    var unit = m[2] || '';
    var mult;
    if (!unit) mult = n < 1000 ? 1e6 : 1;
    else if (unit === 'k' || unit === 'thousand') mult = 1e3;
    else if (unit.charAt(0) === 'b') mult = 1e9;
    else mult = 1e6;
    var dollars = Math.round(n * mult);
    return isFinite(dollars) ? dollars : null;
  }

  function formatDollars(n) {
    try { return '$' + Math.round(n).toLocaleString('en-US'); } catch (e) { return '$' + Math.round(n); }
  }

  // 7400000 -> "$7.4M", 250000 -> "$250K", 1.2e9 -> "$1.2B"
  function formatShort(n) {
    function trim(x) { return String(Math.round(x * 10) / 10).replace(/\.0$/, ''); }
    if (n >= 1e9) return '$' + trim(n / 1e9) + 'B';
    if (n >= 1e6) return '$' + trim(n / 1e6) + 'M';
    if (n >= 1e3) return '$' + trim(n / 1e3) + 'K';
    return '$' + Math.round(n);
  }

  /* ------------------------------------------------------------------
     EBITDA options and mapping.
       options[0..47]  = $3M ... $50M  (millions 3..50)
       options[48]     = Over $50M
     Typed amount -> round to the nearest $1M:
       < 3     -> blocked (BELOW_MIN_MESSAGE)
       3 .. 50 -> that option; exact_annual_ebitda = millions x 1,000,000
       > 50    -> Over $50M;    exact_annual_ebitda = the typed rounded amount
     "Over $50M" chosen from the list (no amount typed) -> 51,000,000.
     Band for what_is_your_approximate_annual_ebitda_profit:
       3-4 "$3M - $5M", 5-9 "$5M - $10M", 10-19 "$10M - $20M", 20+ "$20M+".
     ------------------------------------------------------------------ */
  var EBITDA_MIN = 3;
  var EBITDA_MAX = 50;
  var OVER_INDEX = EBITDA_MAX - EBITDA_MIN + 1; // 48
  var OVER_DEFAULT_MILLIONS = 51;
  var EBITDA_OPTIONS = (function () {
    var list = [];
    for (var m = EBITDA_MIN; m <= EBITDA_MAX; m++) list.push({ millions: m, label: '$' + m + 'M' });
    list.push({ millions: null, label: 'Over $' + EBITDA_MAX + 'M' });
    return list;
  })();

  function ebitdaBand(millions) {
    if (millions < 5) return '$3M - $5M';
    if (millions < 10) return '$5M - $10M';
    if (millions < 20) return '$10M - $20M';
    return '$20M+';
  }

  // Text -> { status: 'empty' | 'invalid' | 'below' | 'ok', index, millions, exact, typed }
  function readEbitda(text) {
    var t = String(text || '').trim();
    if (!t) return { status: 'empty', index: -1 };
    // The list's own label for Over $50M: no amount typed.
    if (t.toLowerCase().replace(/\s+/g, '') === EBITDA_OPTIONS[OVER_INDEX].label.toLowerCase().replace(/\s+/g, '')) {
      return { status: 'ok', index: OVER_INDEX, millions: OVER_DEFAULT_MILLIONS, exact: OVER_DEFAULT_MILLIONS * 1e6, typed: null };
    }
    var dollars = parseMoney(t);
    if (dollars === null) return { status: 'invalid', index: -1 };
    var millions = Math.round(dollars / 1e6);
    if (millions < EBITDA_MIN) return { status: 'below', index: -1, typed: dollars, millions: millions };
    if (millions > EBITDA_MAX) return { status: 'ok', index: OVER_INDEX, millions: millions, exact: millions * 1e6, typed: dollars };
    return { status: 'ok', index: millions - EBITDA_MIN, millions: millions, exact: millions * 1e6, typed: dollars };
  }

  /* ------------------------------------------------------------------
     Form fields and errors
     ------------------------------------------------------------------ */
  var form = $('ps-form');
  var formError = $('ps-form-error');
  var submitBtn = $('ps-form-submit');
  var notLive = $('ps-not-live');
  var F = {
    clientName: $('ps-client-name'),
    clientEmail: $('ps-client-email'),
    clientCell: $('ps-client-cell'),
    revenue: $('ps-client-revenue'),
    ebitda: $('ps-client-ebitda')
  };
  var revenueHint = $('ps-client-revenue-hint');
  var ebitdaHint = $('ps-client-ebitda-hint');
  var REVENUE_HINT = revenueHint ? revenueHint.textContent : '';
  var EBITDA_HINT = ebitdaHint ? ebitdaHint.textContent : '';

  function fieldError(input, message) {
    var el = $(input.id + '-error');
    if (message) {
      input.setAttribute('aria-invalid', 'true');
      if (el) { el.textContent = message; el.hidden = false; }
    } else {
      input.removeAttribute('aria-invalid');
      if (el) { el.textContent = ''; el.hidden = true; }
    }
  }

  function showFormError(msg) { formError.textContent = msg; formError.hidden = false; }
  function hideFormError() { formError.textContent = ''; formError.hidden = true; }

  function validPhone(value) {
    if (!/^\+?[0-9\s().\-]+$/.test(value)) return false;
    var digits = value.replace(/\D/g, '').length;
    return digits >= 10 && digits <= 15;
  }

  /* ---- Revenue: live interpretation under the input, normalised on blur ---- */
  function readRevenue() {
    var t = F.revenue.value.trim();
    if (!t) return { status: 'empty' };
    var d = parseMoney(t);
    if (d === null) return { status: 'invalid' };
    if (d <= 0) return { status: 'zero' };
    if (d >= 1e13) return { status: 'invalid' };
    return { status: 'ok', dollars: d };
  }

  function updateRevenueHint() {
    var r = readRevenue();
    if (r.status === 'ok') {
      revenueHint.innerHTML = '';
      revenueHint.appendChild(document.createTextNode('Recorded as '));
      var b = document.createElement('strong');
      b.textContent = formatDollars(r.dollars);
      revenueHint.appendChild(b);
      revenueHint.appendChild(document.createTextNode(' a year.'));
    } else if (r.status === 'invalid') {
      revenueHint.textContent = 'Enter an amount, e.g. 45M or 45,000,000.';
    } else {
      revenueHint.textContent = REVENUE_HINT;
    }
  }

  F.revenue.addEventListener('input', function () {
    updateRevenueHint();
    if (F.revenue.getAttribute('aria-invalid') && readRevenue().status === 'ok') fieldError(F.revenue, '');
  });
  F.revenue.addEventListener('blur', function () {
    var r = readRevenue();
    if (r.status === 'ok') F.revenue.value = formatDollars(r.dollars);
    updateRevenueHint();
  });

  /* ------------------------------------------------------------------
     EBITDA combobox (WAI-ARIA combobox with list autocomplete). Typing
     moves the active option live; arrows / Enter / click choose; Escape
     closes. On blur the input shows the chosen option's label.
     ------------------------------------------------------------------ */
  var combo = $('ps-ebitda-combo');
  var list = $('ps-ebitda-list');
  var toggleBtn = $('ps-ebitda-toggle');
  var ebitda = { status: 'empty', index: -1 };
  var activeIndex = -1;

  EBITDA_OPTIONS.forEach(function (opt, i) {
    var li = document.createElement('li');
    li.className = 'ps-combo__option';
    li.id = 'ps-ebitda-opt-' + i;
    li.setAttribute('role', 'option');
    li.setAttribute('aria-selected', 'false');
    li.setAttribute('data-index', String(i));
    li.textContent = opt.label;
    list.appendChild(li);
  });
  var optionEls = list.querySelectorAll('.ps-combo__option');

  function isListOpen() { return !list.hidden; }

  function openList() {
    if (isListOpen()) return;
    list.hidden = false;
    combo.classList.add('is-open');
    F.ebitda.setAttribute('aria-expanded', 'true');
    scrollOptionIntoView(activeIndex >= 0 ? activeIndex : ebitda.index);
  }

  function closeList() {
    list.hidden = true;
    combo.classList.remove('is-open');
    F.ebitda.setAttribute('aria-expanded', 'false');
    F.ebitda.removeAttribute('aria-activedescendant');
  }

  function scrollOptionIntoView(i) {
    if (i < 0 || !optionEls[i] || list.hidden) return;
    var el = optionEls[i];
    var top = el.offsetTop;
    var bottom = top + el.offsetHeight;
    // Keep the snapped option roughly centred while typing.
    if (top < list.scrollTop || bottom > list.scrollTop + list.clientHeight) {
      list.scrollTop = Math.max(0, top - (list.clientHeight - el.offsetHeight) / 2);
    }
  }

  function setActive(i) {
    activeIndex = i;
    for (var k = 0; k < optionEls.length; k++) {
      optionEls[k].classList.toggle('is-active', k === i);
      optionEls[k].setAttribute('aria-selected', k === ebitda.index ? 'true' : 'false');
    }
    if (i >= 0 && isListOpen()) {
      F.ebitda.setAttribute('aria-activedescendant', optionEls[i].id);
      scrollOptionIntoView(i);
    } else {
      F.ebitda.removeAttribute('aria-activedescendant');
    }
  }

  function updateEbitdaHint() {
    var e = ebitda;
    ebitdaHint.innerHTML = '';
    function put(text, strong) {
      var node = strong ? document.createElement('strong') : document.createTextNode(text);
      if (strong) node.textContent = text;
      ebitdaHint.appendChild(node);
    }
    if (e.status === 'ok') {
      var opt = EBITDA_OPTIONS[e.index];
      if (e.index === OVER_INDEX && e.typed) {
        put('Over $50M: recorded as '); put(formatShort(e.exact), true); put('.');
      } else if (e.index === OVER_INDEX) {
        put('Over $50M.');
      } else if (e.typed && Math.abs(e.typed - e.exact) >= 1000) {
        put(formatShort(e.typed) + ' rounds to '); put(opt.label, true); put('.');
      } else {
        put('Selected: '); put(opt.label, true); put('.');
      }
    } else if (e.status === 'below') {
      put(formatShort(Math.max(0, e.typed)) + ' is under $3M.');
    } else if (e.status === 'invalid') {
      put('Enter an amount, e.g. 7.4M or 7,400,000.');
    } else {
      put(EBITDA_HINT);
    }
  }

  // Apply a parsed value to the control (state, list, hint).
  function applyEbitda(next) {
    ebitda = next;
    setActive(next.index);
    updateEbitdaHint();
    if (F.ebitda.getAttribute('aria-invalid') && next.status === 'ok') fieldError(F.ebitda, '');
  }

  // Put the chosen option's label in the input (on blur, Enter, click).
  function commitEbitdaText() {
    if (ebitda.status !== 'ok') return;
    F.ebitda.value = EBITDA_OPTIONS[ebitda.index].label;
  }

  // Choose an option from the list (click, Enter, arrows).
  function chooseIndex(i, keepTyped) {
    if (i < 0 || i >= EBITDA_OPTIONS.length) return;
    var opt = EBITDA_OPTIONS[i];
    var next;
    if (i === OVER_INDEX) {
      // Keep an over-$50M amount the partner typed; otherwise the default.
      if (keepTyped && ebitda.index === OVER_INDEX && ebitda.typed) next = ebitda;
      else next = { status: 'ok', index: OVER_INDEX, millions: OVER_DEFAULT_MILLIONS, exact: OVER_DEFAULT_MILLIONS * 1e6, typed: null };
    } else {
      next = { status: 'ok', index: i, millions: opt.millions, exact: opt.millions * 1e6, typed: null };
    }
    applyEbitda(next);
    F.ebitda.value = opt.label;
  }

  F.ebitda.addEventListener('input', function () {
    openList();
    applyEbitda(readEbitda(F.ebitda.value));
  });

  // Focusing or clicking the field shows the list at the current choice
  // (click covers a field that is still focused after Enter / Escape).
  function showListAtChoice() {
    openList();
    setActive(ebitda.index);
  }
  F.ebitda.addEventListener('focus', showListAtChoice);
  F.ebitda.addEventListener('click', function () { if (!isListOpen()) showListAtChoice(); });

  F.ebitda.addEventListener('keydown', function (e) {
    var key = e.key;
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      e.preventDefault();
      if (!isListOpen()) { openList(); setActive(ebitda.index); return; }
      var from = activeIndex >= 0 ? activeIndex : (key === 'ArrowDown' ? -1 : EBITDA_OPTIONS.length);
      var to = Math.max(0, Math.min(EBITDA_OPTIONS.length - 1, from + (key === 'ArrowDown' ? 1 : -1)));
      chooseIndex(to, false);
    } else if (key === 'Home' && isListOpen() && e.altKey) {
      e.preventDefault(); chooseIndex(0, false);
    } else if (key === 'Enter') {
      if (isListOpen()) {
        e.preventDefault();
        if (activeIndex >= 0) chooseIndex(activeIndex, true);
        closeList();
      }
    } else if (key === 'Escape') {
      if (isListOpen()) { e.preventDefault(); closeList(); }
    } else if (key === 'Tab') {
      closeList();
    }
  });

  F.ebitda.addEventListener('blur', function () {
    closeList();
    commitEbitdaText();
    if (ebitda.status === 'below') fieldError(F.ebitda, BELOW_MIN_MESSAGE);
    updateEbitdaHint();
  });

  // mousedown, not click, so the input keeps focus and does not blur first.
  // Always prevented, so a press on the list's scrollbar does not close it.
  list.addEventListener('mousedown', function (e) {
    e.preventDefault();
    var li = e.target.closest ? e.target.closest('.ps-combo__option') : null;
    if (!li) return;
    chooseIndex(Number(li.getAttribute('data-index')), false);
    closeList();
  });

  toggleBtn.addEventListener('mousedown', function (e) {
    e.preventDefault();
    if (isListOpen()) { closeList(); return; }
    F.ebitda.focus();
    openList();
    setActive(ebitda.index);
  });

  /* ------------------------------------------------------------------
     Validation
     ------------------------------------------------------------------ */
  function validateForm() {
    var errors = [];
    function check(input, message) {
      fieldError(input, message || '');
      if (message) errors.push(input);
    }

    var clientName = str(F.clientName.value, 200);
    var split = splitName(clientName);
    check(F.clientName, !clientName ? 'Enter your client\u2019s name.'
      : !split.last ? 'Enter your client\u2019s first and last name.' : '');

    var clientEmail = str(F.clientEmail.value, 254);
    check(F.clientEmail, !clientEmail ? 'Enter your client\u2019s email address.'
      : !EMAIL_RE.test(clientEmail) ? 'That email address doesn\u2019t look right.' : '');

    var clientCell = str(F.clientCell.value, 30);
    check(F.clientCell, clientCell && !validPhone(clientCell) ? 'Enter a full cell number, with the area code, or leave this blank.' : '');

    var revenue = readRevenue();
    check(F.revenue, revenue.status === 'empty' ? 'Enter your client\u2019s annual revenue, e.g. 45M.'
      : revenue.status === 'zero' ? 'Revenue must be more than $0.'
      : revenue.status !== 'ok' ? 'Enter revenue as an amount, e.g. 45M or 45,000,000.' : '');

    var e = readEbitda(F.ebitda.value);
    if (e.status === 'ok' && ebitda.status === 'ok' && e.index === ebitda.index) e = ebitda; // keep a typed over-$50M amount
    applyEbitda(e);
    check(F.ebitda, e.status === 'empty' ? 'Enter your client\u2019s annual EBITDA, e.g. 7.4M.'
      : e.status === 'invalid' ? 'Enter EBITDA as an amount, e.g. 7.4M or 7,400,000.'
      : e.status === 'below' ? BELOW_MIN_MESSAGE : '');

    if (!errors.length && rep && clientEmail.toLowerCase() === rep.email) {
      check(F.clientEmail, 'That\u2019s your own email. Enter your client\u2019s.');
    }

    if (errors.length) return { errors: errors };
    return {
      errors: [],
      lead: {
        client: {
          name: clientName,
          firstName: split.first,
          lastName: split.last,
          email: clientEmail,
          phone: clientCell || undefined,
          revenue: revenue.dollars,
          ebitdaExact: e.exact,
          ebitdaMillions: e.millions,
          ebitdaTyped: e.typed || null,
          ebitdaIndex: e.index,
          ebitdaBand: ebitdaBand(e.millions)
        },
        partner: repAsPartner()
      }
    };
  }

  function splitName(full) {
    if (tracking && typeof tracking.splitName === 'function') {
      try { return tracking.splitName(full); } catch (e) {}
    }
    var parts = String(full || '').trim().split(/\s+/).filter(Boolean);
    return { first: parts[0] || '', last: parts.slice(1).join(' ') };
  }

  /* ------------------------------------------------------------------
     The rep: email -> code (returning) or details (first visit)
     ------------------------------------------------------------------ */
  var rep = null;            // { firstName, lastName, email, cell }
  /* Staff viewing the page as a rep ("rep@firm.com passphrase" on the email
     step): view only. Nothing is sent to HubSpot and nothing is booked; the
     server refuses the booking too. */
  var viewAs = false;
  var opportunities = [];    // from /api/partner-session
  var challenge = null;      // { email, token } while the code step is open
  var pendingEmail = '';

  function repName() { return rep ? (rep.firstName + ' ' + rep.lastName).trim() : ''; }
  function repAsPartner() {
    return { name: repName() || (rep && rep.email) || '', email: rep ? rep.email : '', cell: rep ? rep.cell : '' };
  }

  function setFieldError(id, msg) {
    var input = $(id);
    if (input) fieldError(input, msg);
  }
  function setAlert(id, msg) {
    var el = $(id);
    if (!el) return;
    el.textContent = msg || '';
    el.hidden = !msg;
  }
  /* A button at work: disabled, a spinner and a "Checking…" label, styled
     solid (.is-busy) rather than faded, so the first click visibly took and a
     second click (or Enter) does nothing. */
  function busy(btn, on, label) {
    if (!btn) return;
    if (on) {
      if (!btn.classList.contains('is-busy')) btn.setAttribute('data-label', btn.textContent);
      btn.textContent = label || 'One moment…';
      btn.disabled = true;
      btn.classList.add('is-busy');
      btn.setAttribute('aria-busy', 'true');
    } else {
      btn.textContent = btn.getAttribute('data-label') || btn.textContent;
      btn.disabled = false;
      btn.classList.remove('is-busy');
      btn.removeAttribute('aria-busy');
    }
  }
  function isBusy(btn) { return !!(btn && btn.classList.contains('is-busy')); }
  function networkMessage(r) {
    if (r && r.status === 429) return 'Too many attempts. Wait a few minutes and try again.';
    if (r && r.data && r.data.error === 'not_configured') return 'This page isn’t live yet. Email Michael at ' + HOST.email + ' and he’ll set up the call.';
    return 'Something went wrong. Try again, or email Michael at ' + HOST.email + '.';
  }

  function showEmail(prefill) {
    challenge = null;
    if (prefill) $('ps-rep-email').value = prefill;
    setAlert('ps-email-error', '');
    showState('email');
    focusHeading('ps-email-title');
  }

  $('ps-email-form').addEventListener('submit', function (e) {
    e.preventDefault();
    setAlert('ps-email-error', '');
    var raw = String($('ps-rep-email').value || '').trim();
    var asRep = /^(\S+@\S+)\s+(\S.*)$/.exec(raw);
    if (asRep && EMAIL_RE.test(asRep[1].toLowerCase())) {
      setFieldError('ps-rep-email', '');
      startWith(asRep[1].toLowerCase(), $('ps-email-submit'), asRep[2]);
      return;
    }
    var email = str(raw, 254).toLowerCase();
    if (!EMAIL_RE.test(email)) { setFieldError('ps-rep-email', 'Enter your work email address.'); $('ps-rep-email').focus(); return; }
    setFieldError('ps-rep-email', '');
    startWith(email, $('ps-email-submit'));
  });

  function startWith(email, btn, passphrase) {
    if (isBusy(btn)) return Promise.resolve();
    pendingEmail = email;
    busy(btn, true, btn && btn.id === 'ps-code-resend' ? 'Sending…' : 'Checking…');
    var payload = { action: 'start', email: email };
    if (passphrase) payload.viewAs = passphrase;
    return api(SESSION_URL, 'POST', payload).then(function (r) {
      busy(btn, false);
      var st = r.data.status;
      if (passphrase && !r.ok) {
        setAlert('ps-email-error', r.data.error === 'view_as_refused' ? 'That didn’t work.' : networkMessage(r));
        return;
      }
      if (r.ok && st === 'signed_in') { signedIn(r.data, true); return; }
      if (r.ok && st === 'new') { showRepForm(email); return; }
      if (r.ok && st === 'code_sent') { showCode(email, r.data.challenge); return; }
      var msg = r.data.error === 'email_failed' ? 'We couldn’t email your code. Try again in a minute, or email Michael at ' + HOST.email + '.' : networkMessage(r);
      if (STATES.code.hidden) setAlert('ps-email-error', msg); else setFieldError('ps-code', msg);
    }).catch(function () {
      busy(btn, false);
      setAlert('ps-email-error', networkMessage(null));
    });
  }

  function showCode(email, token) {
    challenge = { email: email, token: token };
    $('ps-code-email').textContent = email;
    $('ps-code').value = '';
    setFieldError('ps-code', '');
    showState('code');
    focusHeading('ps-code-title');
    try { $('ps-code').focus(); } catch (e) {}
    track('partner_code_sent', {});
  }

  $('ps-code-form').addEventListener('submit', function (e) {
    e.preventDefault();
    if (!challenge) { showEmail(pendingEmail); return; }
    var code = String($('ps-code').value || '').replace(/\D/g, '');
    if (code.length !== 6) { setFieldError('ps-code', 'Enter the 6 digits from the email.'); return; }
    setFieldError('ps-code', '');
    var btn = $('ps-code-submit');
    if (isBusy(btn)) return;
    busy(btn, true, 'Signing in…');
    api(SESSION_URL, 'POST', { action: 'verify', email: challenge.email, challenge: challenge.token, code: code }).then(function (r) {
      busy(btn, false);
      if (r.ok && r.data.status === 'signed_in') { track('partner_code_verified', {}); signedIn(r.data, true); return; }
      var err = r.data.error;
      setFieldError('ps-code', err === 'wrong_code' ? 'That code isn’t right. Check the latest email and try again.'
        : err === 'code_expired' ? 'That code has expired. Send a new one below.'
        : err === 'too_many_tries' ? 'Too many tries. Send a new code below.' : networkMessage(r));
    }).catch(function () { busy(btn, false); setFieldError('ps-code', networkMessage(null)); });
  });
  $('ps-code').addEventListener('input', function () {
    var digits = this.value.replace(/\D/g, '');
    if (digits.length === 6 && this.value.length >= 6) $('ps-code-form').requestSubmit ? $('ps-code-form').requestSubmit() : null;
  });
  $('ps-code-resend').addEventListener('click', function () {
    var link = $('ps-code-resend');
    if (!challenge || isBusy(link)) return;
    startWith(challenge.email, link).then(function () {
      setFieldError('ps-code', '');
      if (STATES.code.hidden) return;
      // Say it worked, then offer the link again.
      link.textContent = 'new code sent \u2713';
      link.disabled = true;
      setTimeout(function () { link.textContent = 'send a new code'; link.disabled = false; }, 5000);
    });
  });
  $('ps-code-back').addEventListener('click', function () { showEmail(''); });

  function showRepForm(email) {
    pendingEmail = email;
    $('ps-rep-email-shown').textContent = email;
    setAlert('ps-rep-error', '');
    showState('rep');
    focusHeading('ps-rep-title');
  }
  $('ps-rep-back').addEventListener('click', function () { showEmail(''); });

  $('ps-rep-form').addEventListener('submit', function (e) {
    e.preventDefault();
    setAlert('ps-rep-error', '');
    var first = str($('ps-rep-first').value, 100);
    var last = str($('ps-rep-last').value, 100);
    var cell = str($('ps-rep-cell').value, 30);
    setFieldError('ps-rep-first', first ? '' : 'Enter your first name.');
    setFieldError('ps-rep-last', last ? '' : 'Enter your last name.');
    setFieldError('ps-rep-cell', !cell ? 'Enter your cell number.' : !validPhone(cell) ? 'Enter a full cell number, with the area code.' : '');
    if (!first || !last || !validPhone(cell)) {
      var bad = !first ? 'ps-rep-first' : !last ? 'ps-rep-last' : 'ps-rep-cell';
      $(bad).focus();
      return;
    }
    var btn = $('ps-rep-submit');
    if (isBusy(btn)) return;
    busy(btn, true, 'Saving…');
    api(SESSION_URL, 'POST', { action: 'register', email: pendingEmail, firstName: first, lastName: last, cell: cell }).then(function (r) {
      busy(btn, false);
      if (r.ok && r.data.status === 'signed_in') { track('partner_rep_registered', {}); signedIn(r.data, true); return; }
      if (r.data.error === 'needs_code') { startWith(pendingEmail, null); return; }
      setAlert('ps-rep-error', networkMessage(r));
    }).catch(function () { busy(btn, false); setAlert('ps-rep-error', networkMessage(null)); });
  });

  function showViewAsBar() {
    var bar = $('ps-viewas');
    if (!bar) return;
    bar.hidden = !viewAs;
    $('ps-viewas-email').textContent = viewAs && rep ? rep.email : (viewAs ? pendingEmail : '');
  }

  function signOut() {
    api(SESSION_URL, 'POST', { action: 'signout' }).catch(function () {});
    viewAs = false;
    showViewAsBar();
    rep = null;
    opportunities = [];
    storageRemove(PICK_KEY);
    showEmail('');
  }
  $('ps-viewas-stop').addEventListener('click', signOut);

  $('ps-signout').addEventListener('click', function () {
    api(SESSION_URL, 'POST', { action: 'signout' }).catch(function () {});
    viewAs = false;
    showViewAsBar();
    rep = null;
    opportunities = [];
    storageRemove(PICK_KEY);
    showEmail('');
  });

  function signedIn(data, moveFocus) {
    viewAs = data.viewAs === true;
    rep = data.rep || { firstName: '', lastName: '', email: pendingEmail, cell: '' };
    rep.email = String(rep.email || pendingEmail).toLowerCase();
    showViewAsBar();
    opportunities = Array.isArray(data.opportunities) ? data.opportunities : [];
    showChoose(moveFocus);
  }

  /* ------------------------------------------------------------------
     Choose: new client (left) or an existing client (right / tabs)
     ------------------------------------------------------------------ */
  var chooseEl = $('ps-choose');
  var tabs = $('ps-tabs');
  var tabExisting = $('ps-tab-existing');
  var tabNew = $('ps-tab-new');
  var panelExisting = $('ps-panel-existing');
  var panelNew = $('ps-panel-new');

  function shortDate(ms) {
    try { return new Intl.DateTimeFormat('en-US', { month: 'short', day: 'numeric' }).format(new Date(ms)); } catch (e) { return ''; }
  }

  function selectTab(which, focus) {
    var existing = which === 'existing';
    tabExisting.setAttribute('aria-selected', existing ? 'true' : 'false');
    tabNew.setAttribute('aria-selected', existing ? 'false' : 'true');
    tabExisting.tabIndex = existing ? 0 : -1;
    tabNew.tabIndex = existing ? -1 : 0;
    panelExisting.classList.toggle('is-tab-hidden', !existing);
    panelNew.classList.toggle('is-tab-hidden', existing);
    if (focus) (existing ? tabExisting : tabNew).focus();
  }
  tabExisting.addEventListener('click', function () { selectTab('existing'); });
  tabNew.addEventListener('click', function () { selectTab('new'); });
  tabs.addEventListener('keydown', function (e) {
    if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
      e.preventDefault();
      selectTab(tabExisting.getAttribute('aria-selected') === 'true' ? 'new' : 'existing', true);
    }
  });

  function chip(o) {
    var li = document.createElement('li');
    var b = document.createElement('button');
    b.type = 'button';
    b.className = 'ps-chip';
    b.setAttribute('data-id', o.id);
    var top = document.createElement('span');
    top.className = 'ps-chip__top';
    var name = document.createElement('span');
    name.className = 'ps-chip__name';
    name.textContent = o.name || o.email || 'Client';
    var go = document.createElement('span');
    go.className = 'ps-chip__go';
    top.appendChild(name);
    top.appendChild(go);
    b.appendChild(top);
    function line(text, strongText) {
      if (!text && !strongText) return;
      var l = document.createElement('span');
      l.className = 'ps-chip__line';
      if (strongText) { var st = document.createElement('strong'); st.textContent = strongText; l.appendChild(st); }
      if (text) l.appendChild(document.createTextNode((strongText ? ' ' : '') + text));
      b.appendChild(l);
    }
    line([o.company, o.ebitda].filter(Boolean).join(' · '));
    if (o.status === 'active') {
      go.textContent = 'Book follow-up →';
      line((o.meetingsHeld === 1 ? '1 meeting' : o.meetingsHeld + ' meetings') + (o.lastMeeting ? ', last ' + shortDate(o.lastMeeting) : ''));
      if (o.nextMeeting) line(shortDate(o.nextMeeting), 'Next:');
      b.setAttribute('aria-label', (o.name || 'Client') + '. Book a follow-up.');
      b.addEventListener('click', function () { startFollowup(o); });
    } else {
      go.textContent = 'Booked';
      line(o.nextMeeting ? shortDate(o.nextMeeting) + '. Follow-ups open after it.' : 'Follow-ups open after the first meeting.', 'First meeting:');
      b.setAttribute('aria-disabled', 'true');
      b.addEventListener('click', function (e) { e.preventDefault(); });
    }
    li.appendChild(b);
    return li;
  }

  function showChoose(moveFocus) {
    var first = rep && rep.firstName ? rep.firstName : '';
    $('ps-hello').textContent = first ? 'Hi ' + first : 'For referral partners';
    $('ps-signed-email').textContent = rep ? rep.email : '';
    var list = $('ps-chips');
    list.innerHTML = '';
    opportunities.forEach(function (o) { list.appendChild(chip(o)); });
    var any = opportunities.length > 0;
    panelExisting.hidden = !any;
    tabs.hidden = !any;
    chooseEl.classList.toggle('has-existing', any);
    chooseEl.classList.toggle('has-tabs', any);
    $('ps-tab-count').textContent = String(opportunities.length);
    $('ps-form-title').textContent = any ? 'Who is the meeting for?' : 'Tell us about your client';
    // Phones: start on the clients the rep already has.
    if (any) selectTab(opportunities.some(function (o) { return o.status === 'active'; }) ? 'existing' : 'new');
    else { panelNew.classList.remove('is-tab-hidden'); }
    hideFormError();
    showState('form');
    if (moveFocus) focusHeading('ps-form-title');
    track('partner_choose_view', { existing: opportunities.length });
  }

  function flagChip(id) {
    var el = document.querySelector('.ps-chip[data-id="' + id + '"]');
    if (!el) return;
    selectTab('existing');
    el.classList.add('is-flagged');
    try { el.scrollIntoView({ block: 'center', behavior: 'smooth' }); } catch (e) {}
    setTimeout(function () { el.classList.remove('is-flagged'); }, 4000);
  }

  /* ------------------------------------------------------------------
     New client: check -> Forms API -> pick
     ------------------------------------------------------------------ */
  var NOT_LIVE_MESSAGE = 'This form isn’t live yet. Email your client’s details to Michael at ' + HOST.email + ' and he’ll set up the call.';
  var canSubmit = !!HUBSPOT_FORM_GUID && !!tracking && typeof tracking.submitForm === 'function';

  /* Context for a submission about the CLIENT, made from the rep's browser.
     Never the hubspotutk cookie: HubSpot ties a submission carrying it to the
     contact that cookie already belongs to, so a rep's second client
     overwrote the first one's name and email on the same record (Kearny
     Steel, 19 Nov to 2 Dec 2026). Page only. */
  function clientContext() {
    return { pageUri: window.location.href, pageName: document.title };
  }
  if (!canSubmit && notLive) notLive.hidden = false;

  function formFields(lead) {
    var c = lead.client;
    var p = lead.partner;
    var fields = [
      { name: 'firstname', value: c.firstName },
      { name: 'lastname', value: c.lastName },
      { name: 'email', value: c.email },
      { name: 'annualrevenue', value: String(c.revenue) },
      { name: 'exact_annual_ebitda', value: String(c.ebitdaExact) },
      { name: 'what_is_your_approximate_annual_ebitda_profit', value: c.ebitdaBand },
      { name: 'role', value: 'CEO/Founder/Owner' },
      // The form only accepts $3M+ EBITDA, which is what "qualified" means.
      { name: 'ibo_qualified', value: 'True' },
      { name: 'referring_partner', value: p.name },
      { name: 'referring_partner_email', value: p.email }
    ];
    if (c.phone) fields.splice(3, 0, { name: 'phone', value: c.phone }, { name: 'mobilephone', value: c.phone });
    if (p.cell) fields.push({ name: 'referring_partner_cell', value: p.cell });
    return fields;
  }

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    if (isBusy(submitBtn)) return;
    hideFormError();
    var result = validateForm();
    if (result.errors.length) {
      showFormError('Check the highlighted ' + (result.errors.length === 1 ? 'field' : 'fields') + '.');
      try { result.errors[0].focus(); } catch (err) {}
      return;
    }
    if (!canSubmit) { showFormError(NOT_LIVE_MESSAGE); return; }

    var lead = result.lead;
    busy(submitBtn, true, 'Checking…');
    api(SESSION_URL, 'POST', { action: 'check_client', email: lead.client.email }).then(function (r) {
      if (r.status === 401) { busy(submitBtn, false); showEmail(rep ? rep.email : ''); return null; }
      if (!r.ok) throw new Error('check ' + r.status);
      var res = r.data.result;
      if (res === 'same_as_rep') {
        fieldError(F.clientEmail, 'That’s your own email. Enter your client’s.');
        throw { shown: true };
      }
      if (res === 'existing_opportunity') {
        var opp = r.data.opportunity || {};
        showFormError(opp.status === 'active'
          ? 'This client has already met with Michael. Choose them under “Your clients” to book a follow-up.'
          : 'This client already has a first meeting booked' + (opp.nextMeeting ? ' for ' + shortDate(opp.nextMeeting) : '') + '. Follow-ups open after it.');
        flagChip(opp.id);
        throw { shown: true };
      }
      if (res === 'contact_michael') {
        showFormError('This client is already in touch with IBO Advisors. Email Michael at ' + HOST.email + ' and he’ll set up the call.');
        throw { shown: true };
      }
      if (viewAs) return true; // view only: the client is not sent to HubSpot
      submitBtn.textContent = 'Sending…';
      return tracking.submitForm(HUBSPOT_PORTAL_ID, HUBSPOT_FORM_GUID, formFields(lead), { context: clientContext() }).then(function () { return true; });
    }).then(function (sent) {
      busy(submitBtn, false);
      if (!sent) return;
      track('partner_form_submit', { ebitda_band: lead.client.ebitdaBand });
      startPicker({ v: STORE_VERSION, kind: 'first', lead: lead, rep: rep }, true);
    }).catch(function (err) {
      busy(submitBtn, false);
      if (err && err.shown) return;
      showFormError('Something went wrong sending your client’s details. Please try again, or email Michael at ' + HOST.email + '.');
    });
  });

  function startFollowup(o) {
    track('partner_followup_start', { meetings_held: o.meetingsHeld || 0 });
    startPicker({ v: STORE_VERSION, kind: 'followup', opportunity: o, rep: rep }, true);
  }

  // Refill the form from a saved lead ("Back" from the picker).
  function fillForm(lead) {
    try {
      var c = lead.client;
      F.clientName.value = c.name || '';
      F.clientEmail.value = c.email || '';
      F.clientCell.value = c.phone || '';
      F.revenue.value = isNum(c.revenue) ? formatDollars(c.revenue) : '';
      if (isNum(c.ebitdaIndex) && c.ebitdaIndex >= 0 && c.ebitdaIndex < EBITDA_OPTIONS.length) {
        applyEbitda({ status: 'ok', index: c.ebitdaIndex, millions: c.ebitdaMillions, exact: c.ebitdaExact, typed: c.ebitdaTyped || null });
        commitEbitdaText();
      }
      updateRevenueHint();
    } catch (e) {}
  }

  function validPick(ctx) {
    if (!versioned(ctx) || !ctx.rep || !EMAIL_RE.test(ctx.rep.email || '')) return false;
    if (ctx.kind === 'first') {
      var l = ctx.lead;
      return !!(l && l.client && EMAIL_RE.test(l.client.email || '') && l.client.firstName && l.client.lastName && l.client.ebitdaBand);
    }
    return ctx.kind === 'followup' && !!(ctx.opportunity && ctx.opportunity.id);
  }

  /* ------------------------------------------------------------------
     Who's on the call (under the picker)
     ------------------------------------------------------------------ */
  var peopleEl = $('ps-people');
  var guestsEl = $('ps-guests');
  var addGuestBtn = $('ps-addguest');
  var who = { client: true, rep: true };
  var guestSeq = 0;

  function personRow(opts) {
    var li = document.createElement('li');
    li.className = 'ps-person';
    var id = 'ps-person-' + opts.key;
    if (opts.toggle) {
      var cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.id = id;
      cb.checked = !!who[opts.key];
      cb.addEventListener('change', function () {
        who[opts.key] = cb.checked;
        $('ps-people-error').hidden = true;
        storeWho();
      });
      li.appendChild(cb);
    } else {
      var fixed = document.createElement('span');
      fixed.className = 'ps-person__fixed';
      fixed.setAttribute('aria-hidden', 'true');
      fixed.textContent = '✓';
      li.appendChild(fixed);
    }
    var label = document.createElement(opts.toggle ? 'label' : 'span');
    if (opts.toggle) label.setAttribute('for', id);
    label.className = 'ps-person__who';
    var n = document.createElement('span');
    n.className = 'ps-person__name';
    n.textContent = opts.name;
    var r = document.createElement('span');
    r.className = 'ps-person__role';
    r.textContent = opts.role;
    label.appendChild(n);
    label.appendChild(r);
    if (opts.email) {
      var em = document.createElement('span');
      em.className = 'ps-person__email';
      em.textContent = opts.email;
      label.appendChild(em);
    }
    li.appendChild(label);
    peopleEl.appendChild(li);
  }

  function renderPeople(ctx) {
    peopleEl.innerHTML = '';
    personRow({ key: 'host', name: HOST.name, role: 'Host', email: HOST.email });
    var follow = ctx.kind === 'followup';
    var c = follow ? ctx.opportunity : ctx.lead.client;
    personRow({ key: 'client', name: c.name || (c.firstName + ' ' + (c.lastName || '')).trim(), role: 'Client', email: c.email, toggle: follow });
    personRow({ key: 'rep', name: (repName() || 'You') + ' (you)', role: 'Referring partner', email: rep ? rep.email : '', toggle: follow });
    $('ps-people-error').hidden = true;
  }

  function guestRow(g) {
    var n = ++guestSeq;
    var row = document.createElement('div');
    row.className = 'ps-guest';
    row.innerHTML =
      '<div class="ibo-field ps-guest__name"><label class="sr-only" for="ps-g-name-' + n + '">Attendee name</label>' +
      '<input class="ibo-field__input" type="text" id="ps-g-name-' + n + '" maxlength="200" autocomplete="off" placeholder="Name" /></div>' +
      '<div class="ibo-field ps-guest__email"><label class="sr-only" for="ps-g-email-' + n + '">Attendee email</label>' +
      '<input class="ibo-field__input" type="email" id="ps-g-email-' + n + '" maxlength="254" autocomplete="off" placeholder="Email" aria-describedby="ps-g-email-' + n + '-error" />' +
      '<p class="ibo-field__error ps-field-error" id="ps-g-email-' + n + '-error" hidden></p></div>' +
      '<button type="button" class="ps-guest__remove" aria-label="Remove this attendee">&times;</button>';
    var nameIn = row.querySelector('#ps-g-name-' + n);
    var emailIn = row.querySelector('#ps-g-email-' + n);
    if (g) { nameIn.value = g.name || ''; emailIn.value = g.email || ''; }
    nameIn.addEventListener('input', storeWho);
    emailIn.addEventListener('input', function () { fieldError(emailIn, ''); storeWho(); });
    row.querySelector('.ps-guest__remove').addEventListener('click', function () {
      row.parentNode.removeChild(row);
      updateAddGuest();
      storeWho();
      addGuestBtn.focus();
    });
    guestsEl.appendChild(row);
    updateAddGuest();
    return nameIn;
  }

  function updateAddGuest() {
    var full = guestsEl.querySelectorAll('.ps-guest').length >= MAX_GUESTS;
    addGuestBtn.hidden = full;
    $('ps-guests-note').textContent = full ? 'That’s the most one invitation can carry from here. Email Michael to add more.'
      : 'Colleagues, the client’s CFO or advisors: they get the invitation too.';
  }
  addGuestBtn.addEventListener('click', function () {
    var input = guestRow(null);
    try { input.focus(); } catch (e) {}
  });

  // -> { ok, guests: [{name,email}], firstBad }
  function readGuests() {
    var out = [];
    var firstBad = null;
    var seen = {};
    var rows = guestsEl.querySelectorAll('.ps-guest');
    for (var i = 0; i < rows.length; i++) {
      var nameIn = rows[i].querySelector('.ps-guest__name input');
      var emailIn = rows[i].querySelector('.ps-guest__email input');
      var name = str(nameIn.value, 200);
      var email = str(emailIn.value, 254).toLowerCase();
      if (!name && !email) continue;
      if (!EMAIL_RE.test(email)) {
        fieldError(emailIn, 'Enter this attendee’s email address.');
        if (!firstBad) firstBad = emailIn;
        continue;
      }
      fieldError(emailIn, '');
      if (seen[email]) continue;
      seen[email] = true;
      out.push({ name: name, email: email });
    }
    return { ok: !firstBad, guests: out, firstBad: firstBad };
  }

  function storeWho() {
    if (!currentPick) return;
    currentPick.who = { client: who.client, rep: who.rep };
    currentPick.guests = readGuests().guests;
    storageSet(PICK_KEY, currentPick);
  }

  /* ------------------------------------------------------------------
     State 2: pick a time
     ------------------------------------------------------------------ */
  var tzSelect = $('ps-tz');
  var picker = {
    tz: detectedTimeZone(),
    monthOffset: 0,
    slots: [],
    hasMore: false,
    days: [],
    dayKey: null,
    slot: null,
    req: 0,
    autoAdvanced: false,
    // Slots by monthOffset for the current zone. The calendar for a month
    // draws from every loaded offset, so a day HubSpot happens to list under
    // a neighbouring offset is never lost. Cleared on a zone change.
    loaded: {}
  };

  function tzShortName(tz, at) {
    try {
      var parts = new Intl.DateTimeFormat('en-US', { timeZone: tz, timeZoneName: 'short' }).formatToParts(new Date(at || Date.now()));
      for (var i = 0; i < parts.length; i++) if (parts[i].type === 'timeZoneName') return parts[i].value;
    } catch (e) {}
    return '';
  }

  function buildTzSelect() {
    var detected = detectedTimeZone();
    var known = false;
    tzSelect.innerHTML = '';
    TIME_ZONES.forEach(function (z) { if (z[0] === detected) known = true; });
    var zones = known ? TIME_ZONES : [[detected, detected.replace(/_/g, ' ')]].concat(TIME_ZONES);
    zones.forEach(function (z) {
      var opt = document.createElement('option');
      opt.value = z[0];
      var abbr = tzShortName(z[0]);
      opt.textContent = z[1] + (abbr ? ' \u00b7 ' + abbr : '') + (z[0] === detected ? ' \u00b7 yours' : '');
      tzSelect.appendChild(opt);
    });
    if (!validTimeZone(picker.tz)) picker.tz = detected;
    tzSelect.value = picker.tz;
    if (tzSelect.value !== picker.tz) { picker.tz = detected; tzSelect.value = detected; }
  }

  tzSelect.addEventListener('change', function () {
    if (!validTimeZone(tzSelect.value)) return;
    picker.tz = tzSelect.value;
    picker.monthOffset = 0;
    picker.autoAdvanced = false;
    picker.slot = null;
    picker.dayKey = null;
    picker.loaded = {};
    loadAvailability();
  });

  function fmt(ms, opts) {
    var o = { timeZone: picker.tz };
    for (var k in opts) if (Object.prototype.hasOwnProperty.call(opts, k)) o[k] = opts[k];
    return new Intl.DateTimeFormat('en-US', o).format(new Date(ms));
  }

  function dayKey(ms) {
    // en-CA formats as YYYY-MM-DD.
    return new Intl.DateTimeFormat('en-CA', { timeZone: picker.tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(ms));
  }

  function timeLabel(ms) { return fmt(ms, { hour: 'numeric', minute: '2-digit' }); }
  function longDate(ms) { return fmt(ms, { weekday: 'long', month: 'long', day: 'numeric' }); }

  function groupDays(slots) {
    var days = [];
    var byKey = {};
    slots.forEach(function (s) {
      var key = dayKey(s.start);
      if (!byKey[key]) {
        byKey[key] = { key: key, first: s.start, slots: [] };
        days.push(byKey[key]);
      }
      byKey[key].slots.push(s);
    });
    return days;
  }

  var statusBox = $('ps-status');
  var statusText = $('ps-status-text');
  var spinner = $('ps-spinner');
  var retryBtn = $('ps-retry');
  var timesWrap = $('ps-times-wrap');
  var timesList = $('ps-times');
  var timesDate = $('ps-times-date');
  var calGrid = $('ps-cal-grid');
  var calBody = $('ps-cal-body');
  var calMonth = $('ps-cal-month');
  var calNote = $('ps-cal-note');
  var prevBtn = $('ps-month-prev');
  var nextBtn = $('ps-month-next');
  var confirmBtn = $('ps-confirm');
  var bookError = $('ps-book-error');
  var pickerEl = $('ps-picker');

  // The status replaces the times column only; the calendar stays put.
  function showStatus(kind, html) {
    statusBox.hidden = false;
    timesWrap.hidden = true;
    spinner.hidden = kind !== 'loading';
    retryBtn.hidden = kind !== 'error';
    statusText.innerHTML = html;
    pickerEl.setAttribute('aria-busy', kind === 'loading' ? 'true' : 'false');
  }

  function changeMonth(delta) {
    var next = picker.monthOffset + delta;
    if (next < 0 || next > MAX_MONTH_OFFSET) return;
    picker.monthOffset = next;
    picker.slot = null;
    picker.dayKey = null;
    loadAvailability();
  }
  prevBtn.addEventListener('click', function () { changeMonth(-1); });
  nextBtn.addEventListener('click', function () { changeMonth(1); });
  retryBtn.addEventListener('click', function () { loadAvailability(); });

  function emailLink() {
    return '<a href="mailto:' + HOST.email + '">' + HOST.email + '</a>';
  }

  var currentPick = null; // { v, kind: 'first'|'followup', lead | opportunity, rep, who?, guests? }

  function clientFirst() {
    if (!currentPick) return 'your client';
    var c = currentPick.kind === 'followup' ? currentPick.opportunity : currentPick.lead.client;
    return (c && (c.firstName || c.name)) || 'your client';
  }

  function escapeHtml(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  /* ---- Month calendar ----
     monthOffset 0 is the current month in the chosen zone (as HubSpot counts
     it). Weekday and length of a calendar date do not depend on the zone, so
     the grid itself is laid out in UTC; only "which month is now" and the
     day each slot falls on (dayKey) use the zone. */
  function shownMonth() {
    var parts = new Intl.DateTimeFormat('en-US', { timeZone: picker.tz, year: 'numeric', month: 'numeric' }).formatToParts(new Date());
    var y = 0, m = 0;
    for (var i = 0; i < parts.length; i++) {
      if (parts[i].type === 'year') y = Number(parts[i].value);
      if (parts[i].type === 'month') m = Number(parts[i].value);
    }
    var index = y * 12 + (m - 1) + picker.monthOffset;
    return { year: Math.floor(index / 12), month: (index % 12) + 1 }; // month 1..12
  }

  function utcLabel(y, m, d, opts) {
    var o = { timeZone: 'UTC' };
    for (var k in opts) if (Object.prototype.hasOwnProperty.call(opts, k)) o[k] = opts[k];
    return new Intl.DateTimeFormat('en-US', o).format(new Date(Date.UTC(y, m - 1, d)));
  }

  // Open days of the shown month, from every loaded offset: { key: day }.
  function daysForMonth(ym) {
    var prefix = ym.year + '-' + (ym.month < 10 ? '0' : '') + ym.month + '-';
    var seen = {};
    var slots = [];
    Object.keys(picker.loaded).forEach(function (off) {
      picker.loaded[off].forEach(function (s) {
        if (!seen[s.start]) { seen[s.start] = true; slots.push(s); }
      });
    });
    slots.sort(function (a, b) { return a.start - b.start; });
    var byKey = {};
    groupDays(slots).forEach(function (day) {
      if (day.key.indexOf(prefix) === 0) byKey[day.key] = day;
    });
    return byKey;
  }

  // Any loaded open day after the shown month (keeps the next arrow live
  // even if HubSpot's hasMore says otherwise).
  function hasLaterDays(ym) {
    var last = ym.year + '-' + (ym.month < 10 ? '0' : '') + ym.month + '-31';
    return Object.keys(picker.loaded).some(function (off) {
      return picker.loaded[off].some(function (s) { return dayKey(s.start) > last; });
    });
  }

  function renderCalendar(loading) {
    var ym = shownMonth();
    var open = loading ? {} : daysForMonth(ym);
    var monthName = utcLabel(ym.year, ym.month, 1, { month: 'long', year: 'numeric' });
    calMonth.textContent = monthName;
    calGrid.setAttribute('aria-label', monthName);
    prevBtn.disabled = picker.monthOffset <= 0;
    nextBtn.disabled = !(picker.monthOffset < MAX_MONTH_OFFSET && (picker.hasMore || hasLaterDays(ym)));

    var todayKey = dayKey(Date.now());
    var lead = new Date(Date.UTC(ym.year, ym.month - 1, 1)).getUTCDay();
    var length = new Date(Date.UTC(ym.year, ym.month, 0)).getUTCDate();
    calBody.innerHTML = '';
    var row = null;
    for (var cell = 0; cell < Math.ceil((lead + length) / 7) * 7; cell++) {
      if (cell % 7 === 0) { row = document.createElement('tr'); calBody.appendChild(row); }
      var td = document.createElement('td');
      row.appendChild(td);
      var d = cell - lead + 1;
      if (d < 1 || d > length) continue; // leading / trailing blank
      var key = ym.year + '-' + (ym.month < 10 ? '0' : '') + ym.month + '-' + (d < 10 ? '0' : '') + d;
      var day = open[key];
      var el;
      if (day) {
        el = document.createElement('button');
        el.type = 'button';
        el.setAttribute('data-day', key);
        el.setAttribute('aria-pressed', key === picker.dayKey ? 'true' : 'false');
        el.setAttribute('aria-label', utcLabel(ym.year, ym.month, d, { weekday: 'long', month: 'long', day: 'numeric' }) +
          ', ' + day.slots.length + (day.slots.length === 1 ? ' time' : ' times') + ' open');
        el.addEventListener('click', onDayClick);
        el.addEventListener('keydown', onDayKey);
      } else {
        el = document.createElement('span');
        el.setAttribute('aria-label', utcLabel(ym.year, ym.month, d, { weekday: 'long', month: 'long', day: 'numeric' }) + ', no open times');
      }
      el.className = 'ps-calday' + (key === todayKey ? ' is-today' : '');
      if (key === todayKey) el.setAttribute('aria-current', 'date');
      el.textContent = String(d);
      td.appendChild(el);
    }
    return open;
  }

  function onDayClick(e) {
    var key = e.currentTarget.getAttribute('data-day');
    if (!key || key === picker.dayKey) return;
    picker.dayKey = key;
    picker.slot = null;
    renderPicker();
    updateConfirm();
    var again = calBody.querySelector('button[data-day="' + key + '"]');
    if (again) again.focus();
  }

  // Arrow keys move between open days (left/right one day, up/down a week,
  // skipping closed days in that direction).
  function onDayKey(e) {
    var step = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[e.key];
    if (!step) return;
    e.preventDefault();
    var key = e.currentTarget.getAttribute('data-day');
    var d = Number(key.slice(8));
    var prefix = key.slice(0, 8);
    for (var n = d + step; n >= 1 && n <= 31; n += step) {
      var target = calBody.querySelector('button[data-day="' + prefix + (n < 10 ? '0' : '') + n + '"]');
      if (target) { target.focus(); return; }
    }
  }

  function loadAvailability() {
    var req = ++picker.req;
    picker.slot = null;
    updateConfirm();
    var offset = picker.monthOffset;
    renderCalendar(true);
    calNote.textContent = '';
    showStatus('loading', 'Loading Michael&rsquo;s calendar&hellip;');
    var url = AVAILABILITY_URL + '?timezone=' + encodeURIComponent(picker.tz) + '&monthOffset=' + offset +
      '&kind=' + (currentPick && currentPick.kind === 'followup' ? 'followup' : 'first');
    fetch(url, { headers: { Accept: 'application/json' }, cache: 'no-store' })
      .then(function (res) {
        return res.json().catch(function () { return null; }).then(function (data) {
          if (!res.ok || !data || !Array.isArray(data.slots)) throw new Error('availability ' + res.status);
          return data;
        });
      })
      .then(function (data) {
        if (req !== picker.req) return; // a newer request (zone or month change) won
        var now = Date.now();
        picker.slots = data.slots.filter(function (s) {
          return s && isNum(s.start) && isNum(s.end) && s.end > s.start && s.start > now + 60000;
        });
        picker.loaded[offset] = picker.slots;
        picker.hasMore = !!data.hasMore;
        // An empty month with more to come: move on once, automatically.
        if (!picker.slots.length && picker.hasMore && picker.monthOffset < MAX_MONTH_OFFSET && !picker.autoAdvanced) {
          picker.autoAdvanced = true;
          picker.monthOffset++;
          loadAvailability();
          return;
        }
        renderPicker();
      })
      .catch(function () {
        if (req !== picker.req) return;
        renderCalendar(true);
        showStatus('error', 'Couldn&rsquo;t load Michael&rsquo;s calendar. Try again, or write to Michael at ' + emailLink() + '.');
      });
  }

  function renderPicker() {
    var open = renderCalendar(false);
    var keys = Object.keys(open).sort();
    picker.days = keys.map(function (k) { return open[k]; });
    if (!keys.length) {
      var monthName = calMonth.textContent;
      calNote.textContent = 'No open days in ' + monthName + '.';
      showStatus('empty', 'No open times ' + (picker.monthOffset ? 'in ' + escapeHtml(monthName) : 'in the next few weeks') +
        '. ' + (!nextBtn.disabled ? 'Try the next month, or w' : 'W') + 'rite to Michael at ' + emailLink() +
        ' and he&rsquo;ll find a time for ' + escapeHtml(clientFirst()) + '.');
      return;
    }
    calNote.textContent = '';
    // Keep the chosen day if it is still open, else the first open day.
    if (!open[picker.dayKey]) {
      picker.dayKey = keys[0];
      renderCalendar(false);
    }
    statusBox.hidden = true;
    pickerEl.setAttribute('aria-busy', 'false');
    timesWrap.hidden = false;
    renderTimes();
  }

  function renderTimes() {
    var day = null;
    for (var i = 0; i < picker.days.length; i++) if (picker.days[i].key === picker.dayKey) day = picker.days[i];
    timesList.innerHTML = '';
    if (!day) return;
    timesDate.textContent = longDate(day.first) + ' \u00b7 ' + tzShortName(picker.tz, day.first);
    day.slots.forEach(function (s) {
      var li = document.createElement('li');
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'ps-time';
      b.textContent = timeLabel(s.start);
      b.setAttribute('aria-pressed', picker.slot && picker.slot.start === s.start ? 'true' : 'false');
      b.addEventListener('click', function () {
        picker.slot = s;
        var buttons = timesList.querySelectorAll('.ps-time');
        for (var k = 0; k < buttons.length; k++) buttons[k].setAttribute('aria-pressed', buttons[k] === b ? 'true' : 'false');
        bookError.hidden = true;
        updateConfirm();
        // On a phone the Confirm button sits below the times: bring it into view.
        try {
          var r = confirmBtn.getBoundingClientRect();
          if (r.bottom > window.innerHeight) confirmBtn.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
        } catch (e) {}
      });
      li.appendChild(b);
      timesList.appendChild(li);
    });
  }

  function slotLabel(ms) {
    return longDate(ms) + ' at ' + timeLabel(ms) + ' ' + tzShortName(picker.tz, ms);
  }

  var booking = false;

  function updateConfirm() {
    if (booking) return;
    if (picker.slot) {
      confirmBtn.disabled = false;
      confirmBtn.textContent = 'Confirm ' + slotLabel(picker.slot.start);
    } else {
      confirmBtn.disabled = true;
      confirmBtn.textContent = 'Choose a time';
    }
  }

  var schedulerViewed = false;

  function startPicker(ctx, moveFocus) {
    currentPick = ctx;
    if (ctx.rep && !rep) rep = ctx.rep;
    storageSet(PICK_KEY, ctx);
    var follow = ctx.kind === 'followup';
    var first = clientFirst();
    setText('[data-client="first"]', first);
    $('ps-pick-eyebrow').textContent = follow ? 'Follow-up meeting' : 'First meeting';
    var title = $('ps-pick-title');
    title.textContent = '';
    title.appendChild(document.createTextNode(follow ? 'Book a follow-up with Michael about ' : 'Pick a time on Michael\u2019s calendar for '));
    var span = document.createElement('span');
    span.setAttribute('data-client', 'first');
    span.textContent = first;
    title.appendChild(span);

    who = { client: true, rep: true };
    if (ctx.who) { who.client = ctx.who.client !== false; who.rep = ctx.who.rep !== false; }
    renderPeople(ctx);
    guestsEl.innerHTML = '';
    (ctx.guests || []).slice(0, MAX_GUESTS).forEach(function (g) { guestRow(g); });
    updateAddGuest();

    bookError.hidden = true;
    if (!tzSelect.options.length) buildTzSelect();
    showState('pick');
    if (moveFocus) focusHeading('ps-pick-title');
    if (!schedulerViewed) {
      schedulerViewed = true;
      track('partner_scheduler_view', { kind: ctx.kind });
    }
    picker.monthOffset = 0;
    picker.autoAdvanced = false;
    picker.loaded = {};
    picker.slot = null;
    picker.dayKey = null;
    loadAvailability();
  }

  $('ps-back').addEventListener('click', function () {
    if (currentPick && currentPick.kind === 'first' && currentPick.lead) fillForm(currentPick.lead);
    var wasFollowup = currentPick && currentPick.kind === 'followup';
    currentPick = null;
    storageRemove(PICK_KEY);
    showChoose(true);
    if (wasFollowup) selectTab('existing'); else if (opportunities.length) selectTab('new');
  });

  function showBookError(html) {
    bookError.innerHTML = html;
    bookError.hidden = false;
  }

  confirmBtn.addEventListener('click', function () {
    if (!picker.slot || !currentPick || booking) return;
    if (viewAs) { showBookError('View only: you’re viewing this page as ' + escapeHtml(rep ? rep.email : '') + ', so nothing is booked.'); return; }
    var ctx = currentPick;
    var follow = ctx.kind === 'followup';
    if (follow && !who.client && !who.rep) {
      var pe = $('ps-people-error');
      pe.textContent = 'Include your client, yourself, or both.';
      pe.hidden = false;
      try { $('ps-person-client').focus(); } catch (e) {}
      return;
    }
    var g = readGuests();
    if (!g.ok) { try { g.firstBad.focus(); } catch (e) {} return; }
    var slot = picker.slot;
    booking = true;
    bookError.hidden = true;
    confirmBtn.disabled = true;
    confirmBtn.textContent = 'Booking\u2026';

    var body;
    if (follow) {
      body = { kind: 'followup', startTime: slot.start, timezone: picker.tz, opportunityId: ctx.opportunity.id,
        includeClient: !!who.client, includeRep: !!who.rep, guests: g.guests };
    } else {
      var c = ctx.lead.client;
      body = { kind: 'first', startTime: slot.start, timezone: picker.tz,
        client: { firstName: c.firstName, lastName: c.lastName, email: c.email }, ebitdaBand: c.ebitdaBand,
        ebitdaExact: isNum(c.ebitdaExact) ? c.ebitdaExact : undefined, guests: g.guests };
      if (c.phone) body.client.phone = c.phone; // optional; omitted when blank
    }

    fetch(BOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body)
    }).then(function (res) {
      return res.json().catch(function () { return null; }).then(function (data) {
        return { status: res.status, ok: res.ok, data: data };
      });
    }).then(function (r) {
      booking = false;
      if (r.ok && r.data && r.data.ok) {
        onBooked(slot, r.data, ctx);
        return;
      }
      var code = r.data && r.data.error;
      track('partner_meeting_book_failed', { reason: code || String(r.status), kind: ctx.kind });
      if (r.status === 401) {
        showBookError('Your session has ended. <button type="button" class="ps-linkbtn" id="ps-reauth">Enter your email again</button>; your client\u2019s details are kept.');
        var re = $('ps-reauth');
        if (re) re.addEventListener('click', function () { showEmail(rep ? rep.email : ''); });
        updateConfirm();
      } else if (code === 'existing_opportunity') {
        showBookError('This client already has a meeting with Michael. Go back and choose them under \u201cYour clients\u201d, or write to Michael at ' + emailLink() + '.');
        updateConfirm();
      } else if (code === 'not_eligible' || code === 'not_found') {
        showBookError('This client can\u2019t be booked for a follow-up from here right now. Write to Michael at ' + emailLink() + ' and he\u2019ll set it up.');
        updateConfirm();
      } else if (code === 'not_configured') {
        showBookError('Booking ' + (ctx.kind === 'followup' ? 'follow-ups' : 'calls') + ' from this page isn\u2019t set up yet. Write to Michael at ' + emailLink() + ' and he\u2019ll set it up.');
        updateConfirm();
      } else if (r.status === 409 || code === 'slot_unavailable') {
        showBookError('That time was just taken. Here are Michael&rsquo;s latest open times; pick another.');
        loadAvailability();
      } else if (r.status === 504 || code === 'upstream_timeout') {
        showBookError('We couldn&rsquo;t confirm the booking in time. Before trying again, check your inbox for an invitation from ' + emailLink() + '.');
        updateConfirm();
      } else {
        showBookError('That booking didn&rsquo;t go through. Try another time, or write to Michael at ' + emailLink() + ' and he&rsquo;ll set it up.');
        updateConfirm();
      }
    }).catch(function () {
      booking = false;
      track('partner_meeting_book_failed', { reason: 'network', kind: ctx.kind });
      showBookError('We couldn&rsquo;t reach the scheduler. Check your connection and try again, or write to Michael at ' + emailLink() + '.');
      updateConfirm();
    });
  });

  function onBooked(slot, data, ctx) {
    var start = isNum(data.start) ? data.start : slot.start;
    var end = isNum(data.end) && data.end > start ? data.end : start + MINUTES * 60000;
    var follow = ctx.kind === 'followup';
    var c = follow ? ctx.opportunity : ctx.lead.client;
    var record = {
      v: STORE_VERSION,
      kind: ctx.kind,
      start: start,
      end: end,
      minutes: Math.round((end - start) / 60000) || MINUTES,
      tz: picker.tz,
      meetingTitle: str(data.meetingTitle, 200) || (follow ? FOLLOWUP_TITLE : MEETING_TITLE),
      attendees: Array.isArray(data.attendees) ? data.attendees.slice(0, 20) : [],
      client: { firstName: c.firstName || c.name || '', email: c.email || '' },
      clientIncluded: !follow || !!who.client,
      partner: { name: repName(), email: rep ? rep.email : '' },
      bookedAt: Date.now()
    };
    var leadDays = Math.max(0, Math.round((start - Date.now()) / 86400000));
    track('partner_meeting_booked', { lead_days: leadDays, kind: ctx.kind, guests: Math.max(0, record.attendees.length - 3), ebitda_band: follow ? '' : ctx.lead.client.ebitdaBand });
    storageSet(BOOKING_KEY, record);
    storageRemove(PICK_KEY);
    currentPick = null;
    renderConfirmation(record, true);
  }

  /* ------------------------------------------------------------------
     State 3: confirmation
     ------------------------------------------------------------------ */
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function utcStamp(ms) {
    var d = new Date(ms);
    return d.getUTCFullYear() + pad(d.getUTCMonth() + 1) + pad(d.getUTCDate()) + 'T' +
      pad(d.getUTCHours()) + pad(d.getUTCMinutes()) + pad(d.getUTCSeconds()) + 'Z';
  }
  function isoNoMs(ms) { return new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z'); }

  var confirmedTitle = MEETING_TITLE;
  function eventTitle() { return confirmedTitle || ('Call with ' + HOST.name); }
  function eventDetails() { return 'Zoom link is in the invitation from ' + HOST.email + '.'; }

  function googleUrl(b) {
    return 'https://calendar.google.com/calendar/render?action=TEMPLATE' +
      '&text=' + encodeURIComponent(eventTitle()).replace(/%20/g, '+') +
      '&dates=' + utcStamp(b.start) + '/' + utcStamp(b.end) +
      '&details=' + encodeURIComponent(eventDetails());
  }
  function outlookUrl(b) {
    return 'https://outlook.office.com/calendar/0/deeplink/compose?path=/calendar/action/compose&rru=addevent' +
      '&subject=' + encodeURIComponent(eventTitle()) +
      '&startdt=' + encodeURIComponent(isoNoMs(b.start)) +
      '&enddt=' + encodeURIComponent(isoNoMs(b.end)) +
      '&body=' + encodeURIComponent(eventDetails());
  }
  function icsText(s) {
    return String(s).replace(/\\/g, '\\\\').replace(/;/g, '\\;').replace(/,/g, '\\,').replace(/\r?\n/g, '\\n');
  }
  function icsBody(b) {
    return [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//IBO Advisors//Partner Schedule//EN',
      'CALSCALE:GREGORIAN',
      'METHOD:PUBLISH',
      'BEGIN:VEVENT',
      'UID:' + utcStamp(b.start) + '-' + Math.random().toString(36).slice(2, 10) + '@iboadvisors.com',
      'DTSTAMP:' + utcStamp(Date.now()),
      'DTSTART:' + utcStamp(b.start),
      'DTEND:' + utcStamp(b.end),
      'SUMMARY:' + icsText(eventTitle()),
      'DESCRIPTION:' + icsText('Zoom link is in the invitation from ' + HOST.email),
      'END:VEVENT',
      'END:VCALENDAR',
      ''
    ].join('\r\n');
  }

  var icsUrl = null;
  function wireCalendarLinks(b) {
    var google = $('ps-cal-google');
    var outlook = $('ps-cal-outlook');
    var ics = $('ps-cal-ics');
    if (!(isNum(b.start) && isNum(b.end) && b.end > b.start)) {
      $('ps-cal').hidden = true;
      $('ps-cal-caption').hidden = true;
      return;
    }
    try {
      google.href = googleUrl(b);
      outlook.href = outlookUrl(b);
      if (icsUrl && window.URL && URL.revokeObjectURL) URL.revokeObjectURL(icsUrl);
      icsUrl = URL.createObjectURL(new Blob([icsBody(b)], { type: 'text/calendar;charset=utf-8' }));
      ics.href = icsUrl;
    } catch (e) {}
    [google, outlook, ics].forEach(function (a) {
      if (!a || a.getAttribute('data-wired')) return;
      a.setAttribute('data-wired', '1');
      a.addEventListener('click', function () {
        track('calendar_fallback_click', { provider: a.getAttribute('data-provider') || '', page: 'partnerschedule' });
      });
    });
  }

  var COUNT_WORDS = { 1: 'One', 2: 'Two', 3: 'Three' };
  function updateStepsHeading() {
    var steps = document.querySelectorAll('#ps-steps-card .ps-step');
    var total = 0;
    var last = null;
    for (var i = 0; i < steps.length; i++) {
      steps[i].classList.remove('is-last');
      if (steps[i].hidden) continue;
      total++;
      last = steps[i];
    }
    if (last) last.classList.add('is-last');
    if (total) $('ps-steps-title').textContent = (COUNT_WORDS[total] || String(total)) + ' small ' + (total === 1 ? 'thing' : 'things') + ' before the call';
  }

  /* Optional note to Michael. Posts to the "Pre-call note" form against the
     CLIENT's contact (that is who the meeting is with), prefixed with who
     wrote it; pre_call_note_host routes it to Michael. Never shown to the
     client. */
  var noteBooking = null;
  function wireNote(b) {
    var card = $('ps-note');
    var canSend = !!PRECALL_NOTE_FORM_GUID && !!tracking && typeof tracking.submitForm === 'function' &&
      !!(b.client && EMAIL_RE.test(b.client.email || ''));
    card.hidden = !canSend;
    noteBooking = b;
    if (!canSend || card.getAttribute('data-wired')) return;
    card.setAttribute('data-wired', '1');

    var noteForm = $('ps-note-form');
    var text = $('ps-note-text');
    var submit = $('ps-note-submit');
    var errorEl = $('ps-note-error');
    var sentEl = $('ps-note-sent');
    function showError(msg) { errorEl.textContent = msg; errorEl.hidden = false; }

    noteForm.addEventListener('submit', function (e) {
      e.preventDefault();
      errorEl.hidden = true;
      var note = String(text.value || '').trim().slice(0, 1000);
      if (!note) { showError('Write a note first, or skip this step.'); text.focus(); return; }
      var bk = noteBooking;
      var partner = bk.partner || {};
      var prefix = (bk.kind === 'followup' ? 'Follow-up note' : 'Note') + ' from referring partner ' + (partner.name || 'unknown') + ' (' + (partner.email || 'no email') + '): ';
      submit.disabled = true;
      submit.textContent = 'Sending\u2026';
      var sending;
      try {
        sending = tracking.submitForm(HUBSPOT_PORTAL_ID, PRECALL_NOTE_FORM_GUID, [
          { name: 'email', value: bk.client.email },
          { name: 'pre_call_note', value: prefix + note },
          { name: 'pre_call_note_host', value: HOST.email }
        ], { context: clientContext() });
      } catch (err) {
        sending = Promise.reject(err);
      }
      sending.then(function () {
        noteForm.hidden = true;
        sentEl.hidden = false;
        track('partner_precall_note_sent', { length: note.length });
      }).catch(function () {
        showError('Couldn\u2019t send. Email Michael directly at ' + HOST.email + '.');
        submit.disabled = false;
        submit.textContent = 'Send to Michael';
      });
    });
  }

  var ROLE_LABEL = { host: 'Host', client: 'Client', rep: 'Referring partner (you)', guest: 'Guest' };

  function renderAttending(b) {
    var list = $('ps-attending');
    list.innerHTML = '';
    var people = Array.isArray(b.attendees) && b.attendees.length ? b.attendees
      : [{ role: 'host', name: HOST.name, email: HOST.email }, { role: 'client', name: b.client && b.client.firstName, email: b.client && b.client.email },
        { role: 'rep', name: b.partner && b.partner.name, email: b.partner && b.partner.email }];
    people.forEach(function (p) {
      if (!p || !p.email) return;
      var li = document.createElement('li');
      var role = document.createElement('span');
      role.className = 'ps-attending__role';
      role.textContent = ROLE_LABEL[p.role] || 'Guest';
      var name = document.createElement('span');
      name.className = 'ps-attending__name';
      name.textContent = str(p.name, 200) || str(p.email, 254);
      li.appendChild(role);
      li.appendChild(name);
      if (str(p.name, 200)) {
        var em = document.createElement('span');
        em.className = 'ps-attending__email';
        em.textContent = str(p.email, 254);
        li.appendChild(em);
      }
      list.appendChild(li);
    });
  }

  function renderConfirmation(b, moveFocus) {
    var tz = validTimeZone(b.tz) ? b.tz : detectedTimeZone();
    var follow = b.kind === 'followup';
    var first = str(b.client && b.client.firstName, 100) || 'Your client';
    setText('[data-client="first"]', first);
    confirmedTitle = str(b.meetingTitle, 200) || (follow ? FOLLOWUP_TITLE : MEETING_TITLE);
    setText('[data-meeting-title]', confirmedTitle);
    $('ps-confirmed-eyebrow').textContent = follow ? 'Follow-up confirmed' : 'Your client\u2019s call is confirmed';
    var heading = $('ps-confirmed-title');
    heading.textContent = follow
      ? (b.clientIncluded === false ? 'Your follow-up with Michael about ' + first + ' is booked.' : 'Your follow-up with ' + first + ' and Michael is booked.')
      : first + ' is booked with Michael Chasen.';
    $('ps-cover').hidden = follow;
    renderAttending(b);

    try {
      var d = new Date(b.start);
      if (!isNum(b.start) || isNaN(d.getTime())) throw new Error('no time');
      var opt = function (o) { o.timeZone = tz; return o; };
      var date = new Intl.DateTimeFormat('en-US', opt({ weekday: 'long', month: 'long', day: 'numeric' })).format(d);
      var time = new Intl.DateTimeFormat('en-US', opt({ hour: 'numeric', minute: '2-digit', timeZoneName: 'short' })).format(d);
      var month = new Intl.DateTimeFormat('en-US', opt({ month: 'short' })).format(d).replace(/\.$/, '').toUpperCase();
      var day = new Intl.DateTimeFormat('en-US', opt({ day: 'numeric' })).format(d);
      $('ps-when-month').textContent = month;
      $('ps-when-day').textContent = day;
      $('ps-when-tile').hidden = false;
      $('ps-when-date').textContent = date;
      $('ps-when-time').textContent = time;
      $('ps-when-time').hidden = false;
      $('ps-when-sep').hidden = false;
      $('ps-when-label').textContent = (follow ? 'Follow-up' : 'First meeting') + ' \u00b7 ' + tzName(tz);
      var bookedEl = $('ps-booked-when');
      bookedEl.textContent = date + ' at ';
      var t = document.createElement('span');
      t.className = 'ps-nowrap';
      t.textContent = time + '.';
      bookedEl.appendChild(t);
    } catch (e) {
      $('ps-when-tile').hidden = true;
      $('ps-when-date').textContent = 'The time is in the invitation.';
      $('ps-when-time').hidden = true;
      $('ps-when-sep').hidden = true;
      $('ps-booked-when').textContent = 'The time is in the invitation.';
    }

    try { wireCalendarLinks(b); } catch (e) {}
    try { wireNote(b); } catch (e) {}
    try { updateStepsHeading(); } catch (e) {}

    var img = $('ps-host-img');
    if (img) img.onerror = function () {
      var pic = $('ps-host-picture');
      if (pic) pic.hidden = true;
      $('ps-pair').classList.add('ps-pair--solo');
    };

    showState('confirmed');
    if (moveFocus) focusHeading('ps-confirmed-title');
  }

  function tzName(tz) {
    for (var i = 0; i < TIME_ZONES.length; i++) if (TIME_ZONES[i][0] === tz) return TIME_ZONES[i][1].replace(/\s*\(.*\)$/, '');
    return tz.replace(/_/g, ' ');
  }

  // Back to "Who is the meeting for?" with the session kept (the list is
  // re-read, so the client just booked shows with its new meeting).
  $('ps-another').addEventListener('click', function () {
    storageRemove(BOOKING_KEY);
    storageRemove(PICK_KEY);
    try { form.reset(); applyEbitda({ status: 'empty', index: -1 }); updateRevenueHint(); } catch (e) {}
    resume();
  });

  /* ------------------------------------------------------------------
     Start
     ------------------------------------------------------------------ */
  function loadBooking() {
    var b = versioned(storageGet(BOOKING_KEY));
    if (!b) { storageRemove(BOOKING_KEY); return null; }
    // A tab left open long after the call offers the start again.
    if (isNum(b.end) && b.end < Date.now() - 12 * 3600000) { storageRemove(BOOKING_KEY); return null; }
    return b;
  }

  // A live session (cookie) goes straight to the choice, or back into the
  // picker after a reload; otherwise the email step.
  function resume() {
    var pick = versioned(storageGet(PICK_KEY));
    showState('email');
    STATES.email.setAttribute('aria-busy', 'true');
    return api(SESSION_URL, 'GET').then(function (r) {
      STATES.email.removeAttribute('aria-busy');
      if (!(r.ok && r.data.status === 'signed_in')) { storageRemove(PICK_KEY); showEmail(''); return; }
      rep = r.data.rep;
      viewAs = r.data.viewAs === true;
      showViewAsBar();
      opportunities = Array.isArray(r.data.opportunities) ? r.data.opportunities : [];
      if (validPick(pick) && pick.rep.email === String(rep.email || '').toLowerCase()) {
        if (pick.kind === 'first') fillForm(pick.lead);
        showChoose(false);
        startPicker(pick, false);
      } else {
        storageRemove(PICK_KEY);
        showChoose(true);
      }
    }).catch(function () {
      STATES.email.removeAttribute('aria-busy');
      showEmail('');
    });
  }

  ['ibo_partner_lead'].forEach(storageRemove); // pre-sign-in shape
  var storedBooking = loadBooking();
  if (storedBooking) renderConfirmation(storedBooking, false);
  else resume();
})();

/* ==========================================================================
   Mobile navigation toggle (same as /book/book.js; this page does not load
   modal.js, which also fires conversions on timers). The ☰ button opens a
   dropdown with the nav links plus the Learn More CTA (moved into the links
   container while open, restored on close), keeps aria-expanded in step,
   and closes on a link tap, Escape, or a resize back to the desktop bar.
   ========================================================================== */
(function () {
  'use strict';
  var nav = document.querySelector('.site-header .nav');
  if (!nav) return;
  var toggle = nav.querySelector('.nav-toggle');
  var links = nav.querySelector('.nav__links');
  var cta = nav.querySelector('.nav__cta');
  if (!toggle || !links) return;

  if (!links.id) links.id = 'primary-nav';
  toggle.setAttribute('aria-controls', links.id);
  toggle.setAttribute('aria-expanded', 'false');

  function isOpen() { return nav.classList.contains('nav-open'); }

  function open() {
    if (cta) links.appendChild(cta);
    nav.classList.add('nav-open');
    toggle.setAttribute('aria-expanded', 'true');
    toggle.setAttribute('aria-label', 'Close menu');
  }

  function close() {
    if (cta && cta.parentElement === links) nav.insertBefore(cta, toggle);
    nav.classList.remove('nav-open');
    toggle.setAttribute('aria-expanded', 'false');
    toggle.setAttribute('aria-label', 'Open menu');
  }

  toggle.addEventListener('click', function () {
    if (isOpen()) close(); else open();
  });

  links.addEventListener('click', function (e) {
    if (e.target.closest('a')) close();
  });

  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && isOpen()) close();
  });

  window.addEventListener('resize', function () {
    if (window.innerWidth > 960 && isOpen()) close();
  });
})();
