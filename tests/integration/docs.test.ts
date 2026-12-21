import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DocsGateway, StubGateway } from "@inferazo/bots";
import { LocalStorage } from "@inferazo/core";
import { createDb, type Db, docSuggestions, docs, withTenant } from "@inferazo/db";
import { parseDocument } from "@inferazo/rag";
import { and, eq } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { T } from "./env";
import { type Client, fakeRequests, inviteLink, newTenant, signIn } from "./helpers";

/**
 * Docs: documents people and bots make. Over HTTP on the hosted-trial server: create, save with versions and a
 * conflict check, restore, comments, sharing and who may edit, edit by asking (tracked changes accepted one by one),
 * export to Word/PDF/Markdown and Create with AI (Word/Excel/PowerPoint) — every file opened again by the parser —, the
 * Library, the brand, the knowledge (Ask sees a shared doc, never a private one) and isolation between workspaces.
 * Then the bots' docs.* tools against the database and the parser service.
 */
const env = inject("saas");
const fake = inject("fakeLlm");
const base = env.APP_URL as string;
const outbox = env.MAIL_OUTBOX_DIR as string;

let A: Client; // owner of workspace A
let M: Client; // member of workspace A
let C: Client; // owner of workspace C
let tenantA = "";

async function bytes(c: Client, p: string) {
  const r = await c.get(p);
  expect(r.status, p).toBe(200);
  return { data: new Uint8Array(await r.arrayBuffer()), type: r.headers.get("content-type") ?? "", r };
}

beforeAll(async () => {
  ({ c: A, tenantId: tenantA } = await newTenant(base, outbox, "dora@docs-a.example", "Docs A"));
  ({ c: C } = await newTenant(base, outbox, "carl@docs-c.example", "Docs C"));
  await A.json("POST", "/api/admin/invitations", { email: "mo@docs-a.example", role: "member" }, 201);
  M = await signIn(base, outbox, "mo@docs-a.example");
  await M.json("POST", "/api/invitations/accept", { id: inviteLink(outbox, "mo@docs-a.example") });
});

