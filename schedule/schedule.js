/* ==========================================================================
   /schedule - Learn More flow without the qualifying questions.

   Asks for name, email and an optional phone number, submits them to the
   Learn More HubSpot form (the same form the /meet modal uses, without role,
   EBITDA band or ibo_qualified), then sends the visitor to /book with
   src=schedule and route=direct. route=direct makes /book (and
   /api/availability, /api/book) book Michael Chasen's own link and skip the
   EBITDA question. No Google Ads lead conversion fires here: these visitors
   come from Michael's own emails, not from ads.
   ========================================================================== */
(function () {
  'use strict';
  var HUBSPOT_PORTAL_ID = '245308986';
  var HUBSPOT_FORM_GUID = 'ec6307ff-aa5a-4e75-b423-11846eab6ad7';
  var BOOK_PATH = '/book';
  var EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

  var form = document.getElementById('sc-form');
  var submitBtn = document.getElementById('sc-submit');
  var errorEl = document.getElementById('sc-form-error');
  if (!form) return;

  // tracking.js normally provides this; never let its failure cost a lead.
  var T = window.iboTracking || {
    splitName: function (n) {
      var p = String(n).trim().split(/\s+/);
      return { first: p[0] || '', last: p.slice(1).join(' ') };
    },
    withUtms: function (u) { return u; },
    submitForm: function (portalId, guid, fields) {
      return fetch('https://api.hsforms.com/submissions/v3/integration/submit/' + portalId + '/' + guid, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fields: fields, context: { pageUri: window.location.href, pageName: document.title } })
      }).then(function (res) { if (!res.ok) throw new Error('Submission failed'); });
    }
  };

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

    var split = T.splitName(fullName);
    var firstName = split.first || fullName;
    var lastName = split.last;

    submitBtn.disabled = true;
    submitBtn.textContent = 'One moment…';

    var fields = [
      { name: 'firstname', value: firstName },
      { name: 'lastname', value: lastName },
      { name: 'email', value: email }
    ];
    // Phone only when given, so a blank never overwrites a stored number.
    if (cellNumber) fields.push({ name: 'phone', value: cellNumber });

    T.submitForm(HUBSPOT_PORTAL_ID, HUBSPOT_FORM_GUID, fields)
      .then(function () {
        track('schedule_submit', {});
        var url = T.withUtms(new URL(BOOK_PATH, window.location.origin));
        url.searchParams.set('firstName', firstName);
        url.searchParams.set('lastName', lastName);
        url.searchParams.set('email', email);
        url.searchParams.set('src', 'schedule');
        url.searchParams.set('route', 'direct');
        if (cellNumber) url.searchParams.set('phone', cellNumber);
        window.location.href = url.toString();
      })
      .catch(function (err) {
        showError(err && err.network
          ? 'We couldn’t reach our form service. If you use an ad blocker, VPN or strict firewall, try turning it off, or email michael@iboadvisors.com.'
          : 'Something went wrong submitting your details. Please try again, or email michael@iboadvisors.com.');
        submitBtn.disabled = false;
        submitBtn.textContent = 'Next';
      });
  });
})();
