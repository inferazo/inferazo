import { readFileSync } from "node:fs";
import path from "node:path";
import { ragDocumentIndex, StubGateway, WorkspaceDocsGateway } from "@inferazo/bots";
import { createDb, type Db, visibleKnowledgeIds, withSpaceScope } from "@inferazo/db";
import { createEmbeddingsClient } from "@inferazo/models";
import { TenantVectorStore } from "@inferazo/rag";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { T } from "./env";
import { type Client, FIX, newTenant, signIn, uploadFile } from "./helpers";

/**
 * Documents follow spaces (docs/guides/chat.md, docs/admin/spaces.md): a file uploaded in the Finance space is not
 * listed, searched, cited, opened or downloaded by a member who is not in Finance, through any path: the Documents
 * page and its API, Search, Ask's answers and citations, the public API (list, read, chat completions with
 * workspace documents) and a bot's workspace documents tool. A General file stays visible to everyone. Admins follow
 * the same rule as for other space content: they see Finance's file only while working in Finance.
 */
const saas = inject("saas");
const base = saas.APP_URL as string;
const outbox = saas.MAIL_OUTBOX_DIR as string;

const v1 = (key: string, method: string, p: string, body?: unknown) =>
  fetch(`${base}/api/v1${p}`, {
    method,
    headers: { authorization: `Bearer ${key}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });

const LEASE_Q = "What notice period does the lease require?";

let ann: Client;
let sam: Client;
let tenant = "";
let general = "";
let finance = "";
let finDoc = "";
let genDoc = "";
let app: { db: Db; pool: pg.Pool };
let owner: pg.Client;

const use = (c: Client, spaceId: string) => c.json("POST", "/api/spaces/current", { spaceId });
const listed = async (c: Client) => (await c.json("GET", "/api/documents")).documents.map((d: any) => d.id);

beforeAll(async () => {
  ({ c: ann, tenantId: tenant } = await newTenant(base, outbox, "ann@docspaces.example", "Doc Spaces"));
  await ann.json("POST", "/api/admin/invitations", { email: "sam@docspaces.example", role: "member" }, 201);
  sam = await signIn(base, outbox, "sam@docspaces.example");
  const { invitations } = await ann.json("GET", "/api/admin/members");
  await sam.json("POST", "/api/invitations/accept", { id: invitations[0].id });
  general = (await ann.json("GET", "/api/spaces")).current;
  finance = (await ann.json("POST", "/api/spaces", { name: "Finance", kind: "team" }, 201)).id;
  await use(ann, finance);
  finDoc = (await uploadFile(ann, path.join(FIX, "lease.pdf"), "finance-lease.pdf")).document.id;
  await use(ann, general);
  genDoc = (await uploadFile(ann, path.join(FIX, "policy.docx"), "office-policy.docx")).document.id;
  app = createDb(saas.DATABASE_URL as string, 2);
  owner = new pg.Client({ connectionString: T.ownerUrlFor("iz_saas") });
  await owner.connect();
});

afterAll(async () => {
  await owner?.end();
  await app?.pool.end();
});

describe("documents follow spaces", () => {
  it("lists, opens and downloads a space's document only inside that space", async () => {
    // Sam (General only) and Ann while in General: the General file, never Finance's.
    for (const c of [sam, ann]) {
      expect(await listed(c)).toEqual([genDoc]);
      await c.json("GET", `/api/documents/${finDoc}`, undefined, 404);
      expect((await c.get(`/api/documents/${finDoc}/file`)).status).toBe(404);
      expect((await c.del(`/api/documents/${finDoc}`)).status).toBe(404);
    }
    // A workspace-wide (General) document is everyone's, as before.
    expect((await sam.get(`/api/documents/${genDoc}/file`)).status).toBe(200);
    // Sam can't switch into Finance.
    await sam.json("POST", "/api/spaces/current", { spaceId: finance }, 404);
    // Ann in Finance sees and downloads it (and not the General one).
    await use(ann, finance);
    expect(await listed(ann)).toEqual([finDoc]);
    const f = await ann.get(`/api/documents/${finDoc}/file`);
    expect(f.status).toBe(200);
    expect(
      Buffer.from(await f.arrayBuffer())
        .subarray(0, 4)
        .toString(),
    ).toBe("%PDF");
    await use(ann, general);
  });

  it("search finds the file name only in its space", async () => {
    const names = async (c: Client) => JSON.stringify(await c.json("GET", "/api/search?q=lease"));
    expect(await names(sam)).not.toContain("finance-lease.pdf");
    expect(await names(ann)).not.toContain("finance-lease.pdf");
    await use(ann, finance);
    expect(await names(ann)).toContain("finance-lease.pdf");
    await use(ann, general);
  });

  it("Ask answers and cites from the space's documents only", async () => {
    for (const c of [sam, ann]) {
      const r = await c.json("POST", "/api/ask", { question: LEASE_Q, mode: "documents" });
      expect(r.message.citations.map((x: any) => x.documentId)).not.toContain(finDoc);
      expect(JSON.stringify(r)).not.toContain("90 days");
      expect(JSON.stringify(r)).not.toContain("finance-lease.pdf");
    }
    await use(ann, finance);
    const r = await ann.json("POST", "/api/ask", { question: LEASE_Q, mode: "documents" });
    expect(r.message.citations[0]).toMatchObject({ documentId: finDoc, filename: "finance-lease.pdf" });
    // The chat is Finance's: back in General it is not listed, so its citations can't be opened there.
    await use(ann, general);
    expect((await ann.json("GET", "/api/chats")).chats.map((c: any) => c.id)).not.toContain(r.chatId);
  });

  it("the public API: a key works in its own space's documents only", async () => {
    const generalKey = (
      await ann.json("POST", "/api/settings/api-keys", { name: "General key", scopes: ["chat", "documents"] }, 201)
    ).key;
    await use(ann, finance);
    const financeKey = (
      await ann.json("POST", "/api/settings/api-keys", { name: "Finance key", scopes: ["chat", "documents"] }, 201)
    ).key;
    await use(ann, general);

    const ids = async (key: string) =>
      (await (await v1(key, "GET", "/documents")).json()).documents.map((d: any) => d.id);
    expect(await ids(generalKey)).toEqual([genDoc]);
    expect(await ids(financeKey)).toEqual([finDoc]);
    expect((await v1(generalKey, "GET", `/documents/${finDoc}`)).status).toBe(404);
    expect((await v1(generalKey, "DELETE", `/documents/${finDoc}`)).status).toBe(404);

    const ask = async (key: string) =>
      (
        await v1(key, "POST", "/chat/completions", {
          use_workspace_documents: true,
          messages: [{ role: "user", content: LEASE_Q }],
        })
      ).json();
    const g = await ask(generalKey);
    expect((g.citations ?? []).map((c: any) => c.documentId ?? c.document_id)).not.toContain(finDoc);
    expect(JSON.stringify(g)).not.toContain("90 days");
    const f = await ask(financeKey);
    expect(JSON.stringify(f.citations)).toContain(finDoc);
  });

  it("a bot's workspace documents tool searches and reads its run's space only", async () => {
    // Wired exactly as apps/worker/src/deps.ts documentIndex(): the server's own index, limited by the space scope
    // the broker sets for a run (withSpaceScope(run.space_id)).
    const store = new TenantVectorStore({
      url: T.qdrant,
      collection: saas.QDRANT_COLLECTION as string,
      dim: 768,
      visibleDocumentIds: (t) => visibleKnowledgeIds(app.db, t),
    });
    const emb = createEmbeddingsClient({ baseUrl: T.embedder, model: "BAAI/bge-base-en-v1.5" });
    const docs = new WorkspaceDocsGateway(new StubGateway(), ragDocumentIndex({ embed: (t) => emb.embed(t), store }));
    const ctx = { tenantId: tenant, botId: "b", runId: "r", actor: "bot:b" };
    const search = (space: string) =>
      withSpaceScope(space, () =>
        docs.callTool(ctx, "workspace.search_documents", { query: "lease notice period", limit: 10 }),
      );

    const inGeneral = await search(general);
    expect(inGeneral.content).not.toContain("finance-lease.pdf");
    const inFinance = await search(finance);
    expect(inFinance.content).toContain("finance-lease.pdf");
    // A Finance passage id, read from a General run, is not found.
    const id = /\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/.exec(inFinance.content)?.[1];
    expect(id).toBeTruthy();
    const read = await withSpaceScope(general, () => docs.callTool(ctx, "workspace.read_passage", { id }));
    expect(read.isError).toBe(true);
    expect(
      (await withSpaceScope(finance, () => docs.callTool(ctx, "workspace.read_passage", { id }))).content,
    ).toContain("90");
  });

  it("an upload's 'New document' routines are those of its own space", async () => {
    // A routine shared into Finance from General must not hear of Finance's files (it would learn the file name).
    await use(ann, general);
    const bot = (await ann.json("POST", "/api/bots", { name: "Filer", instructions: "File things." }, 201)).bot;
    const rt = (
      await ann.json(
        "POST",
        "/api/bots/routines",
        { botId: bot.id, name: "On upload", instructions: "Note it.", trigger: "document.new", config: {} },
        201,
      )
    ).routine;
    await ann.json("POST", "/api/spaces/shares", { type: "routine", id: rt.id, spaceId: finance }, 201);
    const heard = async () =>
      Number(
        (await owner.query("select count(*)::int as n from trigger_events where routine_id = $1", [rt.id])).rows[0].n,
      );
    const upload = async (name: string) => {
      const fd = new FormData();
      fd.append("file", new Blob([readFileSync(path.join(FIX, "lease.pdf"))]), name);
      await ann.json("POST", "/api/documents", fd, 201);
    };
    await use(ann, finance);
    await upload("finance-lease-2.pdf");
    expect(await heard()).toBe(0);
    await use(ann, general);
    await upload("general-lease.pdf");
    expect(await heard()).toBe(1);
  });
});
