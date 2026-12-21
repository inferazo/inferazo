import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { strToU8, zipSync } from "fflate";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { T } from "./env";
import { type Client, inviteLink, newTenant, signIn } from "./helpers";

/**
 * Import from another assistant over HTTP on the Inferazo Cloud server, with small synthetic exports only
 * (tests/fixtures/assistant-import): preview stores nothing; the import makes the bot only after its instructions are
 * confirmed, puts memories into the bot's memory, chats in as read-only history and project files in as documents in
 * the chosen space; members and a workspace with the switch off are refused; another workspace sees none of it.
 */
const env = inject("saas");
const base = env.APP_URL as string;
const outbox = env.MAIL_OUTBOX_DIR as string;
const FIX = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../fixtures/assistant-import");
const claudeZip = zipSync(
  Object.fromEntries(
    ["conversations.json", "projects.json", "memories.json"].map((f) => [
      f,
      strToU8(readFileSync(path.join(FIX, "claude", f), "utf8")),
    ]),
  ),
);
const chatgptZip = zipSync({
  "conversations.json": strToU8(readFileSync(path.join(FIX, "chatgpt", "conversations.json"), "utf8")),
});

let A: Client;
let M: Client;
let C: Client;
let tenantA = "";
let owner: pg.Client;

function form(source: string, file: Uint8Array | null, extra: Record<string, string> = {}) {
  const fd = new FormData();
  fd.append("source", source);
  if (file) fd.append("file", new Blob([file as BlobPart]), "export.zip");
  for (const [k, v] of Object.entries(extra)) fd.append(k, v);
  return fd;
}

beforeAll(async () => {
  owner = new pg.Client({ connectionString: T.ownerUrlFor("iz_saas") });
  await owner.connect();
  ({ c: A, tenantId: tenantA } = await newTenant(base, outbox, "ida@import-a.example", "Import A"));
  ({ c: C } = await newTenant(base, outbox, "cal@import-c.example", "Import C"));
  await A.json("POST", "/api/admin/invitations", { email: "max@import-a.example", role: "member" }, 201);
  M = await signIn(base, outbox, "max@import-a.example");
  await M.json("POST", "/api/invitations/accept", { id: inviteLink(outbox, "max@import-a.example") });
});
afterAll(async () => {
  await owner.end();
});

