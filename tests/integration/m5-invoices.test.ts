import { readFileSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { type Client, FIX, inviteLink, newTenant, signIn } from "./helpers";

/**
 * M5 Invoices (S.invoice, S.invoicedetail) and Packs (S.packs), end to end over HTTP on Inferazo Cloud:
 * pack install with its quick check, upload → parser → fake model → checks, duplicate and category
 * suggestion, review and approval, QuickBooks/Xero export files, imports from a Gmail attachment and a Drive
 * folder through the gateway, settings a pack applies and puts back, roles, and tenant isolation.
 */
const saas = inject("saas");
const providers = inject("providers");

const KILN = (no: string, extra = "") => `KILN & CO CATERING
14 Mill Lane, Riverside
Invoice no: ${no}
Date: 2026-12-09
Due: 2026-12-23
Currency: GBP
Bill to: Harbor Legal
- Lunch platters x 12   180.00
- Coffee service   45.00
- Delivery   35.00
Subtotal: 260.00
Tax 20%: 52.00${extra}
Total: 312.00
`;

async function upload(c: Client, name: string, content: string | Buffer, expect = 201) {
  const fd = new FormData();
  fd.append("file", new Blob([typeof content === "string" ? content : new Uint8Array(content)]), name);
  return c.json("POST", "/api/invoices", fd, expect);
}

function authorizeState(url: string): string {
  return new URL(url).searchParams.get("state") ?? "";
}

async function signInto(c: Client, kind: string, name: string) {
  const r = await c.json("POST", "/api/connectors", { kind, name }, 201);
  const back = await c.get(`/connectors/callback/google?code=good-code-1&state=${authorizeState(r.authorizeUrl)}`);
  expect(back.status).toBeGreaterThanOrEqual(300);
  expect(back.status).toBeLessThan(400);
  return r as { id: string; handle: string };
}

const csvRows = (s: string) => s.trimEnd().split("\r\n");

describe("saas: packs and invoices", () => {
  const base = saas.APP_URL as string;
  const outbox = saas.MAIL_OUTBOX_DIR as string;
  let A: Client;
  let B: Client;
  let C: Client; // a member of A
  const ids: Record<string, string> = {};
  let exportId = "";

  beforeAll(async () => {
    ({ c: A } = await newTenant(base, outbox, "ina@inv-a.example", "Invoices A"));
    ({ c: B } = await newTenant(base, outbox, "ben@inv-b.example", "Invoices B"));
    await A.json("POST", "/api/admin/invitations", { email: "cy@inv-a.example", role: "member" }, 201);
    C = await signIn(base, outbox, "cy@inv-a.example");
    await C.json("POST", "/api/invitations/accept", { id: inviteLink(outbox, "cy@inv-a.example") });
    expect((await C.json("GET", "/api/me")).role).toBe("member");
  });
  afterAll(async () => {
    await fetch(`${providers}/__attachment`, {
      method: "POST",
      body: JSON.stringify({ messageId: "m1", name: "kiln-0501.txt", remove: true }),
    });
  });

  it("lists the catalog; invoices stay off until a pack is on", async () => {
    const r = await A.json("GET", "/api/packs");
    expect(r.canManage).toBe(true);
    const byId = Object.fromEntries(r.packs.map((p: any) => [p.id, p]));
    for (const id of ["docqa", "invoices", "scribe", "email", "clinic", "law", "accounting"]) {
      expect(byId[id]).toMatchObject({ id, installed: false });
      expect(typeof byId[id].name).toBe("string");
      expect(["core", "industry"]).toContain(byId[id].kind);
    }
    expect(byId.scribe.available).toBe(true);
    expect((await A.json("GET", "/api/invoices")).enabled).toBe(false);
    const off = await A.req("POST", "/api/invoices", new FormData());
    expect(off.status).toBe(400); // no file; the pack check comes with a file
    const fd = new FormData();
    fd.append("file", new Blob([KILN("KC-1")]), "x.txt");
    const r2 = await A.req("POST", "/api/invoices", fd);
    expect(r2.status).toBe(409);
    expect((await r2.json()).code).toBe("pack_not_installed");
  });

  it("only admins install packs; installing runs the sample-invoice check on this server", async () => {
    expect((await C.json("GET", "/api/packs")).canManage).toBe(false);
    expect((await C.post("/api/packs/invoices")).status).toBe(403);
    expect((await A.post("/api/packs/nope")).status).toBe(404);
    const r = await A.json("POST", "/api/packs/invoices", undefined, 201);
    expect(r.installed).toEqual(["invoices"]);
    expect(r.checks[0].result).toMatchObject({ ok: true, check: "invoice_sample" });
    const again = await A.json("POST", "/api/packs/invoices");
    expect(again.installed).toEqual([]);
    const d = await A.json("GET", "/api/packs/invoices");
    expect(d.pack).toMatchObject({ installed: true, check: { ok: true } });
    // Packs are per workspace.
    expect((await B.json("GET", "/api/packs")).packs.every((p: any) => !p.installed)).toBe(true);
    expect((await B.json("GET", "/api/invoices")).enabled).toBe(false);
    const act = await A.json("GET", "/api/activity");
    expect(JSON.stringify(act)).toContain("pack.install");
  });

  it("reads an uploaded invoice: fields, checks, all sure → ready", async () => {
    const r = await upload(C, "scan_0412.txt", KILN("KC-2291"));
    ids.clean = r.invoice.id;
    expect(r.invoice).toMatchObject({
      status: "ready",
      source: "upload",
      supplier: "KILN & CO CATERING",
      invoiceNo: "KC-2291",
      invoiceDate: "2026-12-09",
      dueDate: "2026-12-23",
      currency: "GBP",
      subtotal: 260,
      tax: 52,
      total: 312,
      duplicateOf: null,
    });
    expect(r.invoice.lines).toHaveLength(3);
    expect(r.invoice.checks.every((c: any) => c.ok)).toBe(true);
    expect(r.invoice.fields.supplier.note).toBe("new supplier");
    expect(r.invoice.text).toContain("Lunch platters");
    expect(r.invoice.storageKey).toBeUndefined();
  });

  it("an unclear tax goes to a person; a repeated number is flagged as a duplicate", async () => {
    const smudged = await upload(A, "scan_0413.txt", KILN("KC-2292", " (smudged)"));
    ids.smudged = smudged.invoice.id;
    expect(smudged.invoice.status).toBe("review");
    expect(smudged.invoice.fields.tax).toMatchObject({ confidence: "check" });
    const dup = await upload(A, "scan_0412-again.txt", KILN("KC-2291"));
    ids.dup = dup.invoice.id;
    expect(dup.invoice.status).toBe("review");
    expect(dup.invoice.duplicateOf).toBe(ids.clean);
    expect(dup.invoice.checks.find((c: any) => c.key === "duplicate").ok).toBe(false);
    expect(dup.invoice.fields.supplier.note).toMatch(/known supplier, 2 earlier invoices/);
    const list = await A.json("GET", "/api/invoices");
    expect(list.counts).toMatchObject({ needPerson: 2, processedToday: 3 });
    expect(list.invoices[0].text).toBeUndefined();
  });

  it("the review page has the queue position, the text and the original file", async () => {
    const d = await A.json("GET", `/api/invoices/${ids.smudged}`);
    expect(d.queue).toMatchObject({ position: 1, total: 2, next: ids.dup, prev: null });
    expect(d.categories.length).toBeGreaterThan(0);
    const f = await A.get(`/api/invoices/${ids.smudged}/file`);
    expect(f.status).toBe(200);
    expect(f.headers.get("content-disposition")).toMatch(/^attachment/);
    expect(await f.text()).toContain("KC-2292");
  });

  it("a person edits fields (validated), then approves; duplicates need a second yes", async () => {
    expect((await C.patch(`/api/invoices/${ids.smudged}`, { invoiceDate: "9 Dec" })).status).toBe(400);
    expect((await C.patch(`/api/invoices/${ids.smudged}`, { category: "Bribes" })).status).toBe(400);
    expect((await C.patch(`/api/invoices/${ids.smudged}`, {})).status).toBe(400);
    const e = await C.json("PATCH", `/api/invoices/${ids.smudged}`, { tax: "52.00", category: "Client hospitality" });
    expect(e.invoice.fields.tax).toMatchObject({ confidence: "sure", note: "edited by cy@inv-a.example" });
    expect(e.invoice.category).toBe("Client hospitality");
    expect(e.invoice.status).toBe("ready");

    // Members may approve: approving only adds the invoice to an import file; nothing is paid.
    await C.json("POST", `/api/invoices/${ids.smudged}/decision`, { decision: "approve" });
    await A.json("PATCH", `/api/invoices/${ids.clean}`, { category: "Client hospitality" });
    await A.json("POST", `/api/invoices/${ids.clean}/decision`, { decision: "approve" });
    const dup = await A.req("POST", `/api/invoices/${ids.dup}/decision`, { decision: "approve" });
    expect(dup.status).toBe(409);
    expect((await dup.json()).code).toBe("duplicate");
    await A.json("POST", `/api/invoices/${ids.dup}/decision`, { decision: "reject", reason: "duplicate" });
    expect((await A.patch(`/api/invoices/${ids.dup}`, { tax: 1 })).status).toBe(409);
    expect((await A.post(`/api/invoices/${ids.dup}/decision`, { decision: "approve" })).status).toBe(409);
    expect((await A.post(`/api/invoices/${ids.dup}/decision`, { decision: "pay" })).status).toBe(400);
  });

  it("suggests a category from the supplier's past approved invoices", async () => {
    const r = await upload(A, "scan_0420.txt", KILN("KC-2300"));
    ids.third = r.invoice.id;
    expect(r.invoice.category).toBe("Client hospitality");
    expect(r.invoice.fields.category.note).toBe("suggested from this supplier's past invoices");
    expect(r.invoice.status).toBe("ready");
  });

  it("exports approved invoices as a QuickBooks bills file, once", async () => {
    expect((await A.post("/api/invoices/exports", { format: "sage" })).status).toBe(400);
    const r = await A.json("POST", "/api/invoices/exports", { format: "quickbooks" }, 201);
    expect(r).toMatchObject({ format: "quickbooks", count: 2 });
    exportId = r.id;
    const f = await A.get(`/api/invoices/exports/${exportId}`);
    expect(f.headers.get("content-type")).toMatch(/text\/csv/);
    const rows = csvRows(await f.text());
    expect(rows[0]).toBe(
      "Bill no.,Supplier,Bill Date,Due Date,Memo,Account,Line Description,Line Amount,Line Tax Code,Line Tax Amount",
    );
    expect(rows).toHaveLength(7); // 2 invoices × 3 lines
    expect(rows.some((l) => l.startsWith("KC-2291,KILN & CO CATERING,09/12/2026,23/12/2026,"))).toBe(true);
    expect((await A.json("GET", `/api/invoices/${ids.clean}`)).invoice.status).toBe("exported");
    const none = await A.req("POST", "/api/invoices/exports", { format: "xero" });
    expect(none.status).toBe(409);
    expect((await A.json("GET", "/api/invoices/exports")).exports).toHaveLength(1);
    const list = await A.json("GET", "/api/invoices");
    expect(list.counts).toMatchObject({ exported: 2, exportedToday: 2, approved: 0 });

    await A.json("POST", `/api/invoices/${ids.third}/decision`, { decision: "approve" });
    const x = await A.json("POST", "/api/invoices/exports", { format: "xero", dateFormat: "iso" }, 201);
    const xr = csvRows(await (await A.get(`/api/invoices/exports/${x.id}`)).text());
    expect(xr[0]?.startsWith("*ContactName,EmailAddress,")).toBe(true);
    expect(xr[1]).toContain("KC-2300,2026-12-09,2026-12-23");
  });

  it("imports invoice attachments from Gmail and files from Drive through the gateway, once each", async () => {
    await fetch(`${providers}/__apps`, {
      method: "POST",
      body: JSON.stringify({ google: { clientId: "google-client-inv", clientSecret: "google-secret-inv" } }),
    });
    await fetch(`${providers}/__attachment`, {
      method: "POST",
      body: JSON.stringify({ messageId: "m1", name: "kiln-0501.txt", content: KILN("KC-0501") }),
    });
    await A.json("PUT", "/api/connectors/apps", {
      provider: "google",
      clientId: "google-client-inv",
      clientSecret: "google-secret-inv",
    });
    const gmail = await signInto(A, "gmail", "Accounts inbox");
    ids.gmail = gmail.id;
    const drive = await signInto(A, "google_drive", "Shared drive");
    ids.drive = drive.id;
    const src = await C.json("GET", "/api/invoices/sources");
    expect(src.sources.map((s: any) => [s.name, s.family, s.status])).toEqual(
      expect.arrayContaining([
        ["Accounts inbox", "mail", "ready"],
        ["Shared drive", "files", "ready"],
      ]),
    );

    // As the member, with the default (read) scope; get_attachment is a read tool.
    const r = await C.json("POST", "/api/invoices/import", { connectorId: gmail.id });
    expect(r.found).toBe(2); // kiln-0501.txt and list.pdf
    const kiln = r.added.find((i: any) => i.filename === "kiln-0501.txt");
    expect(kiln).toMatchObject({ source: "mail", invoiceNo: "KC-0501", status: "ready" });
    expect(kiln.sourceRef).toBe(`${gmail.id}:m1:kiln-0501.txt`);
    const pdf = r.added.find((i: any) => i.filename === "list.pdf");
    expect(pdf.status).toBe("failed"); // the fake's bytes are not a real PDF
    const again = await C.json("POST", "/api/invoices/import", { connectorId: gmail.id });
    expect(again).toMatchObject({ added: [], skipped: 2 });

    const f = await A.json("POST", "/api/invoices/import", { connectorId: drive.id });
    const notes = f.added.find((i: any) => i.filename === "notes.txt");
    expect(notes.source).toBe("files");
    expect(notes.status).toBe("review");
    expect(notes.checks.some((c: any) => c.key === "is_invoice")).toBe(true);
    expect((await A.post(`/api/invoices/${notes.id}/decision`, { decision: "approve" })).status).toBe(409);
    await A.json("POST", `/api/invoices/${notes.id}/decision`, { decision: "reject", reason: "Not an invoice" });

    const calls = async (id: string) => (await A.json("GET", `/api/activity?connector=${id}`)).activity;
    const g = await calls(gmail.id);
    const att = g.find((a: any) => a.detail.tool === "get_attachment" && a.detail.status === "ok");
    expect(att.actorEmail).toBe("cy@inv-a.example");
    expect((await calls(drive.id)).some((a: any) => a.detail.tool === "download_file")).toBe(true);
    // The activity log never holds the file bytes.
    expect(JSON.stringify(g)).not.toContain(Buffer.from(KILN("KC-0501")).toString("base64").slice(0, 40));
  });

  it("an industry pack switches on what it includes, applies settings, and puts them back on removal", async () => {
    await A.json("PATCH", `/api/connectors/${ids.gmail}`, {
      usedBy: ["email_triage"],
      triageCategories: ["Billing", "Ignore"],
    });
    expect((await C.del("/api/packs/law")).status).toBe(403);
    const r = await A.json("POST", "/api/packs/law", undefined, 201);
    expect(r.installed).toEqual(["docqa", "email", "law"]);
    const triage = async () => (await A.json("GET", `/api/connectors/${ids.gmail}`)).connector.config.triageCategories;
    expect(await triage()).toEqual(["New client", "Existing matter", "Court", "Billing", "Ignore"]);
    const law = await A.json("GET", "/api/packs/law");
    expect(law.items.map((i: any) => [i.kind, i.name])).toEqual(
      expect.arrayContaining([
        ["bot", "Deadline Watch"],
        ["prompt", "Clause summary"],
        ["template", "Engagement letter"],
      ]),
    );
    expect(law.items.find((i: any) => i.kind === "bot").meta.status).toBe("waiting_for_bots");
    const packs = (await A.json("GET", "/api/packs")).packs;
    expect(packs.find((p: any) => p.id === "email").includedBy).toBe("law");

    await A.json("DELETE", "/api/packs/law");
    expect(await triage()).toEqual(["Billing", "New enquiry", "Existing customer", "Support", "Ignore"]); // the email pack's
    await A.json("DELETE", "/api/packs/email");
    expect(await triage()).toEqual(["Billing", "Ignore"]); // as the office had it
    expect((await A.json("GET", "/api/packs/law")).items).toEqual([]);
    expect((await A.del("/api/packs/law")).status).toBe(404);
  });

  it("Scribe switches on and off from its card; the clinic set-up turns Scribe on too", async () => {
    expect((await C.post("/api/packs/scribe")).status).toBe(403);
    const on = await A.json("POST", "/api/packs/scribe", undefined, 201);
    expect(on.installed).toEqual(["scribe"]);
    const scribe = async () => (await A.json("GET", "/api/packs")).packs.find((p: any) => p.id === "scribe");
    expect((await scribe()).installed).toBe(true);
    await A.json("DELETE", "/api/packs/scribe");
    expect((await scribe()).installed).toBe(false);

    const clinic = await A.json("POST", "/api/packs/clinic", undefined, 201);
    expect(clinic.installed).toEqual(expect.arrayContaining(["scribe", "clinic"]));
    expect((await scribe()).includedBy).toBe("clinic");
    await A.json("DELETE", "/api/packs/clinic");
    await A.json("DELETE", "/api/packs/scribe");
    if ((await A.json("GET", "/api/packs")).packs.find((p: any) => p.id === "email").installed) {
      await A.json("DELETE", "/api/packs/email");
    }
    expect((await scribe()).installed).toBe(false);
  });

  it("the accounting pack sets categories and account codes used by the export", async () => {
    await A.json("POST", "/api/packs/accounting", undefined, 201);
    const s = (await A.json("GET", "/api/invoices/settings")).settings;
    expect(s.categories).toContain("Couriers and postage");
    expect(s.accounts["Client hospitality"]).toBe("6200");
    expect((await C.req("PUT", "/api/invoices/settings", { taxCode: "x" })).status).toBe(403);
    await A.json("PUT", "/api/invoices/settings", { taxCode: "20% (VAT on Expenses)", dateFormat: "dmy" });
    const r = await upload(A, "scan_0502.txt", KILN("KC-2301"));
    await A.json("POST", `/api/invoices/${r.invoice.id}/decision`, { decision: "approve" });
    const x = await A.json("POST", "/api/invoices/exports", { format: "csv" }, 201);
    const rows = csvRows(await (await A.get(`/api/invoices/exports/${x.id}`)).text());
    expect(rows[1]).toBe(
      "KILN & CO CATERING,KC-2301,09/12/2026,23/12/2026,GBP,260.00,52.00,312.00,Client hospitality,6200,scan_0502.txt",
    );
  });

  it("settings: region defaults, account per category; Xero gets real quantities, tax type, account and dates", async () => {
    expect((await C.req("PUT", "/api/invoices/settings", { region: "US" })).status).toBe(403);
    expect((await A.req("PUT", "/api/invoices/settings", { region: "Narnia" })).status).toBe(400);
    expect((await A.req("PUT", "/api/invoices/settings", { dateFormat: "yy" })).status).toBe(400);
    // The tax code saved earlier (one code for both files) applies to Xero until the country changes.
    let s = (await A.json("GET", "/api/invoices/settings")).settings;
    expect(s).toMatchObject({ region: "KE", xeroTaxType: "20% (VAT on Expenses)", dateFormat: "dmy" });
    s = (await A.json("PUT", "/api/invoices/settings", { region: "US", dateFormat: "auto" })).settings;
    expect(s).toMatchObject({
      region: "US",
      xeroTaxType: "Tax on Purchases",
      xeroZeroTaxType: "Tax Exempt",
      qbTaxCode: "",
    });
    s = (
      await A.json("PUT", "/api/invoices/settings", {
        qbAccounts: { "Office supplies": "Office Supplies & Software", Empty: "" },
      })
    ).settings;
    expect(s.qbAccounts).toEqual({ "Office supplies": "Office Supplies & Software" });
    expect(s.accounts["Office supplies"]).toBe("6100"); // from the accounting pack

    const r = await upload(
      A,
      "TEST-invoice-0042.txt",
      `NAIROBI DENTAL SUPPLIES LTD
Invoice no: TEST-INV-0042
Date: 2026-12-10
Due: 2026-12-24
Currency: KES
- Nitrile gloves (box of 100)   10 x 850.00   8,500.00
- Composite resin kit   2 x 6,200.00   12,400.00
Subtotal: 20,900.00
Tax 16%: 3,344.00
Total: 24,244.00
`,
    );
    expect(r.invoice.lines).toEqual([
      { description: "Nitrile gloves (box of 100)", quantity: 10, unitPrice: 850, amount: 8500 },
      { description: "Composite resin kit", quantity: 2, unitPrice: 6200, amount: 12400 },
    ]);
    await A.json("PATCH", `/api/invoices/${r.invoice.id}`, { category: "Office supplies" });
    await A.json("POST", `/api/invoices/${r.invoice.id}/decision`, { decision: "approve" });
    const x = await A.json("POST", "/api/invoices/exports", { format: "xero" }, 201);
    const rows = csvRows(await (await A.get(`/api/invoices/exports/${x.id}`)).text());
    const head = rows[0]!.split(",");
    const at = (row: string, h: string) => row.split(",")[head.indexOf(h)];
    expect(rows).toHaveLength(3);
    expect(rows.slice(1).map((l) => [at(l, "*Quantity"), at(l, "*UnitAmount"), at(l, "TaxAmount")])).toEqual([
      ["10", "850.00", "1360.00"],
      ["2", "6200.00", "1984.00"],
    ]);
    expect(at(rows[1]!, "*TaxType")).toBe("Tax on Purchases");
    expect(at(rows[1]!, "*AccountCode")).toBe("6100");
    expect(at(rows[1]!, "*InvoiceDate")).toBe("12/10/2026"); // a US organisation reads month first
    expect((await A.json("GET", `/api/invoices/${r.invoice.id}`)).invoice).toMatchObject({
      status: "exported",
      exportId: x.id,
    });
    // Put the workspace back as the earlier tests had it.
    await A.json("PUT", "/api/invoices/settings", { region: "KE", dateFormat: "dmy" });
  });

  it("an OCR scan goes through the parser", async () => {
    const r = await upload(A, "invoice.png", readFileSync(path.join(FIX, "invoice.png")));
    expect(r.invoice.text).toMatch(/KC-?2291/);
    expect(["review", "ready"]).toContain(r.invoice.status);
  });

  it("isolation: B cannot list, read, edit, decide, download or export A's invoices", async () => {
    await B.json("POST", "/api/packs/invoices", undefined, 201);
    expect((await B.json("GET", "/api/invoices")).invoices).toEqual([]);
    expect((await B.json("GET", "/api/invoices/exports")).exports).toEqual([]);
    expect((await B.json("GET", "/api/invoices/sources")).sources).toEqual([]);
    for (const id of [ids.clean, ids.smudged, ids.third]) {
      expect((await B.get(`/api/invoices/${id}`)).status).toBe(404);
      expect((await B.get(`/api/invoices/${id}/file`)).status).toBe(404);
      expect((await B.patch(`/api/invoices/${id}`, { tax: 1 })).status).toBe(404);
      expect((await B.post(`/api/invoices/${id}/decision`, { decision: "reject" })).status).toBe(404);
      expect((await B.del(`/api/invoices/${id}`)).status).toBe(404);
    }
    expect((await B.get(`/api/invoices/exports/${exportId}`)).status).toBe(404);
    expect((await B.post("/api/invoices/import", { connectorId: ids.gmail })).status).toBe(404);
    expect((await B.post("/api/invoices/exports", { format: "csv" })).status).toBe(409);
    // A's invoices are untouched.
    expect((await A.json("GET", `/api/invoices/${ids.smudged}`)).invoice.status).toBe("exported");
    // Uninstalling in B leaves A's packs alone.
    await B.json("DELETE", "/api/packs/invoices");
    expect((await A.json("GET", "/api/invoices")).enabled).toBe(true);
  });

  it("deleting an invoice removes its file and its row; exported ones are kept and listed as exported", async () => {
    const r = await upload(A, "spare.txt", KILN("KC-9999"));
    expect((await A.del(`/api/invoices/${ids.clean}`)).status).toBe(409);
    await A.json("DELETE", `/api/invoices/${r.invoice.id}`);
    expect((await A.get(`/api/invoices/${r.invoice.id}/file`)).status).toBe(404);
    expect((await A.get(`/api/invoices/${r.invoice.id}`)).status).toBe(404);
    const list = (await A.json("GET", "/api/invoices")).invoices;
    expect(list.some((i: any) => i.id === r.invoice.id)).toBe(false);
    expect(list.find((i: any) => i.id === ids.clean)).toMatchObject({ status: "exported" });
    expect(list.find((i: any) => i.id === ids.clean).exportId).toBe(exportId);
    const log = (await A.json("GET", "/api/activity")).activity;
    expect(log.some((a: any) => a.action === "invoice.delete" && a.targetId === r.invoice.id)).toBe(true);
  });
});
