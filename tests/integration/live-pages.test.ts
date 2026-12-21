import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { T } from "./env";
import { Client, inviteLink, newTenant, signIn } from "./helpers";

/**
 * Live pages over HTTP on the Inferazo Cloud server (docs/guides/pages.md "Live pages"): blocks are declarative JSON
 * checked on save; each block runs with the permissions of whoever opens the page (a member who can't see the data
 * gets refused, not the owner's rows); a form adds a row to a table made in Inferazo; a button starts a bot run that
 * only the presser can follow; a share link runs only the blocks the owner opened to it, as the owner, with tighter
 * rate limits; the admin switch turns it all off; another workspace sees none of it.
 */
const env = inject("saas");
const base = env.APP_URL as string;
const outbox = env.MAIL_OUTBOX_DIR as string;

let A: Client;
let M: Client;
let C: Client;
let owner: pg.Client;
let sourceId = "";
let botId = "";

const CSV = "client,amount,status\nKiln Ltd,1200,open\nSmith & Co,300,open\nBirch,80,paid\n";

beforeAll(async () => {
  owner = new pg.Client({ connectionString: T.ownerUrlFor("iz_saas") });
  await owner.connect();
  ({ c: A } = await newTenant(base, outbox, "lia@live-a.example", "Live A"));
  ({ c: C } = await newTenant(base, outbox, "cas@live-c.example", "Live C"));
  await A.json("POST", "/api/admin/invitations", { email: "moe@live-a.example", role: "member" }, 201);
  M = await signIn(base, outbox, "moe@live-a.example");
  await M.json("POST", "/api/invitations/accept", { id: inviteLink(outbox, "moe@live-a.example") });
  const fd = new FormData();
  fd.append("file", new Blob([CSV]), "Invoices.csv");
  sourceId = (await A.json("POST", "/api/data/sources", fd, 201)).source.id;
  botId = (await A.json("POST", "/api/bots", { name: "Invoice helper", instructions: "Answer briefly." }, 201)).bot.id;
});
afterAll(async () => {
  await owner.end();
});

