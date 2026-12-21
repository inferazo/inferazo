import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { GOOGLE_CONTACTS_KINDS, googleContactsScopes, resourceName } from "../src/connectors/google-contacts";
import { call, expectWriteSwitch, openKind } from "./connector-harness";
import { type MockServer, startMock } from "./mock-server";

/** Google Contacts against a stand-in of the People API. */
const def = GOOGLE_CONTACTS_KINDS.google_contacts!;
let g: MockServer;
const ana = {
  resourceName: "people/c101",
  etag: "etag-101",
  names: [{ displayName: "Ana Reyes", givenName: "Ana", familyName: "Reyes" }],
  emailAddresses: [{ value: "a.reyes@example.com" }],
  phoneNumbers: [{ value: "+254 700 000001" }],
  organizations: [{ name: "Reyes Ltd", title: "CFO" }],
};

beforeAll(async () => {
  g = await startMock((r) => {
    if (r.auth !== "Bearer at-g-2") return { status: 401, json: { error: { message: "invalid credentials" } } };
    const p = decodeURIComponent(r.path);
    if (p === "/v1/people:searchContacts") return { json: r.query.get("query") ? { results: [{ person: ana }] } : {} };
    if (p === "/v1/people/c101" && r.method === "GET") return { json: ana };
    if (p === "/v1/people/c999")
      return { status: 404, json: { error: { message: "Requested entity was not found." } } };
    if (p === "/v1/people/me/connections")
      return {
        json: { totalPeople: 2, connections: [ana], nextPageToken: r.query.get("pageToken") ? undefined : "tok2" },
      };
    if (p === "/v1/people:createContact") return { json: { resourceName: "people/c202", ...r.body } };
    if (p === "/v1/people/c101:updateContact") {
      if (r.body.etag !== "etag-101") return { status: 400, json: { error: { message: "etag mismatch" } } };
      return { json: { ...ana, ...r.body } };
    }
    if (p === "/v1/people/c101:deleteContact") return { json: {} };
    return { status: 404, json: { error: { message: `no route ${r.method} ${p}` } } };
  });
});
afterAll(() => g.close());

const env = () => ({ GOOGLE_PEOPLE_API_BASE: g.url });
const open = (config: Record<string, unknown> = {}) => openKind(def, { token: "at-g-2", env: env(), config });

describe("Google Contacts", () => {
  it("has the right scopes and write switch", async () => {
    await expectWriteSwitch(def);
    expect(googleContactsScopes({})).toEqual(["https://www.googleapis.com/auth/contacts.readonly"]);
    expect(googleContactsScopes({ allowWrite: true })).toEqual(["https://www.googleapis.com/auth/contacts"]);
  });

  it("warms up the search once, then searches, reads and lists page by page", async () => {
    const c = open();
    const found = await call(c, "search_contacts", { query: "reyes" });
    expect(found).toEqual([
      {
        id: "people/c101",
        name: "Ana Reyes",
        emails: ["a.reyes@example.com"],
        phones: ["+254 700 000001"],
        company: "Reyes Ltd",
        jobTitle: "CFO",
      },
    ]);
    await call(c, "search_contacts", { query: "ana" });
    const searches = g.requests.filter((r) => r.path.includes("searchContacts")).map((r) => r.query.get("query"));
    expect(searches).toEqual(["", "reyes", "ana"]);
    expect((await call(c, "get_contact", { id: "c101" })).name).toBe("Ana Reyes");
    const page1 = await call(c, "list_contacts", { limit: 1 });
    expect(page1).toMatchObject({ total: 2, page: "tok2" });
    const page2 = await call(c, "list_contacts", { page: "tok2" });
    expect(page2.page).toBeUndefined();
    expect(g.requests.at(-1)!.query.get("pageToken")).toBe("tok2");
  });

  it("checks ids and fields before calling, and passes Google's errors on", async () => {
    const c = open({ allowWrite: true });
    const before = g.requests.length;
    expect(resourceName({ id: "people/c101" })).toBe("people/c101");
    await expect(c.callTool("get_contact", { id: "people/../me" })).rejects.toThrow(/contact id/);
    await expect(c.callTool("create_contact", {})).rejects.toThrow(/at least/);
    await expect(c.callTool("create_contact", { emails: ["not-an-email"] })).rejects.toThrow(/email/);
    await expect(c.callTool("create_contact", { phones: ["call me"] })).rejects.toThrow(/phone/);
    await expect(c.callTool("list_contacts", { page: "a b" })).rejects.toThrow(/page token/);
    expect(g.requests.length).toBe(before);
    await expect(c.callTool("get_contact", { id: "c999" })).rejects.toThrow(/HTTP 404 .*not found/);
  });

  it("creates, updates with the etag, and deletes only with changes allowed", async () => {
    await expect(open().callTool("delete_contact", { id: "c101" })).rejects.toThrow(/switched off/);
    const c = open({ allowWrite: true });
    const made = await call(c, "create_contact", {
      givenName: "Mo",
      familyName: "Osei",
      emails: ["m.osei@example.net"],
    });
    expect(made.created).toMatchObject({ id: "people/c202", emails: ["m.osei@example.net"] });
    expect(g.requests.at(-1)!.body).toEqual({
      names: [{ givenName: "Mo", familyName: "Osei" }],
      emailAddresses: [{ value: "m.osei@example.net" }],
    });
    const up = await call(c, "update_contact", {
      id: "c101",
      jobTitle: "CEO",
      company: "Reyes Ltd",
      notes: "Met at expo",
    });
    expect(up.updated.jobTitle).toBe("CEO");
    const last = g.requests.at(-1)!;
    expect(last.method).toBe("PATCH");
    expect(last.query.get("updatePersonFields")).toBe("organizations,biographies");
    expect(last.body.etag).toBe("etag-101");
    expect(await call(c, "delete_contact", { id: "c101" })).toEqual({ deleted: "people/c101" });
  });
});
