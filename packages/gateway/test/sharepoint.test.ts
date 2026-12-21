import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { libraryPath, SHAREPOINT_KINDS, sharePointScopes } from "../src/connectors/sharepoint";
import { call, expectWriteSwitch, openKind } from "./connector-harness";
import { type MockServer, startMock } from "./mock-server";

/** SharePoint sites, libraries and lists against a stand-in of Microsoft Graph. */
const def = SHAREPOINT_KINDS.sharepoint!;
const SITE = "contoso.sharepoint.com,11111111-1111-1111-1111-111111111111,22222222-2222-2222-2222-222222222222";
let g: MockServer;
const dec = (s: string) => decodeURIComponent(s);

beforeAll(async () => {
  g = await startMock((r) => {
    if (r.auth !== "Bearer at-ms-1") return { status: 401, json: { error: { message: "InvalidAuthenticationToken" } } };
    const p = dec(r.path);
    if (p === "/sites" && r.method === "GET")
      return {
        json: { value: [{ id: SITE, displayName: "Finance", webUrl: "https://contoso.sharepoint.com/sites/Finance" }] },
      };
    if (p === "/me/followedSites") return { json: { value: [{ id: SITE, displayName: "Finance" }] } };
    if (p === "/sites/contoso.sharepoint.com:/sites/Finance") return { json: { id: SITE } };
    if (p === "/sites/contoso.sharepoint.com:/sites/Nope")
      return { status: 404, json: { error: { message: "Requested site could not be found" } } };
    if (p === `/sites/${SITE}/drives`)
      return {
        json: {
          value: [
            { id: "b!lib1", name: "Documents" },
            { id: "b!lib2", name: "Contracts" },
          ],
        },
      };
    if (p === `/sites/${SITE}/drive/root/children` || p === "/drives/b!lib2/root:/2026/Q4:/children")
      return {
        json: {
          value: [
            {
              id: "f1",
              name: "Budget.csv",
              size: 30,
              file: { mimeType: "text/csv" },
              parentReference: { driveId: "b!lib1" },
            },
            { id: "d1", name: "Reports", folder: {} },
          ],
        },
      };
    if (p.startsWith(`/sites/${SITE}/drive/root/search(q='`))
      return { json: { value: [{ id: "f1", name: "Budget.csv", size: 30, file: {} }] } };
    if (p === `/sites/${SITE}/drive/items/f1` && r.method === "GET")
      return { json: { id: "f1", name: "Budget.csv", size: 30, file: { mimeType: "text/csv" } } };
    if (p === `/sites/${SITE}/drive/items/f1/content`) return { text: "year,total\n2026,4471" };
    if (p === `/sites/${SITE}/drive/items/d1`) return { json: { id: "d1", name: "Reports", folder: {} } };
    if (p === `/sites/${SITE}/drive/items/pdf1`)
      return { json: { id: "pdf1", name: "Scan.pdf", size: 9, file: { mimeType: "application/pdf" } } };
    if (p === `/sites/${SITE}/drive/items/pdf1/content`) return { text: "%PDF-1.4 " };
    if (p === `/sites/${SITE}/lists`)
      return {
        json: {
          value: [
            { id: "L1", displayName: "Orders", list: { template: "genericList" } },
            { id: "L2", displayName: "Documents", list: { template: "documentLibrary" } },
          ],
        },
      };
    if (p === `/sites/${SITE}/lists/Orders/items` && r.method === "GET")
      return {
        json: {
          value: [{ id: "1", fields: { Title: "Order 4471", Status: "Open", "@odata.etag": "x", _UIVersion: 1 } }],
        },
      };
    if (p === `/sites/${SITE}/lists/Orders/items` && r.method === "POST") return { status: 201, json: { id: "2" } };
    if (p === `/sites/${SITE}/drive/root:/Minutes/Note.txt:/content` && r.method === "PUT") {
      if (r.query.get("@microsoft.graph.conflictBehavior") === "fail" && r.raw === "exists")
        return { status: 409, json: { error: { message: "nameAlreadyExists" } } };
      return { status: 201, json: { id: "n1", name: "Note.txt", size: r.raw.length, file: {} } };
    }
    if (p === `/sites/${SITE}/drive/root:/Minutes:/children` && r.method === "POST")
      return { status: 201, json: { id: "d2", name: r.body.name, folder: {} } };
    if (p === `/sites/${SITE}/drive/root:/Archive` && r.method === "GET") return { json: { id: "d9", folder: {} } };
    if (p === `/sites/${SITE}/drive/root:/Budget.csv` && r.method === "GET") return { json: { id: "f1", file: {} } };
    if (p === `/sites/${SITE}/drive/items/f1` && r.method === "PATCH")
      return { json: { id: "f1", name: r.body.name ?? "Budget.csv", file: {} } };
    if (p === `/sites/${SITE}/drive/items/f1` && r.method === "DELETE") return { status: 204 };
    return { status: 404, json: { error: { message: `no route ${r.method} ${p}` } } };
  });
});
afterAll(() => g.close());

