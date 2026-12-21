import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AIRTABLE_KINDS, fieldRef, formulaString } from "../src/connectors/airtable";
import { call, expectWriteSwitch, openKind } from "./connector-harness";
import { type MockServer, startMock } from "./mock-server";

/** Airtable against a stand-in of its Web API (meta and records). */
const def = AIRTABLE_KINDS.airtable!;
const B1 = "appAAAAAAAAAAAAAA";
const B2 = "appBBBBBBBBBBBBBB";
const R1 = "rec11111111111111";
const R2 = "rec22222222222222";
let at: MockServer;

beforeAll(async () => {
  at = await startMock((r) => {
    if (r.auth !== "Bearer pat-test")
      return { status: 401, json: { error: { type: "AUTHENTICATION_REQUIRED", message: "Authentication required" } } };
    if (r.path === "/v0/meta/bases")
      return {
        json: {
          bases: [
            { id: B1, name: "Clients", permissionLevel: "create" },
            { id: B2, name: "Hiring", permissionLevel: "read" },
          ],
        },
      };
    if (r.path === `/v0/meta/bases/${B1}/tables`)
      return {
        json: {
          tables: [{ id: "tbl1", name: "Clients", fields: [{ id: "f1", name: "Name", type: "singleLineText" }] }],
        },
      };
    if (r.method === "GET" && r.path === `/v0/${B1}/Clients`)
      return { json: { records: [{ id: R1, fields: { Name: "Ana Reyes", Status: "Open" } }] } };
    if (r.method === "GET" && r.path === `/v0/${B1}/Clients/${R1}`)
      return { json: { id: R1, createdTime: "2026-12-01T00:00:00Z", fields: { Name: "Ana Reyes" } } };
    if (r.method === "GET" && r.path === `/v0/${B1}/Clients/${R2}`)
      return { status: 404, json: { error: { type: "NOT_FOUND", message: "Could not find record" } } };
    if (r.method === "POST" && r.path === `/v0/${B1}/Clients`)
      return { json: { records: r.body.records.map((_: unknown, i: number) => ({ id: `recNEW${i}`, fields: {} })) } };
    if (r.method === "PATCH" && r.path === `/v0/${B1}/Clients`)
      return { json: { records: r.body.records.map((x: any) => ({ id: x.id, fields: x.fields })) } };
    if (r.method === "DELETE" && r.path === `/v0/${B1}/Clients`)
      return { json: { records: r.query.getAll("records[]").map((id) => ({ id, deleted: true })) } };
    return { status: 404, json: { error: { message: `no route ${r.method} ${r.path}` } } };
  });
});
afterAll(() => at.close());

const open = (config: Record<string, unknown> = {}, token = "pat-test") =>
  openKind(def, { config, secrets: { token }, env: { AIRTABLE_API_BASE: `${at.url}/v0` } });

