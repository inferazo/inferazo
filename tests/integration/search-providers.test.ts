import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { T } from "./env";
import { type Client, fakeRequests, inviteLink, newTenant, signIn } from "./helpers";

/**
 * Hosted search services (Settings → Web search) against fake provider APIs (no real keys, no real calls): admins
 * only; keys encrypted and never returned; Test; on/off; order, the first working one wins and SearXNG is the
 * fallback; provider page text used without fetching the page; per-service call counts in the activity log; Deep
 * research uses the same chain; another workspace never uses them; on-prem needs the admin's acknowledgement.
 */
const saas = inject("saas");
const onprem = inject("onprem");
const fake = inject("fakeLlm");
const base = saas.APP_URL as string;
const outbox = saas.MAIL_OUTBOX_DIR as string;

let A: Client;
let M: Client;
let C: Client;
let tenantA = "";
let owner: pg.Client;

const calls = async () =>
  (await (await fetch(`${fake}/providers/__calls`)).json()) as { kind: string; q: string; path: string }[];
const resetCalls = () => fetch(`${fake}/providers/__reset`);
async function ask(c: Client, question: string, extra: Record<string, unknown> = { web: true }) {
  return c.json("POST", "/api/ask", { question, mode: "general", ...extra });
}
async function lastActivity(action: string) {
  const r = await owner.query(
    "select detail from activity_log where tenant_id = $1 and action = $2 order by seq desc limit 1",
    [tenantA, action],
  );
  return r.rows[0]?.detail;
}

beforeAll(async () => {
  owner = new pg.Client({ connectionString: T.ownerUrlFor("iz_saas") });
  await owner.connect();
  ({ c: A, tenantId: tenantA } = await newTenant(base, outbox, "sia@search-a.example", "Search A"));
  ({ c: C } = await newTenant(base, outbox, "cas@search-c.example", "Search C"));
  await A.json("POST", "/api/admin/invitations", { email: "mel@search-a.example", role: "member" }, 201);
  M = await signIn(base, outbox, "mel@search-a.example");
  await M.json("POST", "/api/invitations/accept", { id: inviteLink(outbox, "mel@search-a.example") });
});
afterAll(async () => {
  await owner.end();
});

