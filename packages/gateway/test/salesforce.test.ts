import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { authorizeUrl, endpoints, exchangeCode, refreshTokens, TokenSource } from "../src/connectors/oauth";
import { SALESFORCE_KINDS, SF_API_VERSION, soqlString, soslWords } from "../src/connectors/salesforce";
import { call, expectWriteSwitch, openKind } from "./connector-harness";
import { type MockServer, startMock } from "./mock-server";

/** Salesforce against a stand-in of its OAuth endpoints and REST API (the stand-in is also the instance URL). */
const def = SALESFORCE_KINDS.salesforce!;
const ACC = "001000000000001AAA";
const CON = "003000000000001AAA";
const API = `/services/data/${SF_API_VERSION}`;
let sf: MockServer;
let instance = "";

beforeAll(async () => {
  sf = await startMock((r) => {
    if (r.path === "/services/oauth2/token") {
      const f = new URLSearchParams(r.raw);
      if (f.get("client_id") !== "sf-key" || f.get("client_secret") !== "sf-secret")
        return { status: 400, json: { error: "invalid_client", error_description: "invalid client credentials" } };
      if (f.get("grant_type") === "authorization_code" && f.get("code") === "good" && f.get("code_verifier"))
        return {
          json: {
            access_token: "sf-at-1",
            refresh_token: "sf-rt-1",
            instance_url: instance,
            scope: "api refresh_token",
          },
        };
      if (f.get("grant_type") === "authorization_code" && f.get("code") === "evil")
        return {
          json: { access_token: "sf-at-x", refresh_token: "sf-rt-x", instance_url: "https://attacker.example" },
        };
      if (f.get("grant_type") === "refresh_token" && f.get("refresh_token") === "sf-rt-1")
        return { json: { access_token: "sf-at-2", instance_url: instance } };
      return { status: 400, json: { error: "invalid_grant", error_description: "expired authorization code" } };
    }
    if (!/^Bearer sf-at-/.test(r.auth ?? ""))
      return { status: 401, json: [{ message: "Session expired or invalid", errorCode: "INVALID_SESSION_ID" }] };
    if (r.path === `${API}/search`)
      return {
        json: {
          searchRecords: [{ attributes: { type: "Account", url: "x" }, Id: ACC, Name: "Acme", Phone: null }],
        },
      };
    if (r.path === `${API}/query`)
      return {
        json: {
          totalSize: 1,
          records: [{ attributes: { type: "Opportunity" }, Id: "006000000000001", Name: "Renewal" }],
        },
      };
    if (r.method === "GET" && r.path === `${API}/sobjects/Account/${ACC}`)
      return { json: { attributes: { type: "Account" }, Id: ACC, Name: "Acme", Industry: "" } };
    if (r.method === "GET" && r.path === `${API}/sobjects/Account/001000000000009AAA`)
      return { status: 404, json: [{ message: "The requested resource does not exist", errorCode: "NOT_FOUND" }] };
    if (r.method === "GET" && r.path === `${API}/sobjects/Lead/describe`)
      return {
        json: {
          name: "Lead",
          label: "Lead",
          fields: [
            { name: "Id", label: "Lead ID", type: "id" },
            {
              name: "Status",
              label: "Status",
              type: "picklist",
              updateable: true,
              picklistValues: [
                { value: "Open", active: true },
                { value: "Old", active: false },
              ],
            },
          ],
        },
      };
    if (r.method === "POST" && r.path === `${API}/sobjects/Contact`)
      return { status: 201, json: { id: CON, success: true } };
    if (r.method === "PATCH" && r.path === `${API}/sobjects/Contact/${CON}`) return { status: 204 };
    if (r.method === "DELETE" && r.path === `${API}/sobjects/Contact/${CON}`) return { status: 204 };
    if (r.method === "POST" && r.path === `${API}/sobjects/Task`)
      return { status: 201, json: { id: "00T000000000001AAA", success: true } };
    return { status: 404, json: [{ message: `no route ${r.method} ${r.path}`, errorCode: "NOT_FOUND" }] };
  });
  instance = sf.url;
});
afterAll(() => sf.close());

