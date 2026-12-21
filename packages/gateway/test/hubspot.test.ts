import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hubspotScopes } from "../src/connectors/hubspot";
import { authorizeUrl, endpoints, exchangeCode, TokenSource } from "../src/connectors/oauth";
import { call, expectWriteSwitch, openKind } from "./connector-harness";
import { type MockServer, startMock } from "./mock-server";

/** HubSpot against a stand-in of its CRM v3/v4 API and OAuth token endpoint. */
let hs: MockServer;
const contacts = [
  {
    id: "101",
    properties: {
      firstname: "Ana",
      lastname: "Reyes",
      email: "a.reyes@example.com",
      hs_lastmodifieddate: "2026-12-01",
    },
  },
  {
    id: "102",
    properties: { firstname: "Mo", lastname: "Osei", email: "m.osei@example.net", hs_lastmodifieddate: "2026-11-01" },
  },
];

beforeAll(async () => {
  hs = await startMock((r) => {
    if (r.path === "/oauth/v1/token") {
      const f = new URLSearchParams(r.raw);
      if (f.get("client_secret") !== "hs-secret") return { status: 400, json: { message: "bad client" } };
      if (f.get("grant_type") === "authorization_code" && f.get("code") === "good")
        return { json: { access_token: "hs-at-1", refresh_token: "hs-rt-1", expires_in: 1800 } };
      if (f.get("grant_type") === "refresh_token" && f.get("refresh_token") === "hs-rt-1")
        return { json: { access_token: "hs-at-2", refresh_token: "hs-rt-2", expires_in: 1800 } };
      return { status: 400, json: { message: "bad code" } };
    }
    if (!/^Bearer (hs-at-|pat-)/.test(r.auth ?? ""))
      return { status: 401, json: { message: "Authentication credentials not found" } };
    if (r.method === "POST" && r.path === "/crm/v3/objects/contacts/search") {
      const q = String(r.body?.query ?? "").toLowerCase();
      const found = contacts.filter((c) => !q || JSON.stringify(c).toLowerCase().includes(q));
      return { json: { total: found.length, results: found.slice(0, r.body.limit) } };
    }
    if (r.method === "GET" && r.path === "/crm/v3/objects/contacts/101")
      return {
        json: {
          ...contacts[0],
          createdAt: "2026-01-01",
          associations: { companies: { results: [{ id: "9" }, { id: "9" }] } },
        },
      };
    if (r.method === "GET" && r.path === "/crm/v3/objects/contacts/404")
      return { status: 404, json: { message: "Object not found" } };
    if (r.method === "GET" && r.path === "/crm/v4/objects/contacts/101/associations/notes")
      return { json: { results: [{ toObjectId: 7 }, { toObjectId: 8 }] } };
    if (r.method === "POST" && r.path === "/crm/v3/objects/notes/batch/read")
      return {
        json: {
          results: [
            {
              id: "7",
              properties: { hs_note_body: "<p>Called, <b>will pay</b></p>", hs_timestamp: "2026-12-02T10:00:00Z" },
            },
            { id: "8", properties: { hs_note_body: "Old note", hs_timestamp: "2026-10-02T10:00:00Z" } },
          ],
        },
      };
    if (r.method === "POST" && r.path === "/crm/v3/objects/deals")
      return { status: 201, json: { id: "555", properties: r.body.properties } };
    if (r.method === "PATCH" && r.path === "/crm/v3/objects/contacts/101")
      return { json: { id: "101", properties: r.body.properties } };
    if (r.method === "POST" && r.path === "/crm/v3/objects/notes") return { status: 201, json: { id: "77" } };
    if (r.method === "DELETE" && r.path === "/crm/v3/objects/deals/555") return { status: 204 };
    return { status: 404, json: { message: `no route ${r.method} ${r.path}` } };
  });
});
afterAll(() => hs.close());

const env = () => ({ HUBSPOT_API_BASE: hs.url, HUBSPOT_APP_BASE: `${hs.url}/app` });