describe("import from another assistant", () => {
  let preview: any;
  it("previews a Claude export without storing anything", async () => {
    const before = (await owner.query("select count(*)::int n from bots where tenant_id = $1", [tenantA])).rows[0].n;
    preview = await A.json("POST", "/api/import/assistant", form("claude", claudeZip));
    expect(preview.detected).toBe("claude");
    expect(preview.bots.map((b: any) => b.name)).toEqual(["Tax desk"]);
    expect(preview.chats).toHaveLength(1);
    expect(preview.chats[0]).not.toHaveProperty("messages.0");
    expect(preview.files.map((f: any) => f.name)).toEqual(["vat-rates.md", "notes.txt"]);
    expect(preview.files[1].warnings.length).toBeGreaterThan(0);
    expect(preview.memories.map((m: any) => m.text)).toContain("Prefers answers in bullet points.");
    expect(preview.spaces.length).toBeGreaterThan(0);
    const after = (await owner.query("select count(*)::int n from bots where tenant_id = $1", [tenantA])).rows[0].n;
    expect(after).toBe(before);
  });

  it("refuses members, unreadable files and other workspaces' nothing", async () => {
    await M.json("POST", "/api/import/assistant", form("claude", claudeZip), 403);
    const bad = await A.json("POST", "/api/import/assistant", form("claude", strToU8("not a zip at all")), 400);
    expect(bad.error).toMatch(/zip/);
  });

  it("imports only after the instructions are confirmed, into the chosen space", async () => {
    const pick = (confirmed: boolean) =>
      JSON.stringify({
        bot: { key: "p:proj-fixture-1", name: "Tax desk", instructions: preview.bots[0].instructions, confirmed },
        memories: preview.memories.map((m: any) => m.key),
        chats: preview.chats.map((c: any) => c.key),
        files: [preview.files[0].key],
        spaceId: preview.spaces[0].id,
      });
    const no = await A.json(
      "POST",
      "/api/import/assistant/save",
      form("claude", claudeZip, { pick: pick(false) }),
      400,
    );
    expect(no.code).toBe("confirm");
    const r = await A.json("POST", "/api/import/assistant/save", form("claude", claudeZip, { pick: pick(true) }), 201);
    expect(r).toMatchObject({ botName: "Tax desk", chats: 1, files: 1 });
    expect(r.memories).toBeGreaterThanOrEqual(3);
    const bot = (await owner.query("select instructions, space_id from bots where id = $1", [r.botId])).rows[0];
    expect(bot.instructions).toContain("You help the tax team");
    expect(bot.space_id).toBe(preview.spaces[0].id);
    const mem = await owner.query("select text, source_type from memories where owner_type = 'bot' and owner_id = $1", [
      r.botId,
    ]);
    expect(mem.rows.every((m) => m.source_type === "import")).toBe(true);
    expect(mem.rows.map((m) => m.text).join(" ")).not.toContain("sk-");
    const doc = await owner.query("select filename, status from documents where tenant_id = $1", [tenantA]);
    expect(doc.rows.map((d) => d.filename)).toContain("vat-rates.md");
    expect(doc.rows.map((d) => d.filename)).not.toContain("notes.txt");

    // The chat: mine, read-only, marked, never sent to a model.
    const chat = await A.json("GET", `/api/chats/${r.chatIds[0]}`);
    expect(chat.chat).toMatchObject({ readOnly: true, importedFrom: "claude", title: "Engagement letter wording" });
    expect(chat.messages.map((m: any) => m.role)).toEqual(["user", "assistant"]);
    const ask = await A.json("POST", "/api/ask", { question: "Continue", chatId: r.chatIds[0], mode: "general" }, 409);
    expect(ask.code).toBe("chat_imported");
    await M.json("GET", `/api/chats/${r.chatIds[0]}`, undefined, 404);
    await C.json("GET", `/api/chats/${r.chatIds[0]}`, undefined, 404);

    // A second import of the same project gets a free name.
    const again = await A.json(
      "POST",
      "/api/import/assistant/save",
      form("claude", claudeZip, { pick: pick(true) }),
      201,
    );
    expect(again.botName).toBe("Tax desk imported");
    const log = await owner.query(
      "select detail from activity_log where tenant_id = $1 and action = 'import.assistant' order by created_at",
      [tenantA],
    );
    expect(log.rows[0].detail).toMatchObject({ source: "claude", bot: "Tax desk", chats: 1 });
  });

  it("ChatGPT: chats without a bot; memories need a bot", async () => {
    const p = await A.json(
      "POST",
      "/api/import/assistant",
      form("chatgpt", chatgptZip, { memories: "Works at Fixture & Co" }),
    );
    expect(p.notes.join(" ")).toMatch(/no custom instructions/);
    const pick = (memories: string[]) =>
      JSON.stringify({ bot: null, memories, chats: p.chats.map((c: any) => c.key), spaceId: p.spaces[0].id });
    await A.json(
      "POST",
      "/api/import/assistant/save",
      form("chatgpt", chatgptZip, { memories: "Works at Fixture & Co", pick: pick([p.memories[0].key]) }),
      400,
    );
    const r = await A.json(
      "POST",
      "/api/import/assistant/save",
      form("chatgpt", chatgptZip, { memories: "Works at Fixture & Co", pick: pick([]) }),
      201,
    );
    expect(r).toMatchObject({ botId: null, chats: 2 });
    const list = await A.json("GET", "/api/chats");
    expect(list.chats.filter((c: any) => c.importedFrom === "chatgpt")).toHaveLength(2);
  });

  it("the admin switch turns it off", async () => {
    await A.json("PATCH", "/api/settings/tenant", { allowAssistantImport: false });
    const r = await A.json("POST", "/api/import/assistant", form("claude", claudeZip), 403);
    expect(r.code).toBe("import_off");
    await A.json("PATCH", "/api/settings/tenant", { allowAssistantImport: true });
  });
});
