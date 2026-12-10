# IBO Advisors — Marketing Site

Static marketing site for IBO Advisors ("A Private Equity outcome without the Private Equity."), migrated from HubSpot to a GitHub / Supabase / Vercel stack.

## Structure

This is a static HTML/CSS site — no build step required. The only server code is the Vercel serverless functions in `api/`, sharing `api/_scheduler.js` (not a route: the leading underscore keeps Vercel from deploying it): `partner-session.js` (rep sign-in: email, a 6-digit code for returning reps, a 30-day cookie; helpers in `api/_partner.js`), `partner-availability.js` and `partner-book.js` back `/partnerschedule` (first meetings on Michael's personal link, follow-ups on his follow-up page, rep and extra attendees as guests; see CLAUDE.md); `availability.js` (GET `/api/availability`) and `book.js` (POST `/api/book`) back the public booking page `/book`, offering only :00/:30 starts and routing by EBITDA band (`$10M - $20M` and `$20M+` book Michael's own link, everything else the Michael/Darren round robin). They need `IBO_HUBSPOT_SERVICE_KEY` (HubSpot service key with `scheduler.meetings.meeting-link.read`) in the Vercel project. Optional: the `crm.objects.contacts.read` scope lets `/api/book` route a known contact on the EBITDA band stored in HubSpot (without it, it routes on the band the page sends); `IBO_BOOK_SLUG_MICHAEL` and `IBO_BOOK_SLUG_TEAM` override the two `/book` scheduling-page slugs (defaults `michael-chasen/ibo-discussion` and `michael-chasen/discussing-the-ibo`), e.g. to point a preview deployment at test pages. `npm run test:scheduler` runs their unit tests (fake HubSpot, no network); `npm run test:partner` and `npm run test:partner-ui` cover the /partnerschedule rep flow. /partnerschedule also needs `PARTNER_SESSION_SECRET` (any long random string) and `RESEND_API_KEY` (the sign-in code email; the dashboard's Resend key), and optionally `IBO_PARTNER_FOLLOWUP_SLUG`. `IBO_BLACKOUT` (default closes 11-16 Dec, 19 Dec - 3 Jan and, until 4 Jan 2027, 16 Jan onward; `YYYY-MM-DD/YYYY-MM-DD` ranges, an optional `@YYYY-MM-DD` ends a cap; `none` to disable) blocks date ranges on all four endpoints; `npm run test:blackout` covers it.

**Error reporting and alerts.** Lead-form failures (HubSpot rejects or can't be reached), `/book` failures and uncaught errors in our own scripts are posted by `tracking.js` (`iboTracking.reportError`) to `POST /api/client-error`, which logs `[client-error]` and alerts via `api/_alert.js`; `/api/book` alerts on its own upstream failures. Set `IBO_ALERT_WEBHOOK_URL` (a Slack incoming webhook) in the Vercel project to receive the alerts; without it they only appear in Runtime Logs as `[alert]`. Identical alerts are throttled to one per 10 minutes per instance, and reports carry field names, never values. `npm run test:errors` covers it.

**Cell phone at booking and the booking funnel.** While `IBO_REQUIRE_PHONE` is on (`1`/`true`/`on` in the Vercel project; a redeploy applies a change), `/book` asks for a cell number after Confirm unless the Learn More form already gave a valid one, and `/api/book` refuses a booking without one (400 `missing_phone`). The number answers the scheduling page's phone question, so HubSpot stores it as Mobile Phone Number; a page without a phone question cannot store it (`/api/book` alerts). `/partnerschedule` is not affected. The page's funnel events (`confirm_clicked`, `phone_step_shown`, `phone_submitted`, `booking_failed`) go to `POST /api/book-event`, and `/api/book` adds `booked`; both forward server-to-server to the dashboard (`BOOKING_EVENTS_URL`, default the dashboard's `/dashboard/api/booking-events`, with `BOOKING_EVENT_SECRET`, the same value as on the dashboard project; unset = events are dropped). The dashboard's **Booking funnel** page counts daily abandons at the cell step and lists who abandoned. `npm run test:phone` (API, fake HubSpot) and `npm run test:book-ui` (the page in headless Chromium, APIs mocked) cover it.

**Daily synthetic booking.** `.github/workflows/synthetic-booking.yml` runs `scripts/synthetic-booking.mjs` every morning: one booking through the Learn More form and `/book` (alternating Michael's link and the round robin; every third day the cell is given on the form) and one through `/partnerschedule`, with `greg+synthetic-<flow>-<run>@iboadvisors.com` identities and every ad/analytics host blocked. It then calls the dashboard's `/dashboard/api/synthetic/cleanup`, which deletes the HubSpot contacts and meetings, the Google Calendar event and the dashboard rows, and fails the job if a booking fails or anything is left; a failure sends Greg a high-priority Pushover alert on his phone. `DRY_RUN=1 node scripts/synthetic-booking.mjs` checks the live pages without creating anything. Actions secrets: `SYNTHETIC_CLEANUP_SECRET`, `PUSHOVER_TOKEN`, `PUSHOVER_USER`; "Run workflow" with *test alert* checks the phone alert without booking.

- `index.html` — single-page site (hero, mechanism, track record, team, contact/experts sections)
- `book/` — the on-site booking page `/book` (noindex): our own month-grid picker over `/api/availability` and `/api/book` (:00/:30 starts, routed by EBITDA band to Michael's link or the Michael/Darren round robin), asking inline only for details the hand-off did not carry, then an IBO-styled confirmation with the booked host, the optional pre-call note, and a post of the meeting attribution to HubSpot
- `schedule/` — orphan page `/schedule` (noindex) Michael sends for second and later meetings: name, email and optional phone, then `/book` with `route=direct`, which books Michael's follow-up scheduling page without the EBITDA question and flags the contact for nurture suppression (see CLAUDE.md)
- `partnerschedule/` — orphan page for referral partner reps: first meetings for new clients and follow-ups for existing ones on Michael's calendar (see CLAUDE.md)
- `style.css`, `base.css` — styling
- `assets/` — images (hero art, founder portrait, industry icons)

This is the **dusk** hero variant. A **misty** hero variant exists as an alternate preview and can be added as a branch/second deploy if needed.

## Deploying on Vercel

No build command or output directory is needed — Vercel will serve the static files directly (`vercel.json` sets clean URLs). Import this repo into a new Vercel project and it will deploy as-is.

## SEO tooling

No dependencies - Node 18+ only. Strategy and the daily job's rules live in `seo/`.

```
npm run seo:sitemap     # regenerate sitemap.xml with real <lastmod> from the pages on disk
npm run seo:jsonld      # insert/refresh JSON-LD structured data on every indexable page
npm run seo:audit       # on-page audit (titles, descriptions, canonicals, links, word counts)
npm run seo:check       # CI form of the above - fails if derived files are stale or the audit has errors
npm run seo:new-post -- --slug <slug> --title "..." --description "..." --image <asset>   # scaffold a post
npm run gsc:submit      # (re)submit the sitemap to Search Console   (needs GSC_ACCESS_TOKEN or GSC_SERVICE_ACCOUNT_JSON)
npm run gsc:pull        # trailing 28d vs prior 28d -> seo/data/gsc-latest.json
npm run gsc:inspect     # URL Inspection for every sitemap URL -> seo/data/gsc-coverage.json
npm run ahrefs:pull     # Ahrefs metrics/keywords/backlinks -> seo/data/ahrefs-latest.json (needs AHREFS_API_KEY)
```

`.github/workflows/seo-daily.yml` runs the pulls, then Claude Code (per `seo/DAILY_PROMPT.md`), and opens a PR for review. `.github/workflows/seo-on-merge.yml` re-submits the sitemap after a merge deploys. After adding or editing any page by hand, run `npm run seo:jsonld && npm run seo:sitemap` before committing.

## Supabase

An active Supabase project (`gregdavies-star's Project`, org `IBOAdvisors`) is provisioned and ready to back future dynamic features (contact form submissions, CRM sync, blog content, etc.). No frontend code currently calls Supabase — this site is fully static today. Wire up `NEXT_PUBLIC_SUPABASE_URL` / anon key (or plain fetch calls) when a form or dynamic feature is added.
