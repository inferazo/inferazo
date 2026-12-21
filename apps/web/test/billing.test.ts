import { createDecipheriv, createHmac, scryptSync } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { sealToPassphrase, stripSecrets } from "@/lib/server/billing/account";
import { kelviqEvents, verifyKelviqSignature } from "@/lib/server/billing/kelviq";
import type { BillingEvent } from "@/lib/server/billing/provider";
import { WebhookSignatureError } from "@/lib/server/billing/provider";
import { reminderDue } from "@/lib/server/billing/service";
import { aiCapFor, applyEvent, type SubState, settingsFor } from "@/lib/server/billing/state";
import { planSlot, serverDesktopCap, slotMessage } from "@/lib/server/computer-runtime";
import { settingsFrom } from "@/lib/server/computer-settings";
import { entitlementsOf } from "@/lib/server/entitlements";

const D = (s: string) => new Date(s);

describe("Kelviq webhook signature", () => {
  const secret = "kq_whsec_test_secret";
  const body = JSON.stringify({ id: "evt_1", type: "subscription.updated" });
  const sign = (id: string, ts: string, b: string) =>
    `v1,${createHmac("sha256", secret).update(`${id}.${ts}.${b}`).digest("hex")}`;
  const now = 1_800_000_000;

  it("accepts a good signature (also among several)", () => {
    const sig = sign("evt_1", String(now), body);
    expect(() =>
      verifyKelviqSignature(secret, body, { id: "evt_1", timestamp: String(now), signature: sig }, now),
    ).not.toThrow();
    expect(() =>
      verifyKelviqSignature(secret, body, { id: "evt_1", timestamp: String(now), signature: `v1,abc ${sig}` }, now),
    ).not.toThrow();
  });

  it("refuses a changed body, a wrong secret, missing headers and old timestamps", () => {
    const sig = sign("evt_1", String(now), body);
    const h = { id: "evt_1", timestamp: String(now), signature: sig };
    expect(() => verifyKelviqSignature(secret, `${body} `, h, now)).toThrow(WebhookSignatureError);
    expect(() => verifyKelviqSignature("kq_whsec_other", body, h, now)).toThrow(WebhookSignatureError);
    expect(() => verifyKelviqSignature(secret, body, { ...h, signature: null }, now)).toThrow(WebhookSignatureError);
    expect(() => verifyKelviqSignature("", body, h, now)).toThrow(WebhookSignatureError);
    expect(() => verifyKelviqSignature(secret, body, h, now + 301)).toThrow(/old/);
  });
});

describe("Kelviq events -> billing events", () => {
  afterEach(() => {
    delete process.env.KELVIQ_PLAN_PRO;
  });
  const sub = (type: string, o: Record<string, unknown>) => ({
    id: "e1",
    type,
    created_at: "2026-12-18T10:00:00Z",
    data: {
      object: {
        id: "sub_1",
        status: "active",
        plan: { identifier: "inferazo-pro" },
        recurrence: "1 year",
        billing_period_start_time: "2026-12-18T10:00:00Z",
        billing_period_end_time: "2027-12-18T10:00:00Z",
        end_date: null,
        customer: { customer_id: "tenant-1" },
        features: [{ identifier: "seats", quantity: 4 }],
        ...o,
      },
    },
  });

  it("maps a subscription with our plan id, tenant, interval, period and seats", () => {
    process.env.KELVIQ_PLAN_PRO = "inferazo-pro";
    const [e] = kelviqEvents(sub("subscription.created", {}));
    expect(e).toMatchObject({
      kind: "subscription",
      tenantId: "tenant-1",
      subscriptionId: "sub_1",
      plan: "pro",
      interval: "year",
      status: "active",
      cancelAtPeriodEnd: false,
      seats: 4,
    });
  });

  it("a scheduled cancel is active + cancelAtPeriodEnd; the cancelled event ends at end_date", () => {
    process.env.KELVIQ_PLAN_PRO = "inferazo-pro";
    expect(kelviqEvents(sub("subscription.updated", { end_date: "2027-12-18T10:00:00Z" }))[0]).toMatchObject({
      status: "active",
      cancelAtPeriodEnd: true,
    });
    const [c] = kelviqEvents(sub("subscription.cancelled", { status: "canceled", end_date: "2027-01-01T00:00:00Z" }));
    expect(c).toMatchObject({ status: "canceled" });
    expect(c?.periodEnd?.toISOString()).toBe("2027-01-01T00:00:00.000Z");
  });

  it("failed invoice -> past_due; paid top-up checkout -> topup; anything else -> ignore", () => {
    expect(
      kelviqEvents({ id: "e2", type: "invoice.payment_failed", data: { object: { subscription_id: "sub_1" } } })[0],
    ).toMatchObject({ kind: "subscription", subscriptionId: "sub_1", status: "past_due" });
    expect(
      kelviqEvents({
        id: "e3",
        type: "checkout.completed",
        data: { object: { id: "cs_9", status: "success", metadata: { tenant_id: "t1", pack: "hours20" } } },
      })[0],
    ).toMatchObject({ kind: "topup", tenantId: "t1", topup: { packId: "hours20", ref: "kelviq:cs_9" } });
    expect(kelviqEvents({ id: "e4", type: "customer.updated", data: { object: {} } })[0]?.kind).toBe("ignore");
  });
});