const env = () => ({ MS_GRAPH_BASE: g.url });
const open = (config: Record<string, unknown> = {}) => openKind(def, { token: "at-ms-1", env: env(), config });

describe("SharePoint", () => {
  it("has the right scopes and write switch", async () => {
    await expectWriteSwitch(def);
    expect(sharePointScopes({})).toEqual(["offline_access", "User.Read", "Sites.Read.All"]);
    expect(sharePointScopes({ allowWrite: true })).toContain("Sites.ReadWrite.All");
  });

  it("finds sites, resolves a site address once and lists libraries and files", async () => {
    const c = open({ site: "https://contoso.sharepoint.com/sites/Finance" });
    expect(await call(c, "list_sites", { query: "fin" })).toEqual([
      { id: SITE, name: "Finance", link: "https://contoso.sharepoint.com/sites/Finance" },
    ]);
    expect(g.requests.at(-1)!.query.get("search")).toBe("fin");
    expect((await call(c, "list_sites", { followed: true }))[0].name).toBe("Finance");
    expect(await call(c, "list_libraries")).toEqual([
      { id: "b!lib1", name: "Documents" },
      { id: "b!lib2", name: "Contracts" },
    ]);
    const files = await call(c, "list_files");
    expect(files[0]).toMatchObject({ id: "f1", type: "file", size: 30, library: "b!lib1" });
    expect(files[1]).toMatchObject({ id: "d1", type: "folder" });
    const n = g.requests.filter((r) => dec(r.path).includes(":/sites/Finance")).length;
    expect(n).toBe(1); // cached after the first lookup
    expect(await call(c, "list_files", { library: "b!lib2", folder: "2026/Q4" })).toHaveLength(2);
  });

  it("searches, reads text, downloads bytes and refuses folders", async () => {
    const c = open();
    expect(await call(c, "search_files", { site: SITE, query: "budget's" })).toHaveLength(1);
    expect(dec(g.requests.at(-1)!.path)).toContain("search(q='budget''s')");
    expect(await call(c, "read_file", { site: SITE, file: "f1" })).toMatchObject({ text: "year,total\n2026,4471" });
    expect(await call(c, "read_file", { site: SITE, file: "d1" })).toMatchObject({
      note: expect.stringMatching(/folder/),
    });
    const pdf = await call(c, "download_file", { site: SITE, file: "pdf1" });
    expect(Buffer.from(pdf.data, "base64").toString()).toBe("%PDF-1.4 ");
    await expect(c.callTool("download_file", { site: SITE, file: "d1" })).rejects.toThrow(/folder/);
  });

  it("reads lists and their items without system fields", async () => {
    const c = open({ site: SITE });
    expect(await call(c, "list_lists")).toEqual([{ id: "L1", name: "Orders" }]);
    expect(await call(c, "list_list_items", { list: "Orders" })).toEqual([
      { id: "1", fields: { Title: "Order 4471", Status: "Open" } },
    ]);
  });

  it("checks sites, paths and ids before calling Graph, and passes Graph's errors on", async () => {
    const c = open({ allowWrite: true });
    const before = g.requests.length;
    await expect(c.callTool("list_libraries", {})).rejects.toThrow(/which site/);
    await expect(c.callTool("list_libraries", { site: "https://evil.example.com/sites/x" })).rejects.toThrow(
      /sharepoint\.com/,
    );
    await expect(c.callTool("list_files", { site: SITE, folder: "../../me" })).rejects.toThrow(/not allowed/);
    await expect(c.callTool("read_file", { site: SITE, file: "../x" })).rejects.toThrow(/file id/);
    await expect(c.callTool("list_files", { site: SITE, library: "a/b" })).rejects.toThrow(/library id/);
    await expect(c.callTool("upload_file", { site: SITE, name: "a/b.txt", text: "x" })).rejects.toThrow(
      /allowed file name/,
    );
    await expect(c.callTool("upload_file", { site: SITE, name: "b.txt" })).rejects.toThrow(/text or as base64/);
    await expect(
      c.callTool("upload_file", {
        site: SITE,
        name: "b.bin",
        base64: Buffer.alloc(4 * 1024 * 1024 + 1).toString("base64"),
      }),
    ).rejects.toThrow(/4 MB/);
    await expect(c.callTool("add_list_item", { site: SITE, list: "Orders", fields: { "bad col": 1 } })).rejects.toThrow(
      /column/,
    );
    await expect(c.callTool("list_list_items", { site: SITE, list: "x/../y" })).rejects.toThrow(/list id/);
    expect(g.requests.length).toBe(before);
    expect(() => libraryPath("a/./b")).toThrow();
    await expect(c.callTool("list_libraries", { site: "https://contoso.sharepoint.com/sites/Nope" })).rejects.toThrow(
      /HTTP 404 .*could not be found/,
    );
  });

  it("uploads, makes folders, moves, deletes and adds list items with changes allowed only", async () => {
    await expect(open().callTool("delete_file", { site: SITE, file: "f1" })).rejects.toThrow(/switched off/);
    const c = open({ site: SITE, allowWrite: true });
    const up = await call(c, "upload_file", { folder: "Minutes", name: "Note.txt", text: "hello" });
    expect(up.uploaded).toMatchObject({ id: "n1", name: "Note.txt" });
    expect(g.requests.at(-1)!.headers["content-type"]).toMatch(/text\/plain/);
    expect(g.requests.at(-1)!.query.get("@microsoft.graph.conflictBehavior")).toBe("fail");
    await expect(c.callTool("upload_file", { folder: "Minutes", name: "Note.txt", text: "exists" })).rejects.toThrow(
      /409 .*nameAlreadyExists/,
    );
    await call(c, "upload_file", {
      folder: "Minutes",
      name: "Note.txt",
      base64: Buffer.from("exists").toString("base64"),
      overwrite: true,
    });
    expect(g.requests.at(-1)!.query.get("@microsoft.graph.conflictBehavior")).toBe("replace");
    expect((await call(c, "make_folder", { folder: "Minutes", name: "2026" })).made).toMatchObject({ type: "folder" });
    expect(g.requests.at(-1)!.body).toMatchObject({
      name: "2026",
      folder: {},
      "@microsoft.graph.conflictBehavior": "fail",
    });
    expect((await call(c, "move_file", { file: "f1", to: "Archive", newName: "Budget-2026.csv" })).moved.name).toBe(
      "Budget-2026.csv",
    );
    expect(g.requests.at(-1)!.body).toEqual({ parentReference: { id: "d9" }, name: "Budget-2026.csv" });
    await expect(c.callTool("move_file", { file: "f1", to: "Budget.csv" })).rejects.toThrow(/not a folder/);
    expect(await call(c, "delete_file", { file: "f1" })).toMatchObject({ deleted: "f1" });
    expect(await call(c, "add_list_item", { list: "Orders", fields: { Title: "New", Amount: 12 } })).toMatchObject({
      added: "2",
    });
    expect(g.requests.at(-1)!.body).toEqual({ fields: { Title: "New", Amount: 12 } });
  });
});
