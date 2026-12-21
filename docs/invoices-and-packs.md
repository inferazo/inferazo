# Invoices and packs

Milestone 5 pages S.packs (`/packs`), S.invoice (`/packs/invoices`) and S.invoicedetail (`/packs/invoices/[id]`).

## Packs

A pack is what one kind of office needs on day one: preset bots, saved prompts, document templates and settings.
The catalog is code, versioned (`apps/web/lib/packs.ts`, `CATALOG_VERSION` plus a semver per pack), so a pack
changes only with a signed update.

| Pack                                  | Kind     | Adds                                                                                                                                                                                          | Quick check before it is switched on                          |
| ------------------------------------- | -------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| Document Q&A with citations (`docqa`) | core     | two saved prompts                                                                                                                                                                             | the model answers                                             |
| Invoice extraction (`invoices`)       | core     | invoice categories                                                                                                                                                                            | the bundled sample invoice is read right (number, tax, total) |
| Clinical notes (`scribe`)             | core     | —                                                                                                                                                                                             | not installable until Milestone 4's scribe is merged          |
| Email triage and drafts (`email`)     | core     | triage categories                                                                                                                                                                             | the model answers                                             |
| Clinic (`clinic`)                     | industry | docqa + email; Front Desk and Recall Reminders bot presets; patient letter and referral prompts; SOAP and referral templates; clinic triage categories; question text off in the activity log | the model answers                                             |
| Law firm (`law`)                      | industry | docqa + email; Deadline Watch and Research presets; clause and lease prompts; engagement letter and intake templates; matter triage categories; question text off                             | the model answers                                             |
| Accounting practice (`accounting`)    | industry | invoices + docqa + email; Supplier Admin and Month-end Checker presets; month-end templates; 8 expense categories with account codes                                                          | the sample invoice                                            |

Install (`POST /api/packs/{id}`) switches on the pack and every pack it includes that is not on yet, in order.
All quick checks run first; if one fails nothing is changed (422 `pack_check_failed`, with what was read).
Then, in one transaction, for each pack:

- **Settings.** Triage categories go on the connector used for Email triage (`config.triageCategories`); if
  there is no triage mailbox yet, the categories are recorded as pending and nothing changes. Invoice
  categories and account codes go into `feature_settings("invoices")`. `logPromptText` goes into the tenant's
  settings.
- **Items.** Prompts, templates and bot presets are stored as `pack_items` (kinds `prompt`, `template`, `bot`).
  Bot presets carry `meta.status = "waiting_for_bots"`: they are added to Bots when Bots (Milestone 4) are
  available; nothing runs from a preset.
- **Record.** `pack_installs.applied` holds the check result, the values each setting had before, how many
  items were added, and `includedBy` when another pack switched this one on. The activity log gets
  `pack.install`.

