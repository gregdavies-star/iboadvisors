# Repair: four /partnerschedule referrals merged into one HubSpot contact

Status: **done 7 Dec 2026** (Greg's go-ahead; G Mason's owner is Gregory Jemal). Result:

| Contact | Email | Company | Meetings |
| --- | --- | --- | --- |
| [601372378838](https://app.hubspot.com/contacts/245308986/record/0-1/601372378838) Paul Cooper | pcooper@eliteroofingusa.net | Elite Roofing (text only, no company record) | 433600793312 (14 Dec follow-up) |
| [615061447392](https://app.hubspot.com/contacts/245308986/record/0-1/615061447392) Mike Verzaleno | mike.verzaleno@kearnysteel.com | Kearny Steel Container (370497472198) | 426584150723, 431140516567 |
| [615061447393](https://app.hubspot.com/contacts/245308986/record/0-1/615061447393) Gregory Jemal | gjemal@gmasongroup.com | "GMASongroup" (378153076415, auto-created by HubSpot from the domain; rename to G Mason Group pending, the service key cannot edit companies) | 427120222968, 429730002648 |

All three: Lead Status In Discussions - Lite, rep skisielius@cookma.com, owner Michael. Additional emails removed from 601372378838. Still open: Paul Cooper's first call is not logged; meeting 427120222968 (G Mason, booked copy) and 426584150723 (Kearny, 25 Nov) still read Scheduled. Done through the HubSpot API with the site's service key.

The draft as written before the repair follows.

## What happened

/partnerschedule sent the rep's HubSpot visitor cookie (`hutk`) with each client referral. HubSpot tied every submission from that browser to the contact the cookie already belonged to, so each new client overwrote the previous one's name, email and EBITDA on the **same record**:

Contact [601372378838](https://app.hubspot.com/contacts/245308986/record/0-1/601372378838), now showing "Paul Cooper":

| Submitted (ET) | Client as entered | Email | Exact EBITDA | Rep |
| --- | --- | --- | --- | --- |
| 19 Nov, 9:16 am | Mike Verzaleno | mike.verzaleno@kearnysteel.com | $12,000,000 | skisielius@cookma.com |
| 19 Nov, 1:41 pm | "xx zzzz" (test) | x@dc.com | $3,000,000 | dsf@xx.com (test) |
| 19 Nov, 1:50 pm | "G Mason Group" | gjemal@gmasongroup.com | $14,000,000 | skisielius@cookma.com |
| 2 Dec, 9:37 am | Paul Cooper | pcooper@eliteroofingusa.net | $8,000,000 | skisielius@cookma.com |

HubSpot kept the three earlier emails as "additional emails" on the record. Mobile (646) 417-1288 came in with the G Mason submission; the rep's cell 630-363-0157 came with the first and third. Lead Status "In Discussions - Active" was set from the dashboard's Status Review on 27 Nov, before Paul Cooper was entered, so it was meant for Kearny Steel or G Mason. The record has no notes.

The code fix (never send the cookie with a client submission) is on branch `claude/quirky-heisenberg-gfu0xx`, commit 99f46ff, not deployed. Only this record is affected: none of the other six /partnerschedule clients carries additional emails.

## The five meetings on the record

| Meeting | Start (ET) | Created | Belongs to |
| --- | --- | --- | --- |
| [426584150723](https://app.hubspot.com/contacts/245308986/record/0-47/426584150723) "Independent Buyout Discussion (IBO) with Michael Chasen", outcome still Scheduled | Wed 25 Nov, 11:00 am | 19 Nov, 9:17 am, one minute after the Kearny referral | **Kearny Steel** (EBITDA answer $10M-$20M) |
| [427120222968](https://app.hubspot.com/contacts/245308986/record/0-47/427120222968) same title, outcome still Scheduled | Mon 23 Nov, 12:00 pm | 19 Nov, 1:53 pm, three minutes after the G Mason referral | **G Mason Group** (booked) |
| [429730002648](https://app.hubspot.com/contacts/245308986/record/0-47/429730002648) same title, Completed, Circleback notes | Mon 23 Nov, ~12:00 pm | 23 Nov, logged by hand | **G Mason Group** (the notes name G Mason's owner Greg and his CPA Lee Collins). The held copy of the meeting above. |
| [431140516567](https://app.hubspot.com/contacts/245308986/record/0-47/431140516567) "IBO / Kearny Steel Container", Cook M&A's Zoom (Adam Gelsomino) | Tue 8 Dec, 11:00 am | 25 Nov, calendar sync | **Kearny Steel** |
| [433600793312](https://app.hubspot.com/contacts/245308986/record/0-47/433600793312) "Follow-up re: Independent Buyout (IBO) Meeting" | Mon 14 Dec, 10:30 am | 3 Dec | **Paul Cooper**, his second call (Greg, 7 Dec). Stays on this record. |

## Questions for Michael

1. ~~The 14 Dec follow-up~~ Answered (Greg, 7 Dec): Paul Cooper's second call. **New question:** his first call is not in HubSpot. When was it, and should it be logged on his record (outcome Completed)?
2. ~~Lead Status~~ Answered (Greg, 7 Dec): all three contacts are **In Discussions - Lite** (`OPEN`).
3. **Names:** G Mason's owner is "Greg" (gjemal@gmasongroup.com). Last name? (Paul Cooper is a real Cook M&A referral: the 14 Dec call is his second.)

## Repair steps (in this order, once answered)

1. **Free the old emails.** On record 601372378838, remove the additional emails mike.verzaleno@kearnysteel.com, gjemal@gmasongroup.com and x@dc.com. HubSpot will not create a contact with an email another contact holds.
2. **Keep 601372378838 as Paul Cooper** (Elite Roofing, pcooper@eliteroofingusa.net, EBITDA $8,000,000, rep skisielius@cookma.com).
   - Remove its association with the company Kearny Steel Container.
   - Clear mobile/phone (646) 417-1288 (it came in with G Mason).
   - Set Lead Status to In Discussions - Lite (`OPEN`).
3. **Create Mike Verzaleno** (mike.verzaleno@kearnysteel.com; Company "Kearny Steel Container"; exact EBITDA $12,000,000, band $10M - $20M; `referring_partner` / `referring_partner_email` skisielius@cookma.com; `referring_partner_cell` 6303630157; Lead Status In Discussions - Lite).
   - Associate with company [Kearny Steel Container](https://app.hubspot.com/contacts/245308986/record/0-2/370497472198).
   - Move meetings 426584150723 and 431140516567 to him. Set 426584150723's outcome (held or not) per Michael.
4. **Create G Mason Group's owner Greg** (gjemal@gmasongroup.com; Company "G Mason Group"; exact EBITDA $14,000,000, band $10M - $20M; mobile (646) 417-1288; same rep fields; Lead Status In Discussions - Lite).
   - Move meetings 427120222968 and 429730002648 to him. The first is a duplicate of the held second one; mark 427120222968 Completed, or delete it if Michael prefers one record.
5. **The 14 Dec follow-up stays** on Paul Cooper's record (nothing to move). Log his first call if Michael gives the date.
6. **Drop the test.** x@dc.com / dsf@xx.com needs nothing beyond step 1.
7. **Check** that each of the three contacts shows only its own email, meetings and company, and that the rep sees three clients on /partnerschedule. Then run the dashboard's HubSpot sync. By channel should list Kearny Steel, G Mason Group and Elite Roofing under Cook M&A once Cook M&A is on the Partners page.

The new contacts go through the CRM API (not the referral form), so no visitor cookie is involved. Every new contact matches the "Suppression – partner schedule" list through `referring_partner_email`, so none of them is sent nurture email.
