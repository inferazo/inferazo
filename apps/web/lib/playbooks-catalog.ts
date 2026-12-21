/**
 * Site playbooks shipped in packs (apps/web/lib/packs.ts), as SKILL.md text (packages/desk/src/playbooks.ts reads
 * them). Pure data, no server imports.
 *
 * DEMO_PORTAL: our made-up office portal (demo.inferazo.test, served by the desk egress proxy). Tested end to end:
 * their checks pass on a real desktop (docs/computers.md, "Site playbooks"), and the weekly check keeps them honest.
 *
 * OFFICE_DRAFTS: public, read-only pages of real sites, for the industry packs. They ship as "Draft — not yet
 * verified": each workspace presses Check now (the site must be on its allow-list) before relying on one. We never
 * sign in or submit anything on these sites; every check only opens pages, reads them and, at most, runs a search
 * (a GET form). Which ones we could check live from our test box on 17 Dec 2026 is in docs/computers.md.
 */

const md = (s: string) => `${s.trim()}\n`;

export const DEMO_PORTAL: string[] = [
  md(`---
name: northgate-find-an-invoice
description: "Find an invoice on the Northgate office portal by its number and read the supplier, date, amount and status. Use for questions about one invoice."
metadata:
  inferazo-title: "Northgate portal: find an invoice"
  inferazo-kind: playbook
  inferazo-domains: ["demo.inferazo.test"]
  inferazo-start-url: "http://demo.inferazo.test/invoices/"
  inferazo-inputs: [{"name":"invoice_number","description":"The invoice number","example":"INV-1043"}]
  inferazo-allowed: read_only
  inferazo-status: draft
  inferazo-last-verified: ""
  inferazo-check: [{"open":"http://demo.inferazo.test/invoices/"},{"expect":"Invoices"},{"type":{"into":"Invoice number or supplier","text":"INV-1043"}},{"click":"Search"},{"expect":"1 invoice found"},{"click":"INV-1043"},{"expect":"Kijani Print Works"}]
---
# Northgate portal: find an invoice

## Where to start
Open http://demo.inferazo.test/invoices/.

## Inputs
- {invoice_number}: the invoice number (e.g. INV-1043)

## Steps
1. Type {invoice_number} into field "Invoice number or supplier".
2. Click button "Search".
3. Click the link {invoice_number} in the results.
4. Read Supplier, Invoice date, Amount due and Status from the table.
5. If the person asks for the due date, click "Open the PDF" and read "Due date" there.

## What to check
- The page heading is "Invoice {invoice_number}" (not a similar number such as INV-1034 or INV-1430).

## What not to do
- Do not change, pay or mark anything: this portal is read-only for bots.

## Stop and ask a person when
- the search finds no invoice or more than one with that number
- the page does not look like these steps expect

## Quirks
- Look-alike invoice numbers exist (INV-1034, INV-1430): compare every digit.
`),
  md(`---
name: northgate-supplier-phone
description: "Look up a supplier's contact person and phone number in the Northgate supplier directory."
metadata:
  inferazo-title: "Northgate portal: supplier phone number"
  inferazo-kind: playbook
  inferazo-domains: ["demo.inferazo.test"]
  inferazo-start-url: "http://demo.inferazo.test/suppliers/directory"
  inferazo-inputs: [{"name":"supplier","description":"The supplier's name","example":"Baraka Logistics"}]
  inferazo-allowed: read_only
  inferazo-status: draft
  inferazo-last-verified: ""
  inferazo-check: [{"open":"http://demo.inferazo.test/suppliers/directory"},{"expect":"Supplier directory"},{"expect":"Baraka Logistics"},{"expect":"+254 711 402 318"}]
---
# Northgate portal: supplier phone number

## Where to start
Open http://demo.inferazo.test/suppliers/directory.

## Inputs
- {supplier}: the supplier's name (e.g. Baraka Logistics)

## Steps
1. Find the row whose Supplier column is exactly {supplier}.
2. Read the Contact and Phone columns of that row.

## What to check
- The supplier name matches exactly: "Baraka Freight" is a different company from "Baraka Logistics".

## What not to do
- Do not register or change a supplier.

## Stop and ask a person when
- no row matches the name exactly
`),
  md(`---
name: northgate-book-a-room
description: "Book a meeting room on the Northgate portal for a day and time. Booking sends a form: a person approves it."
metadata:
  inferazo-title: "Northgate portal: book a meeting room"
  inferazo-kind: playbook
  inferazo-domains: ["demo.inferazo.test"]
  inferazo-start-url: "http://demo.inferazo.test/calendar/"
  inferazo-inputs: [{"name":"day","description":"The day","example":"Thursday"},{"name":"time","description":"The time","example":"11:00"},{"name":"room","description":"Room A or Room B","example":"Room B"},{"name":"booked_for","description":"Who it is for","example":"Mary Wanjiru"},{"name":"purpose","description":"What it is for","example":"Supplier review"}]
  inferazo-allowed: approve_sends
  inferazo-status: draft
  inferazo-last-verified: ""
  inferazo-check: [{"open":"http://demo.inferazo.test/calendar/"},{"expect":"Meeting rooms - this week"},{"expect_element":"Book (Room A, Room B)"}]
---
# Northgate portal: book a meeting room

## Where to start
Open http://demo.inferazo.test/calendar/.

## Inputs
- {day}, {time}: when (e.g. Thursday, 11:00)
- {room}: Room A or Room B
- {booked_for}: who it is for
- {purpose}: what it is for

## Steps
1. In the table, find the {day} column and the {time} row, and click the "Book (...)" link in that cell.
2. Check the heading says "Book a room: {day} at {time}".
3. Choose {room} in "Room".
4. Type {booked_for} into "Booked for" and {purpose} into "Purpose".
5. Click "Book room" (a person approves it).

## What to check
- After booking, "Your bookings" lists it with the right day, time, room and name.

## What not to do
- Do not cancel or change any other booking.

## Stop and ask a person when
- the cell has no "Book" link for the room asked (it is taken)
`),
];