describe("hosted search services", () => {
  it("only admins manage them; the key is stored encrypted and never returned", async () => {
    await M.json("GET", "/api/settings/search-providers", undefined, 403);
    await M.json("PUT", "/api/settings/search-providers", { kind: "exa", key: "exa-key-123456" }, 403);
    const g = await A.json("GET", "/api/settings/search-providers");
    expect(g.catalog.map((c: any) => c.kind)).toContain("parallel");
    await A.json("PUT", "/api/settings/search-providers", { kind: "nope", key: "abcdefgh123" }, 400);
    await A.json("PUT", "/api/settings/search-providers", { kind: "exa" }, 400);
    const r = await A.json("PUT", "/api/settings/search-providers", {
      kind: "exa",
      key: "exa-key-123456",
      enabled: true,
    });
    expect(JSON.stringify(r)).not.toContain("exa-key-123456");
    expect(r.providers[0]).toMatchObject({ kind: "exa", enabled: true, position: 0 });
    const row = (await owner.query("select key_enc from search_providers where tenant_id = $1", [tenantA])).rows[0];
    expect(row.key_enc).toMatch(/^v1:/);
    expect(row.key_enc).not.toContain("exa-key-123456");
    const log = await lastActivity("search.provider_add");
    expect(JSON.stringify(log)).not.toContain("exa-key-123456");
  });

  it("Test runs one small search and keeps the outcome", async () => {
    await resetCalls();
    expect(await A.json("POST", "/api/settings/search-providers/exa/test")).toMatchObject({ ok: true, results: 2 });
    await A.json("PUT", "/api/settings/search-providers", { kind: "tavily", key: "bad-key-000000", enabled: true });
    const t = await A.json("POST", "/api/settings/search-providers/tavily/test");
    expect(t.ok).toBe(false);
    expect(t.error).toMatch(/401/);
    const list = (await A.json("GET", "/api/settings/search-providers")).providers;
    expect(list.find((p: any) => p.kind === "tavily")).toMatchObject({ lastTestOk: false, position: 1 });
    expect(list.find((p: any) => p.kind === "exa").lastTestOk).toBe(true);
    await A.json("POST", "/api/settings/search-providers/brave/test", undefined, 404);
  });

  it("Ask's Web switch: the first working service in order answers, with its page text; counts are logged", async () => {
    // tavily (bad key) first, exa second: tavily fails, exa answers.
    await A.json("PATCH", "/api/settings/search-providers", { order: ["tavily", "exa"] });
    await resetCalls();
    await fetch(`${fake}/__reset`);
    await ask(A, "What is the VAT filing deadline?");
    expect((await calls()).map((c) => c.kind)).toEqual(["tavily", "exa"]);
    const prompt = JSON.stringify((await fakeRequests(fake)).at(-1).body.messages);
    // The service got the query the model wrote (fake-llm.ts), not the question as typed.
    expect(prompt).toContain("EXA-TEXT about filing deadline 2026");
    expect((await calls()).map((c) => c.q)).toEqual(["filing deadline 2026", "filing deadline 2026"]);
    expect(prompt).not.toContain("Official page"); // the page was not fetched; SearXNG not asked
    const d = await lastActivity("search.web");
    expect(d.search_calls).toEqual({ tavily: 1, exa: 1 });
    expect(d.search_failures).toEqual({ tavily: 1 });
  });

  it("Deep research uses the same order", async () => {
    await resetCalls();
    await ask(A, "Research the filing deadline", { research: true });
    const kinds = (await calls()).map((c) => c.kind);
    expect(kinds.filter((k) => k === "exa").length).toBeGreaterThanOrEqual(2);
    expect((await lastActivity("research.report")).search_calls.exa).toBeGreaterThanOrEqual(2);
  });

  it("switched off, removed or all failing: SearXNG is the fallback", async () => {
    await A.json("PUT", "/api/settings/search-providers", { kind: "exa", enabled: false });
    await resetCalls();
    await ask(A, "What is the VAT filing deadline?");
    expect((await calls()).map((c) => c.kind)).toEqual(["tavily"]);
    expect((await lastActivity("search.web")).search_calls).toEqual({ tavily: 1, searxng: 1 });
    await A.json("DELETE", "/api/settings/search-providers/tavily");
    await A.json("DELETE", "/api/settings/search-providers/tavily", undefined, 404);
    await resetCalls();
    await ask(A, "What is the VAT filing deadline?");
    expect(await calls()).toEqual([]);
    expect((await lastActivity("search.web")).search_calls).toEqual({ searxng: 1 });
  });

  it("another workspace never uses this one's services", async () => {
    await A.json("PUT", "/api/settings/search-providers", { kind: "exa", enabled: true });
    await resetCalls();
    await ask(C, "What is the VAT filing deadline?");
    expect(await calls()).toEqual([]);
    expect((await C.json("GET", "/api/settings/search-providers")).providers).toEqual([]);
    await C.json("DELETE", "/api/settings/search-providers/exa", undefined, 404);
  });

  it("each provider's answer shape works end to end", async () => {
    for (const kind of ["parallel", "brave", "kagi", "serper", "serpapi", "jina", "firecrawl", "linkup"]) {
      await A.json("PUT", "/api/settings/search-providers", { kind, key: `${kind}-key-123456`, enabled: true });
      const t = await A.json("POST", `/api/settings/search-providers/${kind}/test`);
      expect({ kind, ok: t.ok, n: t.results }).toEqual({ kind, ok: true, n: 2 });
    }
  });
});

describe("on-prem", () => {
  it("a service stays off until the admin confirms that queries go to that company", async () => {
    const obase = onprem.APP_URL as string;
    const oout = onprem.MAIL_OUTBOX_DIR as string;
    const a = await signIn(obase, oout, "dana@harbor.example").catch(() => null);
    const me = a ? await a.req("GET", "/api/me") : null;
    const O = a && me?.status === 200 ? a : (await newTenant(obase, oout, "dana@harbor.example", "Harbor Legal")).c;
    await O.json(
      "PUT",
      "/api/settings/search-providers",
      { kind: "brave", key: "brave-key-123456", enabled: true },
      400,
    );
    await O.json("PUT", "/api/settings/search-providers", { kind: "brave", key: "brave-key-123456" });
    const off = (await O.json("GET", "/api/settings/search-providers")).providers[0];
    expect(off).toMatchObject({ kind: "brave", enabled: false, acknowledged: false });
    await O.json("PUT", "/api/settings/search-providers", { kind: "brave", enabled: true }, 400);
    const on = await O.json("PUT", "/api/settings/search-providers", {
      kind: "brave",
      enabled: true,
      acknowledged: true,
    });
    expect(on.providers[0]).toMatchObject({ enabled: true, acknowledged: true });
    expect((await O.json("GET", "/api/me")).webSearch.available).toBe(true);
    await O.json("DELETE", "/api/settings/search-providers/brave");
  });
});
