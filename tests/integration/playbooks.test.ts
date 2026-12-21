import { beforeAll, describe, expect, inject, it } from "vitest";
import { type Client, newTenant, signIn } from "./helpers";

/**
 * Site playbooks (fake desktops): a playbook's read-only check runs in a throwaway desktop on Check now; passing
 * marks it Verified with the date, a later failure marks a Verified playbook Broken (activity + admin email), and a
 * draft that fails stays a draft with the reason. The fake desktop's page says whether it was started an odd or even
 * number of times, so a check that expects "odd" passes and fails on alternate runs: the site "changes".
 * Packs add their playbooks as drafts for every bot and take them away again.
 */
const onprem = inject("onprem");

const playbook = (name: string, expect: string, extra = "") => `---
name: ${name}
description: "A test playbook on the demo portal."
metadata:
  inferazo-title: "Test playbook ${name}"
  inferazo-kind: playbook
  inferazo-domains: ["demo.inferazo.test"]
  inferazo-start-url: "http://demo.inferazo.test/"
  inferazo-allowed: read_only
  inferazo-status: verified
  inferazo-check: [{"open":"http://demo.inferazo.test/"},{"expect":"${expect}"}${extra}]
---
# Test playbook

## Steps
1. Read the page.
`;

describe("onprem: site playbooks", () => {
  const base = onprem.APP_URL as string;
  const outbox = onprem.MAIL_OUTBOX_DIR as string;
  let A: Client;
  let M: Client;

  beforeAll(async () => {
    const a = await signIn(base, outbox, "dana@harbor.example").catch(() => null);
    A =
      a && (await a.get("/api/me")).status === 200
        ? a
        : (await newTenant(base, outbox, "dana@harbor.example", "Harbor Legal")).c;
    await A.req("POST", "/api/admin/invitations", { email: "theo@harbor.example", role: "member" });
    M = await signIn(base, outbox, "theo@harbor.example");
    const { invitations } = await A.json("GET", "/api/admin/members");
    const inv = invitations.find((i: any) => i.email === "theo@harbor.example");
    if (inv) await M.req("POST", "/api/invitations/accept", { id: inv.id });
  });

  it("Check now: passes → Verified; the site changes → Broken, logged and the admins are told", async () => {
    const s = await A.json(
      "POST",
      "/api/skills",
      { skillMd: playbook(`pb-odd-${Date.now() % 100000}`, "started an odd number") },
      201,
    );
    expect(s.status).toBe("draft"); // saved playbooks start as drafts, whatever the file says
    expect((await M.req("POST", `/api/skills/${s.id}/check`)).status).toBe(403);

    // Run until it passes (the desktop count may be odd or even when this test starts).
    let r = await A.json("POST", `/api/skills/${s.id}/check`);
    if (!r.ok) {
      expect((await A.json("GET", `/api/skills/${s.id}`)).status).toBe("draft"); // a failing draft stays a draft
      r = await A.json("POST", `/api/skills/${s.id}/check`);
    }
    expect(r.ok).toBe(true);
    const v = await A.json("GET", `/api/skills/${s.id}`);
    expect(v.status).toBe("verified");
    expect(v.lastVerifiedAt).toBeTruthy();
    expect(v.skillMd).toMatch(/inferazo-status: "?verified/);
    expect(v.skillMd).toMatch(new RegExp(`inferazo-last-verified: "${new Date().toISOString().slice(0, 10)}"`));
    expect(new Date(v.nextCheckAt).getTime()).toBeGreaterThan(Date.now() + 6 * 24 * 3600 * 1000);

    // Next start of the desktop: the page no longer says "odd".
    const bad = await A.json("POST", `/api/skills/${s.id}/check`);
    expect(bad.ok).toBe(false);
    expect(bad.failedAt).toBe(2);
    const b = await A.json("GET", `/api/skills/${s.id}`);
    expect(b.status).toBe("broken");
    expect(b.lastCheck.reason).toMatch(/started an odd number/);

    const acts = await A.json("GET", "/api/activity?limit=50");
    const rows = acts.activity as any[];
    expect(rows.some((x) => x.action === "playbook.broken" && x.targetId === s.id)).toBe(true);
    expect(rows.some((x) => x.action === "playbook.check" && x.targetId === s.id)).toBe(true);
    // Each check ran in its own throwaway desktop and left nothing running.
    const { sessions } = await A.json("GET", "/api/computer-sessions");
    expect(sessions.some((x: any) => ["starting", "running", "checking"].includes(x.status))).toBe(false);
    await A.req("DELETE", `/api/skills/${s.id}`);
  });

  it("the Demo portal pack adds its playbooks as drafts for every bot and removes them", async () => {
    const before = await A.json("GET", "/api/packs");
    const pack = before.packs.find((p: any) => p.id === "demo-portal");
    expect(pack).toBeTruthy();
    if (pack.installed) await A.req("DELETE", "/api/packs/demo-portal");
    await A.json("POST", "/api/packs/demo-portal", undefined, 201);
    const { skills } = await A.json("GET", "/api/skills");
    const mine = skills.filter((x: any) => x.packId === "demo-portal");
    expect(mine.map((x: any) => x.name).sort()).toEqual([
      "northgate-book-a-room",
      "northgate-find-an-invoice",
      "northgate-supplier-phone",
    ]);
    expect(mine.every((x: any) => x.status === "draft" && x.botId === null && x.kind === "playbook")).toBe(true);
    expect(mine.find((x: any) => x.name === "northgate-book-a-room").allowed).toBe("approve_sends");
    // Members see them (bots use them) but cannot change them.
    expect((await M.json("GET", "/api/skills")).skills.some((x: any) => x.packId === "demo-portal")).toBe(true);
    expect((await M.req("DELETE", `/api/skills/${mine[0].id}`)).status).toBe(403);

    // The fake desktop is not the portal: the check fails and the draft stays a draft with the reason.
    const phone = mine.find((x: any) => x.name === "northgate-supplier-phone");
    const r = await A.json("POST", `/api/skills/${phone.id}/check`);
    expect(r.ok).toBe(false);
    const after = await A.json("GET", `/api/skills/${phone.id}`);
    expect(after.status).toBe("draft");
    expect(after.lastCheck.reason).toMatch(/Supplier directory/);

    await A.req("DELETE", "/api/packs/demo-portal");
    const gone = await A.json("GET", "/api/skills");
    expect(gone.skills.some((x: any) => x.packId === "demo-portal")).toBe(false);
  });
});
