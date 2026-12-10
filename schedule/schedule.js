/* ==========================================================================
   /schedule - the link Michael sends for second and later meetings.

   The Learn More flow without the qualifying questions: full name, email and
   an optional phone number, then /book with src=schedule and route=direct.
   route=direct makes /book (and /api/availability, /api/book) book Michael's
   follow-up scheduling page and skip the EBITDA question; /api/book then
   flags the contact ibo_booked_via_schedule so list 322 keeps them out of
   nurture email.

   Nothing is submitted to HubSpot from this page. These are existing
   contacts: a Learn More form submission would re-run the workflows that
   enrol on it (W2 enrols on every submission when the contact's stored band
   is $3M+), and the booking already updates the contact. No Google Ads
   conversion fires either: these visitors come from Michael, not from ads.
   ========================================================================== */
(function () {
  'use strict';
  var BOOK_PATH = '/book';
  var EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  var form = document.getElementById('sc-form');
  var submitBtn = document.getElementById('sc-submit');
  var errorEl = document.getElementById('sc-form-error');
  if (!form) return;

  // tracking.js normally provides these; the page still works without it.
  var T = window.iboTracking || {};
  var splitName = T.splitName || function (n) {
    var p = String(n).trim().split(/\s+/);
    return { first: p[0] || '', last: p.slice(1).join(' ') };
  };
  var withUtms = T.withUtms || function (u) { return u; };

  function track(name, params) {
    if (typeof window.gtag === 'function') window.gtag('event', name, params || {});
  }
  function showError(msg) { errorEl.textContent = msg; errorEl.hidden = false; }
  function hideError() { errorEl.hidden = true; errorEl.textContent = ''; }

  // Prefill from the URL, so Michael can send a personalised link
  // (/schedule?firstName=&lastName=&email=&phone=).
  try {
    var qs = new URLSearchParams(window.location.search);
    var preName = [qs.get('firstName'), qs.get('lastName')].filter(Boolean).join(' ').trim();
    if (preName) document.getElementById('sc-fullName').value = preName.slice(0, 200);
    if (qs.get('email')) document.getElementById('sc-email').value = String(qs.get('email')).slice(0, 254);
    if (qs.get('phone')) document.getElementById('sc-cellNumber').value = String(qs.get('phone')).slice(0, 30);
  } catch (e) {}

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    hideError();

    var fullName = document.getElementById('sc-fullName').value.trim();
    var email = document.getElementById('sc-email').value.trim();
    var cellNumber = document.getElementById('sc-cellNumber').value.trim();

    if (!fullName || !email) {
      showError('Please fill in every required field to continue.');
      return;
    }
    if (!EMAIL_RE.test(email)) {
      showError('Please enter a valid email address.');
      return;
    }

    var split = splitName(fullName);
    var firstName = split.first || fullName;
    var lastName = split.last;

    submitBtn.disabled = true;
    submitBtn.textContent = 'One moment…';
    track('schedule_submit', {});

    var url = withUtms(new URL(BOOK_PATH, window.location.origin));
    url.searchParams.set('firstName', firstName);
    url.searchParams.set('lastName', lastName);
    url.searchParams.set('email', email);
    url.searchParams.set('src', 'schedule');
    url.searchParams.set('route', 'direct');
    if (cellNumber) url.searchParams.set('phone', cellNumber);
    window.location.href = url.toString();
  });
})();