describe("subscription state machine", () => {
  const ev = (o: Partial<BillingEvent>): BillingEvent => ({
    provider: "fake",
    id: crypto.randomUUID(),
    kind: "subscription",
    type: "t",
    occurredAt: D("2026-12-18T10:00:00Z"),
    ...o,
  });
  const created = ev({
    subscriptionId: "s1",
    plan: "personal",
    interval: "month",
    status: "active",
    periodStart: D("2026-12-18T10:00:00Z"),
    periodEnd: D("2027-01-18T10:00:00Z"),
  });

  it("creates on the first full event; a partial one with nothing known is ignored", () => {
    expect(applyEvent(null, ev({ status: "past_due" })).result).toBe("ignored_unknown");
    const r = applyEvent(null, created);
    expect(r).toMatchObject({ result: "applied", periodRolled: true });
    expect(r.next).toMatchObject({ plan: "personal", status: "active", seats: 1 });
  });

  it("renewal rolls the period; a failure keeps the plan and only changes status", () => {
    const a = applyEvent(null, created).next as SubState;
    const renew = applyEvent(
      a,
      ev({
        occurredAt: D("2027-01-18T10:00:01Z"),
        status: "active",
        periodStart: D("2027-01-18T10:00:00Z"),
        periodEnd: D("2027-02-18T10:00:00Z"),
      }),
    );
    expect(renew).toMatchObject({ result: "applied", periodRolled: true });
    const fail = applyEvent(renew.next, ev({ occurredAt: D("2027-02-18T10:00:00Z"), status: "past_due" }));
    expect(fail.next).toMatchObject({ plan: "personal", status: "past_due", periodEnd: D("2027-02-18T10:00:00Z") });
    expect(fail.periodRolled).toBe(false);
  });

  it("out of order: an older event cannot undo a newer cancel; a replayed event changes nothing", () => {
    const a = applyEvent(null, created).next as SubState;
    const cancel = applyEvent(a, ev({ occurredAt: D("2026-12-20T00:00:00Z"), status: "canceled" }));
    const late = applyEvent(cancel.next, ev({ occurredAt: D("2026-12-19T00:00:00Z"), status: "active" }));
    expect(late.result).toBe("ignored_old");
    expect(late.next?.status).toBe("canceled");
    const again = applyEvent(cancel.next, ev({ occurredAt: D("2026-12-20T00:00:00Z"), status: "canceled" }));
    expect(again.next).toEqual(cancel.next);
  });

  it("grace counts from the first failure, not each retry", () => {
    const n = applyEvent(null, created).next as SubState;
    const first = D("2026-12-01T00:00:00Z");
    expect(settingsFor({ ...n, status: "past_due" }, { pastDueSince: null }, first).pastDueSince).toEqual(first);
    expect(
      settingsFor({ ...n, status: "past_due" }, { pastDueSince: first }, D("2026-12-03T00:00:00Z")).pastDueSince,
    ).toEqual(first);
    expect(settingsFor({ ...n, status: "active" }, { pastDueSince: first }, first).pastDueSince).toBeNull();
  });

  it("the AI cap is the plan's allowance plus this month's AI top-ups", () => {
    expect(aiCapFor("personal", 1, 0)).toBe(6);
    expect(aiCapFor("team", 5, 10)).toBe(54 + 20 + 10);
  });
});

describe("entitlements", () => {
  it("an install: unlimited, every feature on", () => {
    const e = entitlementsOf({ plan: "onprem" }, "onprem");
    expect(e).toMatchObject({ plan: "onprem", limits: null, vault: true, savedLogins: true, botEmail: true });
  });

  it("trial: no vault or saved logins; paid: on; read-only switches them off", () => {
    const trial = entitlementsOf({ plan: "trial", trialEndsAt: D("2999-01-01T00:00:00Z") }, "saas");
    expect(trial).toMatchObject({ plan: "trial", vault: false, savedLogins: false });
    const pro = entitlementsOf({ plan: "pro", planStatus: "active" }, "saas");
    expect(pro).toMatchObject({ vault: true, savedLogins: true, botEmail: true });
    expect(pro.limits?.concurrentDesktops).toBe(2);
    const ended = entitlementsOf({ plan: "pro", planStatus: "expired" }, "saas");
    expect(ended).toMatchObject({ vault: false, botEmail: false });
    expect(ended.access.level).toBe("read_only");
  });

  it("send caps and Library quota follow the plan; the trial and installs keep theirs", () => {
    expect(settingsFrom({}, true, null).sendsPerDay).toBe(10);
    expect(settingsFrom({}, true, { sendsPerDay: 100, libraryGb: 50 })).toMatchObject({
      sendsPerDay: 40,
      libraryQuotaGb: 50,
    });
    expect(settingsFrom({ sendsPerDay: 500 }, true, { sendsPerDay: 100, libraryGb: 50 }).sendsPerDay).toBe(100);
    expect(settingsFrom({}, false, null).sendsPerDay).toBe(40);
    // Security floors do not move with the plan: the hosted service never reaches internal hosts.
    expect(settingsFrom({ allowInternal: true }, true, { sendsPerDay: 100, libraryGb: 50 }).allowInternal).toBe(false);
  });
});