export const OFFICE_DRAFTS: Record<"registry" | "causelist" | "courier" | "formulary" | "druglabels", string> = {
  registry: md(`---
name: uk-company-register-search
description: "Look a company up on the UK Companies House register (public search, no sign-in): company number, status, registered office address and officers."
metadata:
  inferazo-title: "Companies House: company search"
  inferazo-kind: playbook
  inferazo-domains: ["find-and-update.company-information.service.gov.uk"]
  inferazo-start-url: "https://find-and-update.company-information.service.gov.uk/"
  inferazo-inputs: [{"name":"company","description":"The company's name or number","example":"Tesco PLC"}]
  inferazo-allowed: read_only
  inferazo-status: draft
  inferazo-last-verified: ""
  inferazo-check: [{"open":"https://find-and-update.company-information.service.gov.uk/"},{"expect":"Search the register"},{"type":{"into":"Search","text":"Tesco PLC","enter":true}},{"expect":"Search results"}]
---
# Companies House: company search

## Where to start
Open https://find-and-update.company-information.service.gov.uk/.

## Inputs
- {company}: the company's name or registration number

## Steps
1. If a cookies banner shows, click "Reject analytics cookies" (or "Hide this message").
2. Type {company} into the search field and press Enter.
3. In "Search results", click the company whose name matches {company} exactly (check the company number if one was given).
4. Read the company number, status, incorporation date and registered office address; open "People" for the officers.

## What to check
- The company name and number on the company page match what was asked.

## What not to do
- Never sign in, register, file anything or buy documents.

## Stop and ask a person when
- several companies have the same name and nothing given tells them apart
- the site asks you to sign in

## Quirks
- Companies House says it does not check the accuracy of what companies file.
`),
  causelist: md(`---
name: kenya-law-cause-list
description: "Read the published cause list of a Kenyan court on Kenya Law (public, no sign-in): which matters are listed before which judge."
metadata:
  inferazo-title: "Kenya Law: court cause list"
  inferazo-kind: playbook
  inferazo-domains: ["kenyalaw.org"]
  inferazo-start-url: "https://kenyalaw.org/causelists/"
  inferazo-inputs: [{"name":"court","description":"The court and station","example":"High Court at Nairobi (Milimani Commercial Courts)"}]
  inferazo-allowed: read_only
  inferazo-status: draft
  inferazo-last-verified: ""
  inferazo-check: [{"open":"https://kenyalaw.org/causelists/"},{"expect":"Cause Lists"},{"click":"High Court"},{"expect":"High Court at Nairobi"}]
---
# Kenya Law: court cause list

## Where to start
Open https://kenyalaw.org/causelists/.

## Inputs
- {court}: the court and station, e.g. High Court at Nairobi (Milimani Commercial Courts)

## Steps
1. Click the court level (Supreme Court, Court of Appeal, High Court, ...).
2. Click the station: {court}.
3. Open the newest cause list (check its date).
4. Read the matters listed: case number, parties, judge or court room, time.

## What to check
- The date of the cause list is the day the person asked about.

## What not to do
- Never sign in, buy or download products from the catalogue.

## Stop and ask a person when
- there is no cause list for that day yet
`),
  courier: md(`---
name: parcel-tracking-lookup
description: "Track a parcel by its tracking number on a public tracking page (Parcels app, many couriers; no sign-in)."
metadata:
  inferazo-title: "Parcel tracking (public page)"
  inferazo-kind: playbook
  inferazo-domains: ["parcelsapp.com"]
  inferazo-start-url: "https://parcelsapp.com/en/tracking/"
  inferazo-inputs: [{"name":"tracking_number","description":"The tracking number","example":"1Z999AA10123456784"}]
  inferazo-allowed: read_only
  inferazo-status: draft
  inferazo-last-verified: ""
  inferazo-check: [{"open":"https://parcelsapp.com/en/tracking/"},{"expect":"Global Package Tracking"},{"expect_element":"Enter tracking number"}]
---
# Parcel tracking (public page)

## Where to start
Open https://parcelsapp.com/en/tracking/.

## Inputs
- {tracking_number}: the tracking number from the courier's receipt or email

## Steps
1. Type {tracking_number} into "Enter tracking number" and press Enter.
2. Wait for the results to load (they can take several seconds).
3. Read the latest status, where it is, and the expected delivery date if shown.

## What to check
- The tracking number on the results page is exactly the one given.

## What not to do
- Do not install apps, subscribe or give an email address or phone number.

## Stop and ask a person when
- the page shows a captcha, or no courier is found for the number
`),
  formulary: md(`---
name: bnf-drug-lookup
description: "Look a medicine up in the BNF (British National Formulary, public pages by NICE): indications, dose, cautions and interactions."
metadata:
  inferazo-title: "BNF: drug lookup"
  inferazo-kind: playbook
  inferazo-domains: ["bnf.nice.org.uk"]
  inferazo-start-url: "https://bnf.nice.org.uk/drugs/"
  inferazo-inputs: [{"name":"drug","description":"The medicine's generic name","example":"paracetamol"}]
  inferazo-allowed: read_only
  inferazo-status: draft
  inferazo-last-verified: ""
  inferazo-check: [{"open":"https://bnf.nice.org.uk/drugs/"},{"expect":"Drugs"},{"open":"https://bnf.nice.org.uk/drugs/paracetamol/"},{"expect":"Indications and dose"}]
---
# BNF: drug lookup

## Where to start
Open https://bnf.nice.org.uk/drugs/.

## Inputs
- {drug}: the medicine's generic name

## Steps
1. Click the first letter of {drug} in the A to Z, then click {drug}.
2. Read "Indications and dose" for the person's case (adult or child, route).
3. Read "Cautions", "Contra-indications" and "Interactions" if asked.

## What to check
- The page title is the medicine asked about (not a similar name).

## What not to do
- Do not give dosing advice beyond what the page says; quote it and say where it is from.

## Stop and ask a person when
- the site says it is only for UK users or asks you to sign in
`),
  druglabels: md(`---
name: dailymed-label-search
description: "Find a medicine's official label on DailyMed (US National Library of Medicine, public): boxed warning, dosage and strengths."
metadata:
  inferazo-title: "DailyMed: medicine label search"
  inferazo-kind: playbook
  inferazo-domains: ["dailymed.nlm.nih.gov"]
  inferazo-start-url: "https://dailymed.nlm.nih.gov/dailymed/"
  inferazo-inputs: [{"name":"drug","description":"The medicine's name","example":"metformin"}]
  inferazo-allowed: read_only
  inferazo-status: draft
  inferazo-last-verified: ""
  inferazo-check: [{"open":"https://dailymed.nlm.nih.gov/dailymed/search.cfm?labeltype=all&query=metformin"},{"expect":"metformin"}]
---
# DailyMed: medicine label search

## Where to start
Open https://dailymed.nlm.nih.gov/dailymed/.

## Inputs
- {drug}: the medicine's name

## Steps
1. Type {drug} into the search field and press Enter.
2. In the results, click the label that matches the product asked about (name, strength, maker).
3. Read the section asked about (Boxed warning, Indications and usage, Dosage and administration).

## What to check
- The label's product name and strength match what was asked.

## What not to do
- Do not report one maker's label as another's.

## Stop and ask a person when
- several labels match and nothing given tells them apart
`),
};