const env = () => ({ SALESFORCE_LOGIN_BASE: sf.url });
const app = {
  provider: "salesforce" as const,
  clientId: "sf-key",
  clientSecret: "sf-secret",
  directoryId: "login.salesforce.com",
};
const open = (config: Record<string, unknown> = {}) =>
  openKind(def, {
    config,
    tokens: { get: async () => "sf-at-1", instanceUrl: () => instance },
    env: env(),
  });

describe("Salesforce", () => {
  it("offers writes only with Allow changes on and asks for api + refresh_token", async () => {
    await expectWriteSwitch(def);
    expect(def.scopes!({})).toEqual(["api", "refresh_token", "offline_access"]);
  });

  it("signs in with the office's own Connected App (PKCE), refreshes, and calls the instance URL", async () => {
    const e = endpoints(env());
    const url = new URL(
      authorizeUrl(
        app,
        { redirectUri: "https://iz.example/cb", scopes: def.scopes!({}), state: "s1", challenge: "ch" },
        e,
      ),
    );
    expect(url.origin + url.pathname).toBe(`${sf.url}/services/oauth2/authorize`);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("scope")).toBe("api refresh_token offline_access");
    const t = await exchangeCode(app, { code: "good", verifier: "v", redirectUri: "https://iz.example/cb" }, e);
    expect(t).toMatchObject({ accessToken: "sf-at-1", instanceUrl: sf.url });
    let saved: any = null;
    const src = new TokenSource(
      { ...t, expiresAt: Date.now() - 1 },
      app,
      async (x) => {
        saved = x;
      },
      e,
    );
    const c = openKind(def, { tokens: src, env: env() });
    await call(c, "get_record", { object: "Account", id: ACC });
    const last = sf.requests.at(-1)!;
    expect(last.path).toBe(`${API}/sobjects/Account/${ACC}`);
    expect(last.auth).toBe("Bearer sf-at-2");
    expect(saved).toMatchObject({ accessToken: "sf-at-2", refreshToken: "sf-rt-1", instanceUrl: sf.url });
    expect((await refreshTokens(app, "sf-rt-1", e)).instanceUrl).toBe(sf.url);
  });

  it("refuses an instance URL that is not Salesforce, and reports refused sign-ins", async () => {
    const e = endpoints(env());
    await expect(
      exchangeCode(app, { code: "evil", verifier: "v", redirectUri: "https://iz.example/cb" }, e),
    ).rejects.toThrow(/unexpected instance address/);
    await expect(
      exchangeCode(app, { code: "old", verifier: "v", redirectUri: "https://iz.example/cb" }, e),
    ).rejects.toThrow(/Salesforce refused the sign-in: expired authorization code/);
    const noInstance = openKind(def, { tokens: { get: async () => "sf-at-1" }, env: env() });
    await expect(noInstance.callTool("get_record", { object: "Account", id: ACC })).rejects.toThrow(/sign in again/);
  });

  it("searches words with SOSL, every reserved character escaped", async () => {
    const r = await call(open(), "search_records", { query: "x' OR Name != '} RETURNING User(Id)", limit: 5 });
    expect(r).toEqual([{ object: "Account", Id: ACC, Name: "Acme" }]);
    const q = sf.requests.at(-1)!.query.get("q")!;
    expect(
      q.startsWith("FIND {x\\' OR Name \\!= \\'\\} RETURNING User\\(Id\\)} IN ALL FIELDS RETURNING Account("),
    ).toBe(true);
    expect(q.endsWith("LIMIT 5")).toBe(true);
    expect(soslWords('a"b\\c')).toBe('a\\"b\\\\c');
  });

  it("searches one object with SOQL from field = value pairs, values escaped", async () => {
    await call(open(), "search_records", {
      object: "Opportunity",
      where: { StageName: "x' OR Name != '", IsClosed: false, Amount: 10 },
    });
    expect(sf.requests.at(-1)!.query.get("q")).toBe(
      "SELECT Id, Name, StageName, Amount, CloseDate, AccountId FROM Opportunity WHERE StageName = 'x\\' OR Name != \\'' AND IsClosed = false AND Amount = 10 ORDER BY LastModifiedDate DESC LIMIT 20",
    );
    expect(soqlString("a\\'b")).toBe("'a\\\\\\'b'");
    const n = sf.requests.length;
    await expect(
      open().callTool("search_records", { object: "Opportunity", where: { "Name OR 1": "x" } }),
    ).rejects.toThrow(/field name/);
    await expect(open().callTool("search_records", { object: "Account; DELETE", where: {} })).rejects.toThrow(
      /object name/,
    );
    await expect(open().callTool("search_records", { object: "Account", fields: ["Name FROM User"] })).rejects.toThrow(
      /field name/,
    );
    await expect(open().callTool("search_records", { query: "a" })).rejects.toThrow(/two letters/);
    await expect(open().callTool("get_record", { object: "Account", id: "001x" })).rejects.toThrow(/15 or 18/);
    expect(sf.requests.length).toBe(n);
  });

  it("reads a record and an object's fields; reports Salesforce's own errors", async () => {
    expect(await call(open(), "get_record", { object: "Account", id: ACC })).toEqual({ Id: ACC, Name: "Acme" });
    const d = await call(open(), "describe_object", { object: "Lead" });
    expect(d.fields).toEqual([
      { name: "Id", label: "Lead ID", type: "id" },
      { name: "Status", label: "Status", type: "picklist", settable: true, values: ["Open"] },
    ]);
    await expect(open().callTool("get_record", { object: "Account", id: "001000000000009AAA" })).rejects.toThrow(
      /HTTP 404 .*does not exist/,
    );
    const expired = openKind(def, { tokens: { get: async () => "nope", instanceUrl: () => instance }, env: env() });
    await expect(expired.callTool("get_record", { object: "Account", id: ACC })).rejects.toThrow(/Session expired/);
  });

  it("creates, updates, logs a task and deletes with changes allowed; never without", async () => {
    await expect(open().callTool("create_record", { object: "Contact", fields: { LastName: "R" } })).rejects.toThrow(
      /switched off/,
    );
    const c = open({ allowWrite: true });
    expect(
      await call(c, "create_record", { object: "Contact", fields: { LastName: "Reyes", Email: "a@b.example" } }),
    ).toEqual({
      created: `Contact/${CON}`,
    });
    expect(sf.requests.at(-1)!.body).toEqual({ LastName: "Reyes", Email: "a@b.example" });
    expect(await call(c, "update_record", { object: "Contact", id: CON, fields: { Title: "CFO" } })).toEqual({
      updated: `Contact/${CON}`,
    });
    expect(sf.requests.at(-1)).toMatchObject({ method: "PATCH", body: { Title: "CFO" } });
    await expect(
      c.callTool("update_record", { object: "Contact", id: CON, fields: { "Bad Name": 1 } }),
    ).rejects.toThrow(/field name/);
    await call(c, "add_task", { object: "Contact", id: CON, subject: "Call", body: "Will renew" });
    expect(sf.requests.at(-1)!.body).toMatchObject({
      Subject: "Call",
      Description: "Will renew",
      Status: "Completed",
      WhoId: CON,
    });
    await call(c, "add_task", { object: "Account", id: ACC, subject: "Meeting" });
    expect(sf.requests.at(-1)!.body).toMatchObject({ WhatId: ACC });
    expect(await call(c, "delete_record", { object: "Contact", id: CON })).toMatchObject({ deleted: `Contact/${CON}` });
  });
});