describe("desktops at once per workspace", () => {
  const live = (tenantId: string, id: string, status: string, t = 0) => ({
    tenantId,
    id,
    status,
    updatedAt: new Date(t),
  });

  it("refuses past the plan's cap even when the server has room", () => {
    const r = planSlot([live("a", "1", "working")], [], 4, "a:2", 1);
    expect(r).toMatchObject({ ok: false, reason: "plan" });
    expect(planSlot([live("a", "1", "working")], [], 4, "a:2", 2).ok).toBe(true);
    expect(planSlot([live("a", "1", "working")], [], 4, "a:2", null).ok).toBe(true);
  });

  it("the workspace's own idle desktop gives way at its cap; other workspaces' do not count", () => {
    const r = planSlot([live("a", "1", "idle"), live("b", "9", "working")], [], 4, "a:2", 1);
    expect(r).toEqual({ ok: true, evict: ["a:1"] });
    expect(planSlot([live("b", "9", "working"), live("b", "8", "working")], [], 2, "a:2", 1).reason).toBe("server");
  });

  it("the Team plan runs 4 at once when the server has room; the fifth is the plan's refusal", () => {
    const team = ["1", "2", "3"].map((id) => live("a", id, "working"));
    expect(planSlot(team, [], 8, "a:4", 4).ok).toBe(true);
    expect(planSlot([...team, live("a", "4", "working")], [], 8, "a:5", 4)).toMatchObject({
      ok: false,
      reason: "plan",
    });
    // a desktop being started (a claim) counts too
    expect(planSlot(team, ["a:4"], 8, "a:5", 4).reason).toBe("plan");
  });

  it("cloud desktops rented to the workspace's linked servers count against the same plan", () => {
    const cloud = live("a", "cloudrun-r1", "working");
    expect(planSlot([cloud], [], 8, "a:1", 1)).toMatchObject({ ok: false, reason: "plan" });
  });

  it("says whose limit stopped a task", () => {
    expect(slotMessage("plan", 2)).toBe(
      "Your plan runs 2 desktops at once and all are busy: try again in a minute, or stop a task on Settings › Bot's computer",
    );
    expect(slotMessage("plan", 1, "it waits in line")).toMatch(
      /^Your plan runs 1 desktop at once and it is busy: it waits/,
    );
    expect(slotMessage("server", null)).toBe("Every computer on this server is busy: try again in a minute");
  });

  it("the server's cap: COMPUTERS_MAX_RUNNING when set, else the runner's default", async () => {
    expect(await serverDesktopCap({ COMPUTERS_MAX_RUNNING: "6" })).toBe(6);
  });
});

describe("trial-ending reminders and export", () => {
  const ends = D("2026-12-25T12:00:00Z");
  it("3 days before, then 1 day before, once each", () => {
    expect(reminderDue(ends, [], D("2026-12-21T12:00:00Z"))).toBeNull();
    expect(reminderDue(ends, [], D("2026-12-22T12:30:00Z"))).toBe("3d");
    expect(reminderDue(ends, ["3d"], D("2026-12-23T12:00:00Z"))).toBeNull();
    expect(reminderDue(ends, ["3d"], D("2026-12-24T12:00:00Z"))).toBe("1d");
    expect(reminderDue(ends, ["3d", "1d"], D("2026-12-25T00:00:00Z"))).toBeNull();
    expect(reminderDue(ends, [], D("2026-12-26T00:00:00Z"))).toBeNull();
  });

  it("export strips secret columns", () => {
    expect(
      stripSecrets({ name: "x", secret_enc: "blob", token_hash: "h", config: { a: 1 }, api_token: "t", note: null }),
    ).toEqual({
      name: "x",
      secret_enc: "[not exported]",
      token_hash: "[not exported]",
      config: { a: 1 },
      api_token: "[not exported]",
      note: null,
    });
  });

  it("vault values re-encrypted to a passphrase open with it (and only with it)", () => {
    const v = [{ name: "Stripe", value: { value: "sk_live_x" } }];
    const box = sealToPassphrase(v, "correct horse battery");
    const open = (pass: string) => {
      const key = scryptSync(pass, Buffer.from(box.kdf.salt, "base64"), 32, {
        N: box.kdf.N,
        r: box.kdf.r,
        p: box.kdf.p,
        maxmem: 64 * 1024 * 1024,
      });
      const d = createDecipheriv("aes-256-gcm", key, Buffer.from(box.cipher.iv, "base64"));
      d.setAuthTag(Buffer.from(box.cipher.tag, "base64"));
      return JSON.parse(Buffer.concat([d.update(Buffer.from(box.data, "base64")), d.final()]).toString("utf8"));
    };
    expect(open("correct horse battery")).toEqual(v);
    expect(() => open("wrong passphrase!")).toThrow();
    expect(JSON.stringify(box)).not.toContain("sk_live_x");
  });
});