Remove (`DELETE /api/packs/{id}`) deletes the pack's items and puts every setting back to what it was, unless
someone changed it since (then the person's value stays). Invoices already read stay: they are the office's
records. Packs it included stay on; remove them separately.

**Who:** anyone in the workspace can see packs (`GET /api/packs`, `GET /api/packs/{id}`); only owners and admins
install or remove them. `GET /api/packs` answers `{packs: [{id, name, kind, description, installed, ...}],
canManage}`; the setup wizard uses the same three calls.

## Invoices

Switched on by the Invoice extraction pack or the Accounting practice pack. Without one, the API answers 409
`pack_not_installed` and the page offers one-click install to admins.

### Pipeline

1. **In.** Upload (`POST /api/invoices`, multipart `file`: PDF, picture/scan or text, up to 20 MB), or
   `POST /api/invoices/import {connectorId, limit?, folder?}` from a connected mailbox (Gmail, Outlook, IMAP) or
   folder (Drive, OneDrive, a folder on the server). Imports go through the MCP gateway **as the signed-in
   person**: their scope and caps apply and every call is in the activity log. Mail: the newest messages
   (`list_messages`, `read_message`), then `get_attachment` for each attachment that looks like an invoice file.
   Folders: `list_files`, then `download_file`. A source reference (connector + message + name, or connector +
   file id) means each file is read once; a second import skips it.
2. **Stored** under `tenants/<tenant>/invoices/<id>/original` (`invoiceKey` in `packages/core/src/storage.ts`).
3. **Read** by the parser service (text layer for digital PDFs, OCR for scans and photos).
4. **Fields** extracted by the configured model (`extractInvoice` in `lib/server/invoice-extract.ts`, Use
   `invoices`). On a server with its own model nothing leaves the building. If an admin chose an OpenRouter
   source, it must be allowed for **Invoices** in Model sources (invoice text then goes to OpenRouter's
   zero-retention providers). In the hosted trial calls are ZDR-only and metered against the trial cap.
5. **Checks**: line items add up to the subtotal, subtotal + tax = total, supplier/number/date/total found, not
   a duplicate (same supplier and invoice number as an earlier invoice that was not rejected), and whether the
   document is an invoice at all. The supplier is marked known or new.
6. **Category** suggested from the supplier's last approved invoice.
7. **Status**: `ready` when every check passes and every field is sure; otherwise `review` (needs a person). A
   file that cannot be read is `failed`, with the reason.

### Review

The detail page shows the text the server read (the "paper"), a link to download the original, and each field
with a pill: **Sure**, **Check** (the model was unsure or the figures don't add up), **Missing**,
**Suggested** (category), **None**/**Possible** (duplicate). "Review invoice 1 of N" walks the `review` queue
oldest first.

- `PATCH /api/invoices/{id}` corrects fields; an edited field becomes Sure ("edited by …"), and the checks run
  again.
- `POST /api/invoices/{id}/decision {decision: "approve" | "reject", confirmDuplicate?, reason?}`. Approving
  needs supplier, number and total, refuses something read as not an invoice, and asks a second time for a
  possible duplicate (409 `duplicate`, then `confirmDuplicate: true`).
- `DELETE /api/invoices/{id}` removes an invoice and its file, except exported ones (kept for the audit trail).

**Who may approve:** any member of the workspace. Approving only puts the invoice into the next import file for
the accounting software, where it is reviewed again; nothing is paid or posted from Inferazo. Only admins change
categories, account codes, the tax code and the date format (`PUT /api/invoices/settings`). Every edit,
approval, rejection and export is in the activity log with who did it.

### Export

`POST /api/invoices/exports {format, dateFormat?}` puts every approved invoice (up to 100, Intuit's suggested
limit per file) into one file, stores it under `tenants/<tenant>/invoice-exports/<id>/file.csv`, records an
`invoice_exports` row and marks those invoices `exported`. `GET /api/invoices/exports/{id}` downloads it.

| Format       | Layout                                                                                                                                                                          |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `quickbooks` | QuickBooks Online "Import bills": one row per line; Bill no., Supplier, Bill Date, Due Date, Memo, Account, Line Description, Line Amount, Line Tax Code, Line Tax Amount       |
| `xero`       | Xero bill import template (`*ContactName … Currency`, 25 columns); one row per line with the invoice's own quantity and unit price, `*TaxType` and `*AccountCode` always filled |
| `csv`        | one row per invoice with every field and the account code                                                                                                                       |

Settings → Invoices (`/packs/invoices/settings`, admins; `PUT /api/invoices/settings`):

- **Country** (`region`: KE, UK, US, AU, NZ, other; default KE). Sets the default tax names and the date order.
  Changing it without sending tax names puts that country's defaults back.
- **Account per category**: `accounts` (Xero account code, also the plain CSV) and `qbAccounts` (QuickBooks
  account name). Blank falls back to the default chart (Xero 461 Printing & Stationery, 420 Entertainment,
  445 Light, Power, Heating, 493 Travel - National, 485 Subscriptions; QuickBooks Office Supplies, Meals and
  Entertainment, Utilities, Travel, Software and Subscriptions), then `defaultAccount` (429 General Expenses) /
  `qbDefaultAccount` (Uncategorised Expense; US Uncategorized Expense).
- **Tax** (`xeroTaxType` / `xeroZeroTaxType`, `qbTaxCode` / `qbZeroTaxCode`): bills with tax use the first, bills
  without the second. Defaults (the system tax rates a new organisation starts with; Xero codes from the Accounting
  API's TaxType list):

  | Country       | Xero, taxed                    | Xero, no tax                       | QuickBooks, taxed           | QuickBooks, no tax |
  | ------------- | ------------------------------ | ---------------------------------- | --------------------------- | ------------------ |
  | UK            | 20% (VAT on Expenses) (INPUT2) | No VAT (NONE)                      | 20.0% S                     | No VAT             |
  | KE, US, other | Tax on Purchases (INPUT)       | Tax Exempt (NONE)                  | KE: VAT 16%; US/other blank | KE: Exempt; blank  |
  | AU            | GST on Expenses (INPUT)        | GST Free Expenses (EXEMPTEXPENSES) | GST                         | GST free           |
  | NZ            | 15% GST on Expenses (INPUT2)   | No GST (NONE)                      | 15% GST                     | No GST             |

  The names must match the organisation's own tax rates exactly; check them before the first import. US
  QuickBooks does not put sales tax on bills, so its tax columns are left blank. A `taxCode` saved before
  release 2 still applies to both files until the country or a tax name is changed.
- **Dates** (`dateFormat`: `auto` default, or `dmy`, `mdy`, `iso`). `auto`: Xero and QuickBooks in the country's
  order (MM/DD/YYYY for the US, DD/MM/YYYY elsewhere: Xero reads dates in the organisation's regional format and
  QuickBooks asks for the file's format while mapping columns; the Invoices page says which one to pick), plain
  CSV in ISO (YYYY-MM-DD).

Lines: the model reads quantity, unit price and line total; a missing third figure is filled from the other two.
Xero gets the quantity and unit price (when the printed unit price doesn't multiply out, e.g. a discount, the unit
price that does, to 4 decimals). QuickBooks' bill import is account-based and does not import quantities ("Item
details section is not imported"), so the line total goes in Line Amount and "(10 × 850.00)" in the description.
Tax is spread over the lines in proportion, cents rounded onto the last line, so lines plus tax equal the total.
Cells are quoted per RFC 4180 and a cell that starts with `=`, `+`, `-` or `@` (and is not a number) gets a leading
`'`, so a supplier name can't run as a spreadsheet formula.

Sources (checked 17 Dec 2026):
https://quickbooks.intuit.com/learn-support/en-us/help-articles/importing-your-bills/00/261324,
https://quickbooks.intuit.com/learn-support/en-uk/help-article/import-transactions/import-bills-quickbooks-online/L4Q6QWsRw_GB_en_GB,
https://central.xero.com/s/article/Import-bills (template reproduced in
https://success.procurify.com/en/articles/9002108-how-to-create-a-procurify-template-for-export-to-xero) and
Xero's TaxType list in https://raw.githubusercontent.com/XeroAPI/Xero-OpenAPI/master/xero_accounting.yaml.
`apps/web/test/invoice-export.test.ts` compares every file against these documented column lists.

The Invoices list shows each invoice's status (exported ones "Exported to accounting"), and every invoice not yet
exported can be deleted after a confirmation (file, fields and row; the activity log keeps `invoice.delete`).
Exported invoices are kept for the audit trail. A possible duplicate shows one action, "It's not a duplicate:
approve", next to a link to the earlier invoice.

## Gateway read tools added

- `get_attachment {id, name}` on every mail connector (Gmail, Outlook, IMAP) and `download_file {file}` on
  every files connector (Drive, OneDrive, server folder). Both are **read** tools and return
  `{name, mimeType, size, data}` with the bytes as base64, refusing files over 10 MB. Google Docs are exported as
  PDF. The activity log keeps the call, never the bytes (`data` is stripped from summaries).
- New connectors get them through the default scope (all read tools). **Scopes saved before this change list
  their tools explicitly and do not gain them**: an admin adds `get_attachment` or `download_file` in the
  connector's scopes to import from an older connection (the import otherwise answers 403).

## Tests

- Unit: `apps/web/test/invoice-export.test.ts` (QuickBooks, Xero and plain layouts, tax spreading, quoting,
  dates), `apps/web/test/packs-catalog.test.ts` (catalog, install order, sample invoice),
  `packages/gateway/test/rest-connectors.test.ts` and `parts.test.ts` (get_attachment for Gmail and Graph,
  download_file for Drive, OneDrive and a server folder).
- Integration: `tests/integration/m5-invoices.test.ts` in the hosted trial: install with the check, roles, the
  whole pipeline with the fake model, duplicates, category suggestion, QuickBooks/Xero/CSV exports, Gmail
  attachment and Drive imports through the gateway (once each), settings applied and put back, an OCR scan, and
  tenant isolation on every route.
