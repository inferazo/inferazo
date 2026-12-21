import { decryptSecret, encryptSecret, loadConfig, tenantLogger } from "@inferazo/core";
import {
  botApprovals,
  botRuns,
  gatewayApprovals,
  getDb,
  indexPending,
  installSecrets,
  member,
  pushSubscriptions,
  roomMessages,
  rooms,
  textMatchesAny,
  user,
  withTenant,
} from "@inferazo/db";
import { and, eq, gt, ne, sql } from "drizzle-orm";
import { wantsNotify } from "../../prefs";
import type { TenantContext } from "../context";
import { HttpError } from "../http";
import { readPrefs } from "../personal";
import { db } from "../services";
import { endpointAllowed, makeVapidKeys, sendPush, type VapidKeys } from "./webpush";

/**
 * Phone notifications (Web Push) for new approvals and @mentions. Per-person opt-in on the Approvals page. The VAPID
 * key pair is made the first time it is needed (at install) and kept encrypted with APP_SECRET in install_secrets.
 * Every 15 s the web process looks, in each workspace that has subscriptions, for approvals and mentions newer than
 * what each device was last told, and sends one push per device carrying only a count, never content.
 * PUSH_LOOP=0 turns the loop off.
 */
const g = globalThis as unknown as { __izVapid?: VapidKeys; __izPushTimer?: NodeJS.Timeout };

export async function vapidKeys(): Promise<VapidKeys> {
  if (g.__izVapid) return g.__izVapid;
  const secret = loadConfig().appSecret;
  const read = async () => {
    const [r] = await db().select().from(installSecrets).where(eq(installSecrets.name, "vapid"));
    return r ? (JSON.parse(decryptSecret(r.valueEnc, secret)) as VapidKeys) : null;
  };
  let k = await read();
  if (!k) {
    const fresh = makeVapidKeys();
    await db()
      .insert(installSecrets)
      .values({ name: "vapid", valueEnc: encryptSecret(JSON.stringify(fresh), secret) })
      .onConflictDoNothing();
    k = await read();
  }
  if (!k) throw new Error("Could not store the push key");
  g.__izVapid = k;
  return k;
}

const strict = () => loadConfig().mode === "saas" && process.env.PUSH_ALLOW_ANY_ENDPOINT !== "1";

export async function pushStatus(ctx: TenantContext, endpoint?: string | null) {
  const rows = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select({ endpoint: pushSubscriptions.endpoint })
      .from(pushSubscriptions)
      .where(and(eq(pushSubscriptions.tenantId, ctx.tenantId), eq(pushSubscriptions.userId, ctx.userId))),
  );
  return {
    publicKey: (await vapidKeys()).publicKey,
    devices: rows.length,
    thisDevice: endpoint ? rows.some((r) => r.endpoint === endpoint) : false,
  };
}

export async function subscribe(ctx: TenantContext, b: unknown, userAgent: string | null) {
  const s = b as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } };
  const endpoint = typeof s?.endpoint === "string" ? s.endpoint : "";
  const p256dh = typeof s?.keys?.p256dh === "string" ? s.keys.p256dh : "";
  const auth = typeof s?.keys?.auth === "string" ? s.keys.auth : "";
  if (!endpoint || endpoint.length > 1000 || !endpointAllowed(endpoint, strict()))
    throw new HttpError(400, "That is not a browser push address this server sends to", "bad_endpoint");
  if (!/^[A-Za-z0-9_-]{80,100}$/.test(p256dh) || !/^[A-Za-z0-9_-]{16,32}$/.test(auth))
    throw new HttpError(400, "Bad push keys");
  await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .insert(pushSubscriptions)
      .values({
        id: crypto.randomUUID(),
        tenantId: ctx.tenantId,
        userId: ctx.userId,
        endpoint,
        p256dh,
        auth,
        userAgent: userAgent?.slice(0, 200) ?? null,
      })
      .onConflictDoUpdate({
        target: [pushSubscriptions.tenantId, pushSubscriptions.endpoint],
        set: { userId: ctx.userId, p256dh, auth, failures: 0 },
      }),
  );
}

export async function unsubscribe(ctx: TenantContext, endpoint: string | null) {
  await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .delete(pushSubscriptions)
      .where(
        and(
          eq(pushSubscriptions.tenantId, ctx.tenantId),
          eq(pushSubscriptions.userId, ctx.userId),
          ...(endpoint ? [eq(pushSubscriptions.endpoint, endpoint)] : []),
        ),
      ),
  );
}

/** What a device is told: a count and where to open. No names, tools or text. */
export function pushMessage(approvals: number, mentions: number): { title: string; body: string; url: string } | null {
  if (approvals > 0)
    return {
      title: "Inferazo",
      body: approvals === 1 ? "1 approval waiting" : `${approvals} approvals waiting`,
      url: "/approvals",
    };
  if (mentions > 0)
    return {
      title: "Inferazo",
      body: mentions === 1 ? "You were mentioned" : `${mentions} new mentions`,
      url: "/ask/bots/room/general",
    };
  return null;
}