describe("docs over HTTP", () => {
  let id = "";
  const body1 = "# Plan\n\nLong paragraph that goes on and on.\n\nThe Zanzibar clause covers late fees.\n";

  it("creates a private doc and keeps versions; a stale save is refused", async () => {
    const r = await A.json("POST", "/api/library/docs", { title: "Plan", body: body1 }, 201);
    id = r.doc.id;
    expect(r.doc).toMatchObject({ visibility: "private", version: 1, canEdit: true, canManage: true });
    const s = await A.json("PUT", `/api/library/docs/${id}`, { body: `${body1}\nMore.\n`, baseVersion: 1 });
    expect(s.doc.version).toBe(2);
    // Someone editing version 1 again is told to reload.
    const stale = await A.put(`/api/library/docs/${id}`, { body: "lost", baseVersion: 1 });
    expect(stale.status).toBe(409);
    const v = await A.json("GET", `/api/library/docs/${id}/versions`);
    expect(v.versions.map((x: any) => [x.version, x.note])).toEqual([
      [2, "saved"],
      [1, "created"],
    ]);
    expect((await A.json("GET", `/api/library/docs/${id}/versions/1`)).body).toBe(body1);
    const back = await A.json("POST", `/api/library/docs/${id}/versions/1`);
    expect(back.doc).toMatchObject({ version: 3, body: body1 });
  });

  it("a private doc is invisible to members and to other workspaces", async () => {
    expect((await M.get(`/api/library/docs/${id}`)).status).toBe(404);
    expect((await C.get(`/api/library/docs/${id}`)).status).toBe(404);
    expect((await C.put(`/api/library/docs/${id}`, { body: "x", baseVersion: 3 })).status).toBe(404);
    expect((await C.del(`/api/library/docs/${id}`)).status).toBe(404);
    expect((await M.json("GET", "/api/library/docs")).docs).toEqual([]);
    const lib = await M.json("GET", "/api/library?type=doc");
    expect(lib.items).toEqual([]);
  });

  it("Ask never sees a private doc; once shared, it does (the knowledge)", async () => {
    await fetch(`${fake}/__reset`);
    await M.json("POST", "/api/ask", { question: "What does the Zanzibar clause cover?", mode: "documents" });
    expect(JSON.stringify(await fakeRequests(fake))).not.toContain("Zanzibar clause covers late fees");
    const sh = await A.json("PUT", `/api/library/docs/${id}/share`, {
      visibility: "workspace",
      workspaceCanEdit: false,
    });
    expect(sh.doc).toMatchObject({ visibility: "workspace", inKnowledge: true });
    await fetch(`${fake}/__reset`);
    const ans = await M.json("POST", "/api/ask", {
      question: "What does the Zanzibar clause cover?",
      mode: "documents",
    });
    expect(JSON.stringify(await fakeRequests(fake))).toContain("Zanzibar clause covers late fees");
    expect(JSON.stringify(ans)).toContain("Plan");
    // Workspace C's Ask never sees it.
    await fetch(`${fake}/__reset`);
    await C.json("POST", "/api/ask", { question: "What does the Zanzibar clause cover?", mode: "documents" });
    expect(JSON.stringify(await fakeRequests(fake))).not.toContain("Zanzibar");
  });

  it("members read and comment on a shared doc; editing follows 'members can edit'", async () => {
    const g = await M.json("GET", `/api/library/docs/${id}`);
    expect(g.doc).toMatchObject({ canEdit: false, canManage: false });
    expect((await M.put(`/api/library/docs/${id}`, { body: "mine", baseVersion: g.doc.version })).status).toBe(403);
    expect((await M.put(`/api/library/docs/${id}/share`, { visibility: "private" })).status).toBe(403);
    expect((await M.del(`/api/library/docs/${id}`)).status).toBe(403);
    const c = await M.json(
      "POST",
      `/api/library/docs/${id}/comments`,
      { body: "Check the fee", quote: "late fees" },
      201,
    );
    expect((await M.patch(`/api/library/docs/${id}/comments/${c.id}`, { resolved: true })).status).toBe(403);
    await A.json("PATCH", `/api/library/docs/${id}/comments/${c.id}`, { resolved: true });
    const after = await A.json("GET", `/api/library/docs/${id}`);
    expect(after.comments).toMatchObject([{ body: "Check the fee", quote: "late fees", resolved: true }]);
    await A.json("PUT", `/api/library/docs/${id}/share`, { workspaceCanEdit: true });
    const g2 = await M.json("GET", `/api/library/docs/${id}`);
    expect(g2.doc.canEdit).toBe(true);
    await M.json("PUT", `/api/library/docs/${id}`, {
      body: g2.doc.body,
      title: "Plan (edited)",
      baseVersion: g2.doc.version,
    });
    await M.json("DELETE", `/api/library/docs/${id}/comments/${c.id}`);
  });

  it("edit by asking proposes tracked changes; only the accepted ones apply", async () => {
    const r = await A.json("POST", `/api/library/docs/${id}/ask-edit`, {
      instruction: "shorten the long paragraph and add a fees table",
    });
    const s = r.suggestion;
    expect(s.changes).toHaveLength(2);
    expect(s.changes[0]).toMatchObject({ before: ["Long paragraph that goes on and on."], after: ["Short."] });
    const before = (await A.json("GET", `/api/library/docs/${id}`)).doc;
    expect(before.body).toContain("Long paragraph"); // nothing changed yet
    const done = await A.json("POST", `/api/library/docs/${id}/suggestions/${s.id}`, { accept: [s.changes[1].id] });
    expect(done.doc.body).toContain("Long paragraph");
    expect(done.doc.body).toContain("| Setup | 100 |");
    expect(done.doc.version).toBe(before.version + 1);
    expect((await A.post(`/api/library/docs/${id}/suggestions/${s.id}`, { accept: [] })).status).toBe(409);
    // A suggestion made on an older version can't be applied.
    const r2 = await A.json("POST", `/api/library/docs/${id}/ask-edit`, { instruction: "shorten it" });
    const cur = (await A.json("GET", `/api/library/docs/${id}`)).doc;
    await A.json("PUT", `/api/library/docs/${id}`, { body: `${cur.body}\nNew line.\n`, baseVersion: cur.version });
    const late = await A.post(`/api/library/docs/${id}/suggestions/${r2.suggestion.id}`, { accept: [0] });
    expect(late.status).toBe(409);
  });

  it("exports to Word, PDF and Markdown that the parser opens; other workspaces can't", async () => {
    for (const f of ["docx", "pdf", "md"]) {
      const { data, r } = await bytes(A, `/api/library/docs/${id}/export?format=${f}`);
      expect(r.headers.get("content-disposition")).toContain(`.${f}"`);
      const parsed = await parseDocument(T.parser, `x.${f}`, data);
      const text = parsed.pages.map((p) => p.text).join("\n");
      expect(text, f).toContain("Plan (edited)");
      expect(text, f).toContain("Zanzibar clause");
    }
    expect((await A.get(`/api/library/docs/${id}/export?format=exe`)).status).toBe(400);
    expect((await C.get(`/api/library/docs/${id}/export?format=docx`)).status).toBe(404);
  });

  it("the brand is admin-only and goes into files", async () => {
    expect((await M.put("/api/settings/brand", { color: "#112233" })).status).toBe(403);
    expect((await A.put("/api/settings/brand", { color: "red" })).status).toBe(400);
    expect((await A.put("/api/settings/brand", { logo: "aGVsbG8=" })).status).toBe(400);
    const b = await A.json("PUT", "/api/settings/brand", { name: "Docs A LLP", color: "#112233", font: "Georgia" });
    expect(b.brand).toMatchObject({ name: "Docs A LLP", color: "#112233", font: "Georgia" });
    const { data } = await bytes(A, `/api/library/docs/${id}/export?format=docx`);
    const { unzipSync, strFromU8 } = await import("fflate");
    const styles = strFromU8(unzipSync(data)["word/styles.xml"]!);
    expect(styles).toContain("Georgia");
    expect(styles).toContain("112233");
    expect((await C.json("GET", "/api/settings/brand")).brand.name).toBe("");
  });

  let fileIds: string[] = [];
  it("Create with AI makes Word, Excel and PowerPoint files that the parser opens", async () => {
    const out: Record<string, any> = {};
    for (const format of ["docx", "xlsx", "pptx"]) {
      const r = await M.json("POST", "/api/doc-files", { prompt: "A letter for a new tax client", format }, 201);
      out[format] = r.file;
      const { data } = await bytes(M, r.file.url);
      const parsed = await parseDocument(T.parser, r.file.filename, data);
      const text = parsed.pages.map((p) => p.text).join("\n");
      if (format === "docx") expect(text).toContain("We will prepare your tax return.");
      if (format === "xlsx") expect(parsed.pages[0]!.tables[0]![1]).toEqual(["Rent", "1000"]);
      if (format === "pptx") expect(text).toContain("Market ready");
    }
    fileIds = Object.values(out).map((f) => f.id);
    expect((await M.post("/api/doc-files", { prompt: "a broken spec please", format: "docx" })).status).toBe(422);
    expect((await M.post("/api/doc-files", { prompt: "x", format: "exe" })).status).toBe(400);
    // In the Library, for everyone in the workspace; never in another workspace.
    const lib = await A.json("GET", "/api/library?type=file");
    expect(lib.items.map((i: any) => i.id).sort()).toEqual([...fileIds].sort());
    expect((await C.json("GET", "/api/library?type=file")).items).toEqual([]);
    expect((await C.get(`/api/doc-files/${fileIds[0]}/file`)).status).toBe(404);
    expect((await C.del(`/api/doc-files/${fileIds[0]}`)).status).toBe(404);
  });

  it("a member deletes only their own files; the activity log names actions, not content", async () => {
    const saved = await A.json("POST", `/api/library/docs/${id}/export`, { format: "pdf" }, 201);
    expect((await M.del(`/api/doc-files/${saved.file.id}`)).status).toBe(403);
    await M.json("DELETE", `/api/doc-files/${fileIds[0]}`);
    await A.json("DELETE", `/api/doc-files/${saved.file.id}`);
    const owner = new pg.Client({ connectionString: T.ownerUrlFor("iz_saas") });
    await owner.connect();
    try {
      const log = await owner.query(
        "SELECT action, detail::text AS d FROM activity_log WHERE tenant_id = $1 AND action LIKE 'doc.%'",
        [tenantA],
      );
      const actions = new Set(log.rows.map((r) => r.action));
      for (const a of [
        "doc.create",
        "doc.save",
        "doc.restore",
        "doc.share",
        "doc.comment",
        "doc.suggest",
        "doc.export",
      ])
        expect(actions.has(a), a).toBe(true);
      expect(JSON.stringify(log.rows)).not.toContain("Zanzibar");
    } finally {
      await owner.end();
    }
  });

  it("deleting a doc takes it out of the knowledge", async () => {
    await A.json("DELETE", `/api/library/docs/${id}`);
    await fetch(`${fake}/__reset`);
    await M.json("POST", "/api/ask", { question: "What does the Zanzibar clause cover?", mode: "documents" });
    expect(JSON.stringify(await fakeRequests(fake))).not.toContain("Zanzibar clause covers late fees");
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Bots' docs.* tools

describe("bots' docs tools", () => {
  const TA = "docs-tool-a";
  const TB = "docs-tool-b";
  let owner: pg.Client;
  let app: { db: Db; pool: { end(): Promise<void> } };
  let gw: DocsGateway;
  let storage: LocalStorage;
  const indexed: string[] = [];
  const ctx = (tenantId: string) => ({ tenantId, botId: "b1", runId: "r1", actor: "bot:b1" });

  beforeAll(async () => {
    owner = new pg.Client({ connectionString: T.ownerUrlFor("iz_unit") });
    await owner.connect();
    for (const t of [TA, TB]) {
      await owner.query(
        "insert into organization (id, name, slug, created_at) values ($1, $1, $1, now()) on conflict do nothing",
        [t],
      );
      await owner.query(
        "insert into tenant_settings (tenant_id, plan, spend_cap_usd) values ($1, 'onprem', null) on conflict do nothing",
        [t],
      );
    }
    app = createDb(T.appUrl("iz_unit"), 3);
    storage = new LocalStorage(mkdtempSync(path.join(tmpdir(), "iz-docs-")));
    gw = new DocsGateway(new StubGateway(), {
      db: app.db,
      parserUrl: T.parser,
      files: storage,
      index: async (_t, d) => {
        indexed.push(d.id);
      },
    });
  });
  afterAll(async () => {
    await owner?.end();
    await app?.pool.end();
  });

  it("lists the docs tools ahead of the rest", async () => {
    const names = (await gw.listTools(TA)).map((t) => t.name);
    expect(names.slice(0, 5)).toEqual([
      "docs.create_file",
      "docs.create_doc",
      "docs.list_docs",
      "docs.read_doc",
      "docs.suggest_edit",
    ]);
  });

  it("create_file renders a real file into the tenant's storage", async () => {
    const r = await gw.callTool(ctx(TA), "docs.create_file", {
      format: "xlsx",
      title: "Q1 numbers",
      spec: { sheets: [{ name: "Q1", columns: ["Item", "Amount"], rows: [["Fees", 1200]] }] },
    });
    expect(r.isError).toBeFalsy();
    const fid = /doc-files\/([0-9a-f-]{36})\/file/.exec(r.content)?.[1];
    expect(fid).toBeTruthy();
    const data = await storage.get(TA, `tenants/${TA}/doc-files/${fid}/file`);
    const parsed = await parseDocument(T.parser, "q.xlsx", new Uint8Array(data));
    expect(parsed.pages[0]!.tables[0]).toEqual([
      ["Item", "Amount"],
      ["Fees", "1200"],
    ]);
    const bad = await gw.callTool(ctx(TA), "docs.create_file", { format: "pptx", title: "x", spec: { slides: [] } });
    expect(bad).toMatchObject({ isError: true });
    expect(bad.content).toContain("slides");
  });

  it("create_doc makes a workspace doc and indexes it; a bot never sees private drafts", async () => {
    const r = await gw.callTool(ctx(TA), "docs.create_doc", { title: "Runbook", markdown: "# Runbook\n\nStep one.\n" });
    const id = /id ([0-9a-f-]{36})/.exec(r.content)?.[1] ?? "";
    expect(indexed).toContain(id);
    await withTenant(app.db, TA, (tx) =>
      tx.insert(docs).values({
        id: crypto.randomUUID(),
        tenantId: TA,
        title: "Secret draft",
        body: "private",
        createdBy: "u1",
      }),
    );
    const list = await gw.callTool(ctx(TA), "docs.list_docs", {});
    expect(list.content).toContain("Runbook");
    expect(list.content).not.toContain("Secret draft");
    expect((await gw.callTool(ctx(TB), "docs.list_docs", {})).content).toContain("no Docs");
    expect((await gw.callTool(ctx(TB), "docs.read_doc", { id })).isError).toBe(true);
    expect((await gw.callTool(ctx(TA), "docs.read_doc", { id })).content).toContain("Step one.");

    // suggest_edit never changes the doc: it waits for a person.
    const s = await gw.callTool(ctx(TA), "docs.suggest_edit", {
      id,
      markdown: "# Runbook\n\nStep one, checked.\n",
      note: "clearer",
    });
    expect(s.content).toContain("Suggested 1 change");
    const [d] = await withTenant(app.db, TA, (tx) =>
      tx
        .select()
        .from(docs)
        .where(and(eq(docs.tenantId, TA), eq(docs.id, id))),
    );
    expect(d!.body).toBe("# Runbook\n\nStep one.\n");
    const pending = await withTenant(app.db, TA, (tx) =>
      tx.select().from(docSuggestions).where(eq(docSuggestions.tenantId, TA)),
    );
    expect(pending).toMatchObject([{ docId: id, status: "pending", createdBy: "bot:b1" }]);
    expect((await gw.callTool(ctx(TB), "docs.suggest_edit", { id, markdown: "x", note: "n" })).isError).toBe(true);
  });
});
