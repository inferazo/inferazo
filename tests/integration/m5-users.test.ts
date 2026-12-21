import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { T } from "./env";
import { type Client, inviteLink, newTenant, signIn } from "./helpers";

/** S.adduser / S.removeuser: invite, accept, remove with the "their chats" choice, access stops at once. */
const env = inject("saas");
const base = env.APP_URL as string;
const outbox = env.MAIL_OUTBOX_DIR as string;

let A: Client;
let tenantA = "";
let owner: pg.Client;

async function addMember(email: string) {
  await A.json("POST", "/api/admin/invitations", { email, role: "member" }, 201);
  const c = await signIn(base, outbox, email);
  const id = inviteLink(outbox, email);
  await c.json("POST", "/api/invitations/accept", { id });
  const me = await c.json("GET", "/api/me");
  expect(me.role).toBe("member");
  const list = await A.json("GET", "/api/admin/members");
  const m = list.members.find((x: any) => x.email === email);
  await owner.query("INSERT INTO chats (id, tenant_id, user_id, title) VALUES ($1, $2, $3, 'kept or not')", [
    `chat-${m.userId}`,
    tenantA,
    m.userId,
  ]);
  return { c, m };
}

beforeAll(async () => {
  owner = new pg.Client({ connectionString: T.ownerUrlFor("iz_saas") });
  await owner.connect();
  ({ c: A, tenantId: tenantA } = await newTenant(base, outbox, "uma@users-a.example", "Users A"));
});
afterAll(async () => {
  await owner.end();
});

describe("remove a person", () => {
  it("keeps their chats by default and their access stops at once", async () => {
    const { c, m } = await addMember("kim@users-a.example");
    expect((await c.get("/api/chats")).status).toBe(200);
    const r = await A.json("DELETE", `/api/admin/members/${m.id}`);
    expect(r.chatsDeleted).toBe(0);
    expect((await c.get("/api/chats")).status).toBe(403);
    const left = await owner.query("SELECT count(*)::int AS n FROM chats WHERE user_id = $1", [m.userId]);
    expect(left.rows[0].n).toBe(1);
  });

  it("deletes their chats now when asked, and logs the choice", async () => {
    const { c, m } = await addMember("lee@users-a.example");
    expect((await A.del(`/api/admin/members/${m.id}?chats=bogus`)).status).toBe(400);
    const r = await A.json("DELETE", `/api/admin/members/${m.id}?chats=delete`);
    expect(r.chatsDeleted).toBe(1);
    expect((await c.get("/api/chats")).status).toBe(403);
    const left = await owner.query("SELECT count(*)::int AS n FROM chats WHERE user_id = $1", [m.userId]);
    expect(left.rows[0].n).toBe(0);
    const log = await owner.query(
      "SELECT detail FROM activity_log WHERE tenant_id = $1 AND action = 'admin.member_remove' ORDER BY created_at DESC LIMIT 1",
      [tenantA],
    );
    expect(log.rows[0].detail).toMatchObject({ email: "lee@users-a.example", chats: "delete", chatsDeleted: 1 });
  });
});

describe("the last owner", () => {
  it("can't be demoted or removed, by themselves or an admin; with a second owner they can step down", async () => {
    const list = await A.json("GET", "/api/admin/members");
    const me = list.members.find((x: any) => x.email === "uma@users-a.example");
    expect(list.me).toBe(me.userId);
    // The only owner can't make themselves an admin or member.
    const r = await A.patch(`/api/admin/members/${me.id}`, { role: "admin" });
    expect(r.status).toBe(400);
    expect((await r.json()).code).toBe("last_owner");
    // An admin can't demote or remove the owner either.
    const { c: adm, m: admRow } = await addMember("ada@users-a.example");
    await A.json("PATCH", `/api/admin/members/${admRow.id}`, { role: "admin" });
    expect((await adm.patch(`/api/admin/members/${me.id}`, { role: "member" })).status).toBe(403);
    expect((await adm.del(`/api/admin/members/${me.id}`)).status).toBe(403);
    // With a second owner, the first may step down; then the new one is the last owner and is protected.
    await A.json("PATCH", `/api/admin/members/${admRow.id}`, { role: "owner" });
    await A.json("PATCH", `/api/admin/members/${me.id}`, { role: "admin" });
    const r2 = await adm.patch(`/api/admin/members/${admRow.id}`, { role: "member" });
    expect(r2.status).toBe(400);
    const roles = (await adm.json("GET", "/api/admin/members")).members.map((x: any) => x.role).sort();
    expect(roles.filter((x: string) => x === "owner")).toHaveLength(1);
  });
});