/** One pass over every workspace with subscriptions. Returns how many pushes were sent (for tests). */
export async function pushTick(fetchFn: typeof fetch = fetch): Promise<number> {
  const keys = await vapidKeys();
  const subject = `mailto:notifications@${new URL(loadConfig().appUrl).hostname || "localhost"}`;
  const tenants = (await db().execute(sql`SELECT tenant_id FROM push_tenants()`)).rows as { tenant_id: string }[];
  let sent = 0;
  for (const { tenant_id: tenantId } of tenants) {
    const log = tenantLogger(tenantId);
    const subs = await withTenant(db(), tenantId, (tx) =>
      tx.select().from(pushSubscriptions).where(eq(pushSubscriptions.tenantId, tenantId)),
    );
    const people = await getDb(loadConfig().databaseUrl)
      .select({ id: member.userId, role: member.role, name: user.name, email: user.email })
      .from(member)
      .innerJoin(user, eq(user.id, member.userId))
      .where(eq(member.organizationId, tenantId));
    for (const s of subs) {
      const p = people.find((x) => x.id === s.userId);
      if (!p) {
        await withTenant(db(), tenantId, (tx) =>
          tx
            .delete(pushSubscriptions)
            .where(and(eq(pushSubscriptions.tenantId, tenantId), eq(pushSubscriptions.id, s.id))),
        );
        continue;
      }
      const admin = p.role === "owner" || p.role === "admin";
      const since = s.notifiedAt;
      const startedAt = new Date();
      const { approvals, mentions } = await withTenant(db(), tenantId, async (tx) => {
        const [b] = await tx
          .select({ n: sql<number>`count(*)::int` })
          .from(botApprovals)
          .innerJoin(botRuns, and(eq(botRuns.tenantId, botApprovals.tenantId), eq(botRuns.id, botApprovals.runId)))
          .where(
            and(
              eq(botApprovals.tenantId, tenantId),
              eq(botApprovals.status, "pending"),
              gt(botApprovals.createdAt, since),
              ...(admin ? [] : [eq(botRuns.createdBy, s.userId)]),
            ),
          );
        let gwN = 0;
        if (admin) {
          const [gw] = await tx
            .select({ n: sql<number>`count(*)::int` })
            .from(gatewayApprovals)
            .where(
              and(
                eq(gatewayApprovals.tenantId, tenantId),
                eq(gatewayApprovals.status, "pending"),
                gt(gatewayApprovals.createdAt, since),
              ),
            );
          gwN = gw?.n ?? 0;
        }
        const handles = [p.name, p.email.split("@")[0] ?? ""].filter((h) => h && h.length >= 2);
        let m = 0;
        if (handles.length) {
          // Message text is sealed: the blind index finds candidates, "@handle" is checked in the opened text.
          await indexPending(tx, tenantId);
          const found = await tx
            .select({ body: roomMessages.body })
            .from(roomMessages)
            .innerJoin(rooms, and(eq(rooms.tenantId, roomMessages.tenantId), eq(rooms.id, roomMessages.roomId)))
            .where(
              and(
                eq(roomMessages.tenantId, tenantId),
                gt(roomMessages.createdAt, since),
                sql`coalesce(${roomMessages.authorId}, '') <> ${s.userId}`,
                textMatchesAny(roomMessages.bodyIdx, handles),
              ),
            )
            .limit(500);
          m = found.filter((x) => handles.some((h) => x.body.toLowerCase().includes(`@${h.toLowerCase()}`))).length;
        }
        return { approvals: (b?.n ?? 0) + gwN, mentions: m };
      });
      // The person's own notification choices (Profile → Preferences); missing = on.
      const prefs = await withTenant(db(), tenantId, (tx) => readPrefs(tx, tenantId, s.userId));
      const msg = pushMessage(
        wantsNotify(prefs, "approvals") ? approvals : 0,
        wantsNotify(prefs, "mentions") ? mentions : 0,
      );
      if (!msg) continue;
      try {
        const r = await sendPush(s, msg, keys, subject, fetchFn);
        await withTenant(db(), tenantId, (tx) =>
          r.gone || (r.status >= 400 && s.failures >= 5)
            ? tx
                .delete(pushSubscriptions)
                .where(and(eq(pushSubscriptions.tenantId, tenantId), eq(pushSubscriptions.id, s.id)))
            : tx
                .update(pushSubscriptions)
                .set(r.status < 300 ? { notifiedAt: startedAt, failures: 0 } : { failures: s.failures + 1 })
                .where(and(eq(pushSubscriptions.tenantId, tenantId), eq(pushSubscriptions.id, s.id))),
        );
        if (r.status < 300) sent++;
      } catch (e) {
        log.warn("push failed", { error: (e as Error).message });
        await withTenant(db(), tenantId, (tx) =>
          tx
            .update(pushSubscriptions)
            .set({ failures: s.failures + 1 })
            .where(
              and(
                eq(pushSubscriptions.tenantId, tenantId),
                eq(pushSubscriptions.id, s.id),
                ne(pushSubscriptions.failures, 1000),
              ),
            ),
        );
      }
    }
  }
  return sent;
}

export function startPushLoop() {
  if (process.env.PUSH_LOOP === "0" || g.__izPushTimer) return;
  let running = false;
  g.__izPushTimer = setInterval(
    () => {
      if (running) return;
      running = true;
      pushTick()
        .catch(() => {})
        .finally(() => {
          running = false;
        });
    },
    Number(process.env.PUSH_INTERVAL_MS ?? 15_000),
  );
  g.__izPushTimer.unref();
}