describe("live pages", () => {
  let pageId = "";
  const open = { kind: "sql", sourceId: "", sql: "select client, amount from invoices where status = 'open'" };

  it("refuses scripts, unknown bindings and data the saver can't read", async () => {
    open.sourceId = sourceId;
    const bad = async (c: Client, blocks: unknown[], status = 400) =>
      c.json("POST", "/api/pages", { live: { title: "Bad", blocks } }, status);
    expect((await bad(A, [{ type: "html", html: "<script>alert(1)</script>" }])).code).toBe("live_blocks");
    await bad(A, [{ type: "table", source: { kind: "url", url: "https://example.com" } }]);
    await bad(A, [{ type: "button", label: "Go", action: { kind: "ask_bot", botId: "nope", prompt: "x" } }]);
    await bad(A, [{ type: "table", source: { kind: "sql", sourceId, sql: "delete from invoices" } }]);
    // M can't use A's private source, so M can't build on it.
    await bad(M, [{ type: "table", source: open }]);
    await bad(A, [{ type: "table", source: { kind: "connector", tool: "nothing__here" } }]);
  });

  it("saves a page of blocks and runs them for its owner", async () => {
    const r = await A.json(
      "POST",
      "/api/pages",
      {
        live: {
          title: "Open invoices",
          blocks: [
            { type: "text", text: "Invoices still open." },
            { id: "open", type: "table", title: "Open", source: open, refreshMinutes: 15 },
            { id: "by", type: "chart", source: open, x: "client", y: "amount" },
            {
              id: "chase",
              type: "button",
              label: "Chase them",
              action: { kind: "ask_bot", botId, prompt: "Draft a chaser" },
            },
            {
              id: "add",
              type: "form",
              title: "New invoice",
              fields: [
                { name: "client", required: true },
                { name: "amount", type: "number" },
                { name: "status", type: "select", options: ["open", "paid"] },
              ],
              target: { kind: "new_table", name: "Invoice requests" },
            },
          ],
        },
      },
      201,
    );
    pageId = r.id;
    const p = await A.json("GET", `/api/pages/${pageId}`);
    expect(p.page.kind).toBe("live");
    expect(p.liveAllowed).toBe(true);
    const form = p.blocks.find((b: any) => b.id === "add");
    expect(form.target.kind).toBe("data_table");
    expect(form.target.sourceId).toBeTruthy();

    const rows = await A.json("POST", `/api/pages/${pageId}/blocks/open`, {});
    expect(rows.columns).toEqual(["client", "amount"]);
    expect(rows.rows).toHaveLength(2);
    // The form checks its values, then adds a row as data, never as SQL.
    expect((await A.json("POST", `/api/pages/${pageId}/blocks/add`, { values: { amount: "x" } }, 400)).code).toBe(
      "form_values",
    );
    const sent = await A.json("POST", `/api/pages/${pageId}/blocks/add`, {
      values: { client: "O'Brien'); drop table x;--", amount: "45", status: "open" },
    });
    expect(sent.kind).toBe("sent");
    const t = await A.json("POST", `/api/data/sources/${form.target.sourceId}/run`, {
      sql: "select client, amount, sent_by from invoice_requests",
    });
    expect(t.rows).toEqual([["O'Brien'); drop table x;--", 45, "lia@live-a.example"]]);

    const run = await A.json("POST", `/api/pages/${pageId}/blocks/chase`, {});
    expect(run.runId).toBeTruthy();
    const st = await A.json("GET", `/api/pages/${pageId}/runs/${run.runId}`);
    expect(st).toHaveProperty("status");
    const log = await owner.query(
      "select action from activity_log where target_id = $1 and action like 'page.%' order by created_at",
      [pageId],
    );
    expect(log.rows.map((x) => x.action)).toEqual(expect.arrayContaining(["page.live_save", "page.block_run"]));
  });

  it("a member sees only the data they could see themselves", async () => {
    await M.json("GET", `/api/pages/${pageId}`, undefined, 404);
    await A.json("PATCH", `/api/pages/${pageId}`, { workspace: true });
    const p = await M.json("GET", `/api/pages/${pageId}`);
    // Not the owner: no SQL or prompts in what the page sends.
    expect(JSON.stringify(p.blocks)).not.toContain("select client");
    expect(JSON.stringify(p.blocks)).not.toContain("Draft a chaser");
    expect((await M.json("POST", `/api/pages/${pageId}/blocks/open`, {}, 403)).code).toBe("data_forbidden");
    // A's run is A's: M can't follow it.
    const run = await A.json("POST", `/api/pages/${pageId}/blocks/chase`, {});
    await M.json("GET", `/api/pages/${pageId}/runs/${run.runId}`, undefined, 404);
    // Once A shares the source in the workspace, M reads it as M.
    await A.json("PATCH", `/api/data/sources/${sourceId}`, { workspace: true });
    expect((await M.json("POST", `/api/pages/${pageId}/blocks/open`, {})).rows).toHaveLength(2);
    await M.json("PUT", `/api/pages/${pageId}/blocks`, { blocks: [{ type: "text", text: "mine" }] }, 403);
    await C.json("POST", `/api/pages/${pageId}/blocks/open`, {}, 404);
  });

  it("a share link runs only the blocks the owner opened to it, as the owner", async () => {
    const l = await A.json("POST", `/api/pages/${pageId}/links`, { days: 7 }, 201);
    const token = l.url.split("/s/")[1];
    const visitor = new Client(base);
    const doc = await visitor.json("GET", `/api/s/${token}/live`);
    expect(JSON.stringify(doc)).not.toContain("select client");
    expect((await visitor.json("POST", `/api/s/${token}/blocks/open`, {}, 401)).code).toBe("sign_in");
    await M.json("PATCH", `/api/pages/${pageId}/blocks`, { runAsOwner: ["open"] }, 403);
    await A.json("PATCH", `/api/pages/${pageId}/blocks`, { runAsOwner: ["open"] });
    expect((await visitor.json("POST", `/api/s/${token}/blocks/open`, {})).rows).toHaveLength(2);
    expect((await visitor.json("POST", `/api/s/${token}/blocks/chase`, {}, 401)).code).toBe("sign_in");
    // Twenty reads a minute per visitor on a link.
    let limited = 0;
    for (let i = 0; i < 21; i++) {
      const r = await visitor.post(`/api/s/${token}/blocks/open`, {});
      if (r.status === 429) limited++;
    }
    expect(limited).toBeGreaterThan(0);
    // Saving new blocks clears the switches: the owner opens them again on purpose.
    await A.json("PUT", `/api/pages/${pageId}/blocks`, {
      blocks: [{ id: "open", type: "table", source: { kind: "sql", sourceId, sql: open.sql } }],
    });
    const other = new Client(base);
    await other.json("POST", `/api/s/${token}/blocks/open`, {}, 401);
  });

  it("the admin switch turns live blocks off", async () => {
    await A.json("PATCH", "/api/settings/tenant", { allowLivePages: false });
    expect((await A.json("POST", `/api/pages/${pageId}/blocks/open`, {}, 403)).code).toBe("live_off");
    expect((await A.json("GET", `/api/pages/${pageId}`)).liveAllowed).toBe(false);
    await A.json("PATCH", "/api/settings/tenant", { allowLivePages: true });
  });
});
