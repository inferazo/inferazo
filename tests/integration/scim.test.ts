import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { Client, newTenant, signIn } from "./helpers";

// SCIM 2.0 provisioning, following what Microsoft's SCIM validator and Okta's SCIM tests send. On-prem server (the
// shared Harbor Legal workspace; everything made here is removed at the end) plus one hosted-trial check.
const onprem = inject("onprem");
const base = onprem.APP_URL as string;
const outbox = onprem.MAIL_OUTBOX_DIR as string;
let admin: Client;
let token = "";

const USER = "urn:ietf:params:scim:schemas:core:2.0:User";
const GROUP = "urn:ietf:params:scim:schemas:core:2.0:Group";
const PATCH = "urn:ietf:params:scim:api:messages:2.0:PatchOp";
const ERROR = "urn:ietf:params:scim:api:messages:2.0:Error";

async function scim(method: string, path: string, body?: unknown, t = token) {
  const r = await fetch(`${base}/scim/v2${path}`, {
    method,
    headers: { authorization: `Bearer ${t}`, "content-type": "application/scim+json", accept: "application/scim+json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  return { status: r.status, headers: r.headers, body: text ? JSON.parse(text) : null };
}

const q = (s: string) => encodeURIComponent(s);

async function memberRole(email: string): Promise<string | null> {
  const list = await admin.json("GET", "/api/admin/members");
  return list.members.find((m: any) => m.email === email)?.role ?? null;
}

beforeAll(async () => {
  admin = await signIn(base, outbox, "dana@harbor.example").catch(
    async () => (await newTenant(base, outbox, "dana@harbor.example", "Harbor Legal")).c,
  );
  if ((await admin.req("GET", "/api/me")).status !== 200)
    await admin.json("POST", "/api/onboarding", { name: "Harbor Legal" }, 201);
});

afterAll(async () => {
  for (const u of (await scim("GET", "/Users")).body?.Resources ?? [])
    if (u.userName !== "dana@harbor.example") await scim("DELETE", `/Users/${u.id}`);
  for (const g of (await scim("GET", "/Groups")).body?.Resources ?? []) await scim("DELETE", `/Groups/${g.id}`);
  await admin.req("PUT", "/api/settings/sso", { groupRoles: [] });
  await admin.req("DELETE", "/api/settings/scim");
});

describe("SCIM token", () => {
  it("is made by an admin, shown once, and required", async () => {
    expect((await scim("GET", "/Users", undefined, "")).status).toBe(401);
    const r = await admin.json("POST", "/api/settings/scim");
    token = r.newToken;
    expect(token).toMatch(/^izscim\./);
    expect(r.baseUrl).toBe(`${base}/scim/v2`);
    expect((await admin.json("GET", "/api/settings/scim")).newToken).toBeUndefined();
    const bad = await scim("GET", "/Users", undefined, `${token.slice(0, -4)}AAAA`);
    expect(bad.status).toBe(401);
    expect(bad.body.schemas).toEqual([ERROR]);
    expect((await scim("GET", "/Users")).status).toBe(200);
  });

  it("serves the discovery documents", async () => {
    const spc = await scim("GET", "/ServiceProviderConfig");
    expect(spc.body.patch.supported).toBe(true);
    expect(spc.headers.get("content-type")).toMatch(/application\/scim\+json/);
    expect((await scim("GET", "/ResourceTypes")).body.Resources.map((r: any) => r.id)).toEqual(["User", "Group"]);
    expect((await scim("GET", `/Schemas/${USER}`)).body.id).toBe(USER);
  });
});

describe("Users", () => {
  let id = "";
  const email = "ola.nordmann@harbor.example";

  it("filter on a missing userName gives an empty list", async () => {
    const r = await scim("GET", `/Users?filter=${q(`userName eq "${email}"`)}`);
    expect(r.body).toMatchObject({ totalResults: 0, Resources: [], startIndex: 1 });
  });

  it("creates a user (201, Location), who joins the workspace; a second create is 409 uniqueness", async () => {
    const r = await scim("POST", "/Users", {
      schemas: [USER],
      userName: email,
      externalId: "ext-ola",
      name: { givenName: "Ola", familyName: "Nordmann" },
      displayName: "Ola Nordmann",
      emails: [{ primary: true, type: "work", value: email }],
      active: true,
    });
    expect(r.status).toBe(201);
    id = r.body.id;
    expect(r.headers.get("location")).toBe(`${base}/scim/v2/Users/${id}`);
    expect(r.body).toMatchObject({
      userName: email,
      active: true,
      name: { givenName: "Ola" },
      meta: { resourceType: "User" },
    });
    expect(await memberRole(email)).toBe("member");
    const dup = await scim("POST", "/Users", {
      schemas: [USER],
      userName: email.toUpperCase(),
      emails: [{ value: email }],
    });
    expect(dup.status).toBe(409);
    expect(dup.body.scimType).toBe("uniqueness");
  });

  it("reads by id, by userName (any case) and by externalId; unknown ids are 404", async () => {
    expect((await scim("GET", `/Users/${id}`)).body.userName).toBe(email);
    const byName = await scim("GET", `/Users?filter=${q(`userName eq "${email.toUpperCase()}"`)}`);
    expect(byName.body.totalResults).toBe(1);
    expect((await scim("GET", `/Users?filter=${q('externalId eq "ext-ola"')}`)).body.Resources[0].id).toBe(id);
    const nf = await scim("GET", "/Users/00000000-0000-0000-0000-000000000000");
    expect(nf.status).toBe(404);
    expect(nf.body.schemas).toEqual([ERROR]);
    expect((await scim("GET", `/Users?filter=${q('title co "x"')}`)).status).toBe(400);
  });

  it("PATCH with paths (Entra), with a value object (Okta), and PUT replace", async () => {
    const p = await scim("PATCH", `/Users/${id}`, {
      schemas: [PATCH],
      Operations: [
        { op: "Replace", path: "displayName", value: "Ola N." },
        { op: "replace", path: "name.givenName", value: "Olav" },
        { op: "replace", path: 'emails[type eq "work"].value', value: email },
        { op: "Add", path: "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User:department", value: "Law" },
      ],
    });
    expect(p.status).toBe(200);
    expect(p.body).toMatchObject({ displayName: "Ola N.", name: { givenName: "Olav" } });
    const o = await scim("PATCH", `/Users/${id}`, {
      schemas: [PATCH],
      Operations: [{ op: "replace", value: { "name.familyName": "N", displayName: "Ola" } }],
    });
    expect(o.body).toMatchObject({ displayName: "Ola", name: { familyName: "N" } });
    const put = await scim("PUT", `/Users/${id}`, {
      schemas: [USER],
      userName: email,
      name: { givenName: "Ola", familyName: "Nordmann" },
      emails: [{ value: email, primary: true }],
      active: true,
    });
    expect(put.body).toMatchObject({ name: { givenName: "Ola", familyName: "Nordmann" }, active: true });
    expect(put.body.displayName).toBeUndefined();
  });

  it("deactivating signs the person out and blocks sign-in; reactivating restores their role", async () => {
    const ola = await signIn(base, outbox, email);
    expect((await ola.req("GET", "/api/me")).status).toBe(200);
    const d = await scim("PATCH", `/Users/${id}`, {
      schemas: [PATCH],
      Operations: [{ op: "Replace", path: "active", value: "False" }],
    });
    expect(d.body.active).toBe(false);
    expect((await ola.req("GET", "/api/me")).status).toBe(401);
    expect(await memberRole(email)).toBeNull();
    await expect(signIn(base, outbox, email)).rejects.toThrow();
    const log = await admin.json("GET", "/api/activity?action=scim.user_deactivate");
    expect(log.activity[0].detail).toMatchObject({ email, by: "SCIM" });
    const a = await scim("PATCH", `/Users/${id}`, {
      schemas: [PATCH],
      Operations: [{ op: "replace", value: { active: true } }],
    });
    expect(a.body.active).toBe(true);
    expect(await memberRole(email)).toBe("member");
    expect((await (await signIn(base, outbox, email)).req("GET", "/api/me")).status).toBe(200);
  });

  it("an existing member is found by userName and linked, not duplicated; the only owner cannot be deactivated", async () => {
    const r = await scim("GET", `/Users?filter=${q('userName eq "dana@harbor.example"')}`);
    expect(r.body.totalResults).toBe(1);
    const again = await scim("GET", `/Users?filter=${q('userName eq "dana@harbor.example"')}`);
    expect(again.body.Resources[0].id).toBe(r.body.Resources[0].id);
    const d = await scim("PATCH", `/Users/${r.body.Resources[0].id}`, {
      schemas: [PATCH],
      Operations: [{ op: "replace", path: "active", value: false }],
    });
    expect(d.status).toBe(400);
    expect(d.body.scimType).toBe("mutability");
    expect(await memberRole("dana@harbor.example")).toBe("owner");
  });

  it("pages with startIndex and count", async () => {
    const r = await scim("GET", "/Users?startIndex=1&count=1");
    expect(r.body.itemsPerPage).toBe(1);
    expect(r.body.totalResults).toBeGreaterThanOrEqual(2);
  });
});

describe("Groups give roles", () => {
  let uid = "";
  let gid = "";
  const email = "kari@harbor.example";

  it("group membership maps to a role through the workspace's mappings", async () => {
    await admin.json("PUT", "/api/settings/sso", { groupRoles: [{ group: "Inferazo Admins", role: "admin" }] });
    uid = (
      await scim("POST", "/Users", { schemas: [USER], userName: email, emails: [{ value: email, primary: true }] })
    ).body.id;
    expect(await memberRole(email)).toBe("member");
    const g = await scim("POST", "/Groups", {
      schemas: [GROUP],
      displayName: "Inferazo Admins",
      externalId: "g-1",
      members: [{ value: uid }],
    });
    expect(g.status).toBe(201);
    gid = g.body.id;
    expect(g.body.members).toEqual([expect.objectContaining({ value: uid })]);
    expect(await memberRole(email)).toBe("admin");
    expect((await scim("GET", `/Users/${uid}`)).body.groups[0]).toMatchObject({
      value: gid,
      display: "Inferazo Admins",
    });
  });

  it("filters, excludedAttributes=members, PATCH remove and add members, rename, delete", async () => {
    const f = await scim("GET", `/Groups?filter=${q('displayName eq "inferazo admins"')}&excludedAttributes=members`);
    expect(f.body.totalResults).toBe(1);
    expect(f.body.Resources[0].members).toBeUndefined();
    expect((await scim("POST", "/Groups", { schemas: [GROUP], displayName: "Inferazo Admins" })).status).toBe(409);
    await scim("PATCH", `/Groups/${gid}`, {
      schemas: [PATCH],
      Operations: [{ op: "Remove", path: `members[value eq "${uid}"]` }],
    });
    expect(await memberRole(email)).toBe("member");
    await scim("PATCH", `/Groups/${gid}`, {
      schemas: [PATCH],
      Operations: [{ op: "Add", path: "members", value: [{ value: uid }] }],
    });
    expect(await memberRole(email)).toBe("admin");
    const ren = await scim("PATCH", `/Groups/${gid}`, {
      schemas: [PATCH],
      Operations: [{ op: "Replace", path: "displayName", value: "Staff" }],
    });
    expect(ren.body.displayName).toBe("Staff");
    expect(await memberRole(email)).toBe("member");
    expect((await scim("DELETE", `/Groups/${gid}`)).status).toBe(204);
    expect((await scim("GET", `/Groups/${gid}`)).status).toBe(404);
  });

  it("DELETE removes the person from the workspace; later reads are 404", async () => {
    expect((await scim("DELETE", `/Users/${uid}`)).status).toBe(204);
    expect((await scim("GET", `/Users/${uid}`)).status).toBe(404);
    expect(await memberRole(email)).toBeNull();
  });

  it("a new token replaces the old one", async () => {
    const old = token;
    token = (await admin.json("POST", "/api/settings/scim")).newToken;
    expect((await scim("GET", "/Users", undefined, old)).status).toBe(401);
    expect((await scim("GET", "/Users")).status).toBe(200);
  });
});

describe("SCIM on Inferazo Cloud", () => {
  const saas = inject("saas");
  it("works only for the domains single sign-on claims", async () => {
    const { c } = await newTenant(
      saas.APP_URL as string,
      saas.MAIL_OUTBOX_DIR as string,
      "it@scim-trial.example",
      "SCIM Trial",
    );
    const t = (await c.json("POST", "/api/settings/scim")).newToken;
    const r = await fetch(`${saas.APP_URL}/scim/v2/Users`, {
      method: "POST",
      headers: { authorization: `Bearer ${t}`, "content-type": "application/scim+json" },
      body: JSON.stringify({ schemas: [USER], userName: "x@scim-trial.example" }),
    });
    expect(r.status).toBe(400);
    expect((await r.json()).detail).toMatch(/single sign-on/);
    // A token from one workspace never reads another's people.
    const other = await fetch(`${base}/scim/v2/Users`, { headers: { authorization: `Bearer ${t}` } });
    expect(other.status).toBe(401);
    const member = new Client(saas.APP_URL as string);
    expect((await member.get("/api/settings/scim")).status).toBe(401);
  });
});