describe("Airtable", () => {
  it("offers writes only with Allow changes on", async () => {
    await expectWriteSwitch(def);
  });

  it("lists bases (only the allowed ones), tables and fields", async () => {
    expect((await call(open(), "list_bases")).map((b: any) => b.id)).toEqual([B1, B2]);
    expect(await call(open({ bases: B1 }), "list_bases")).toEqual([{ id: B1, name: "Clients", permission: "create" }]);
    const t = await call(open(), "list_tables", { base: B1 });
    expect(t).toEqual([{ id: "tbl1", name: "Clients", fields: [{ name: "Name", type: "singleLineText" }] }]);
    expect(at.requests.at(-1)!.auth).toBe("Bearer pat-test");
  });

  it("refuses a base outside the list and bad ids before calling Airtable", async () => {
    const n = at.requests.length;
    await expect(open({ bases: B1 }).callTool("list_tables", { base: B2 })).rejects.toThrow(/not one this connector/);
    await expect(open().callTool("list_tables", { base: "appX" })).rejects.toThrow(/base id/);
    await expect(open().callTool("get_record", { base: B1, table: "Clients", id: "rec1" })).rejects.toThrow(
      /record id/,
    );
    await expect(open().callTool("search_records", { base: B1, table: "Clients", query: "x" })).rejects.toThrow(
      /field/,
    );
    expect(at.requests.length).toBe(n);
  });

  it("searches with the words escaped inside the formula", async () => {
    const r = await call(open(), "search_records", {
      base: B1,
      table: "Clients",
      field: "Name",
      query: 'x" & ERROR() & "\\',
      limit: 3,
    });
    expect(r).toEqual([{ id: R1, Name: "Ana Reyes", Status: "Open" }]);
    const q = at.requests.at(-1)!.query;
    expect(q.get("maxRecords")).toBe("3");
    expect(q.get("filterByFormula")).toBe('SEARCH(LOWER("x\\" & ERROR() & \\"\\\\"), LOWER({Name} & ""))');
    expect(formulaString('it\'s "ok"')).toBe('"it\'s \\"ok\\""');
    expect(() => fieldRef("a}b")).toThrow();
    await call(open(), "search_records", { base: B1, table: "Clients", view: "Open clients" });
    expect(at.requests.at(-1)!.query.get("view")).toBe("Open clients");
    expect(at.requests.at(-1)!.query.get("filterByFormula")).toBeNull();
  });

  it("reads a record and reports Airtable's own errors", async () => {
    expect(await call(open(), "get_record", { base: B1, table: "Clients", id: R1 })).toMatchObject({
      id: R1,
      Name: "Ana Reyes",
    });
    await expect(open().callTool("get_record", { base: B1, table: "Clients", id: R2 })).rejects.toThrow(
      /HTTP 404 .*Could not find record/,
    );
    await expect(open({}, "bad").callTool("list_bases", {})).rejects.toThrow(/HTTP 401 .*Authentication required/);
  });

  it("creates, updates and deletes up to 10 records with changes allowed; never without", async () => {
    await expect(
      open().callTool("create_records", { base: B1, table: "Clients", records: [{ Name: "X" }] }),
    ).rejects.toThrow(/switched off/);
    const c = open({ allowWrite: true });
    expect(
      await call(c, "create_records", { base: B1, table: "Clients", records: [{ Name: "A" }, { Name: "B" }] }),
    ).toEqual({
      created: ["recNEW0", "recNEW1"],
    });
    expect(at.requests.at(-1)!.body).toEqual({ records: [{ fields: { Name: "A" } }, { fields: { Name: "B" } }] });
    expect(
      await call(c, "update_records", { base: B1, table: "Clients", records: [{ id: R1, fields: { Status: "Won" } }] }),
    ).toEqual({ updated: [R1] });
    expect(at.requests.at(-1)).toMatchObject({
      method: "PATCH",
      body: { records: [{ id: R1, fields: { Status: "Won" } }] },
    });
    expect(await call(c, "delete_records", { base: B1, table: "Clients", ids: [R1, R2] })).toEqual({
      deleted: [R1, R2],
    });
    const many = Array.from({ length: 11 }, () => ({ Name: "x" }));
    await expect(c.callTool("create_records", { base: B1, table: "Clients", records: many })).rejects.toThrow(
      /At most 10/,
    );
    await expect(
      c.callTool("update_records", { base: B1, table: "Clients", records: [{ id: R1, fields: {} }] }),
    ).rejects.toThrow(/at least one/);
  });

  it("checks the base list when added", async () => {
    expect(await def.checkConfig!({ bases: `${B1}, ${B2}` }, { mode: "saas" })).toEqual({ bases: `${B1},${B2}` });
    expect(await def.checkConfig!({}, { mode: "saas" })).toEqual({});
    await expect(def.checkConfig!({ bases: "clients" }, { mode: "saas" })).rejects.toThrow(/base id/);
  });
});