describe("HubSpot", () => {
  it("offers writes only with Allow changes on", async () => {
    await expectWriteSwitch("hubspot");
    expect(hubspotScopes({})).not.toContain("crm.objects.deals.write");
    expect(hubspotScopes({ allowWrite: true })).toContain("crm.objects.deals.write");
  });

  it("searches, reads a record with its links, and lists notes as text", async () => {
    const c = openKind("hubspot", { token: "pat-eu1-test", env: env() });
    const s = await call(c, "search_records", { object: "contacts", query: "reyes", limit: 5 });
    expect(s).toEqual({
      total: 1,
      results: [
        {
          id: "101",
          firstname: "Ana",
          lastname: "Reyes",
          email: "a.reyes@example.com",
          hs_lastmodifieddate: "2026-12-01",
        },
      ],
    });
    expect(hs.requests.at(-1)!.body).toMatchObject({ query: "reyes", limit: 5 });
    const g = await call(c, "get_record", { object: "contacts", id: "101" });
    expect(g.linked).toEqual({ companies: ["9"] });
    expect(hs.requests.at(-1)!.query.get("associations")).toBe("companies,deals");
    const notes = await call(c, "list_notes", { object: "contacts", id: "101" });
    expect(notes.map((n: any) => n.text)).toEqual(["Called, will pay", "Old note"]);
  });

  it("refuses bad input before calling HubSpot and reports HubSpot's own errors", async () => {
    const c = openKind("hubspot", { token: "pat-x", env: env() });
    const n = hs.requests.length;
    await expect(c.callTool("get_record", { object: "tickets", id: "1" })).rejects.toThrow(
      /contacts, companies or deals/,
    );
    await expect(c.callTool("get_record", { object: "contacts", id: "1 OR 1" })).rejects.toThrow(/number/);
    expect(hs.requests.length).toBe(n);
    await expect(c.callTool("get_record", { object: "contacts", id: "404" })).rejects.toThrow(
      /HTTP 404 .*Object not found/,
    );
  });

  it("creates, changes, notes and deletes with changes allowed; never without", async () => {
    const off = openKind("hubspot", { token: "pat-x", env: env() });
    await expect(off.callTool("create_record", { object: "deals", properties: { dealname: "X" } })).rejects.toThrow(
      /switched off/,
    );
    const c = openKind("hubspot", { token: "pat-x", env: env(), config: { allowWrite: true } });
    const made = await call(c, "create_record", {
      object: "deals",
      properties: { dealname: "Retainer", amount: 1200 },
    });
    expect(made.created).toMatchObject({ id: "555", dealname: "Retainer", amount: "1200" });
    await call(c, "update_record", { object: "contacts", id: "101", properties: { jobtitle: "CFO" } });
    expect(hs.requests.at(-1)).toMatchObject({ method: "PATCH", body: { properties: { jobtitle: "CFO" } } });
    await call(c, "add_note", { object: "deals", id: "555", body: "Sent <terms>\nok" });
    expect(hs.requests.at(-1)!.body).toMatchObject({
      properties: { hs_note_body: "Sent &lt;terms&gt;<br>ok" },
      associations: [{ to: { id: "555" }, types: [{ associationTypeId: 214 }] }],
    });
    await expect(
      c.callTool("update_record", { object: "contacts", id: "101", properties: { "bad name": "x" } }),
    ).rejects.toThrow(/field name/);
    expect(await call(c, "delete_record", { object: "deals", id: "555" })).toMatchObject({ deleted: "deals/555" });
  });

  it("signs in with the office's own HubSpot app and refreshes the token", async () => {
    const e = endpoints(env());
    const app = { provider: "hubspot" as const, clientId: "hs-client", clientSecret: "hs-secret" };
    const url = new URL(
      authorizeUrl(
        app,
        { redirectUri: "https://iz.example/cb", scopes: hubspotScopes({}), state: "s1", challenge: "c" },
        e,
      ),
    );
    expect(url.origin + url.pathname).toBe(`${hs.url}/app/oauth/authorize`);
    expect(url.searchParams.get("scope")).toContain("crm.objects.contacts.read");
    const t = await exchangeCode(app, { code: "good", verifier: "v", redirectUri: "https://iz.example/cb" }, e);
    expect(t.accessToken).toBe("hs-at-1");
    let saved = "";
    const src = new TokenSource(
      { ...t, expiresAt: Date.now() - 1 },
      app,
      async (x) => {
        saved = x.refreshToken ?? "";
      },
      e,
    );
    const c = openKind("hubspot", { tokens: src, env: env() });
    await call(c, "search_records", { object: "contacts" });
    expect(hs.requests.at(-1)!.auth).toBe("Bearer hs-at-2");
    expect(saved).toBe("hs-rt-2");
  });
});
