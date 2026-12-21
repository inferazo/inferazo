import { botSendCounts, withTenant } from "@inferazo/db";
import { and, eq, sql } from "drizzle-orm";
import { db } from "./services";

/**
 * Sending limits for what bots send to other people, per bot per day and per target per day (table
 * bot_send_counts). Generic over the channel: "computer" (a held step on the bot's computer: a post, message,
 * comment, contact form, follow or connection request) uses it now; another channel (a bot's own mailbox) can call
 * the same two functions with its own channel name and limits.
 *
 * Days are UTC. Check before offering the send for approval (checkSend) and count once it went out (countSend): a
 * send a person said no to is not counted. One task runs at a time on a bot's computer, so check-then-count does not
 * race within a channel there.
 */
export interface SendLimits {
  perDay: number;
  perTargetDay: number;
}

export type SendRefusal = { scope: "bot" | "target"; message: string };

export const utcDay = (now = Date.now()) => new Date(now).toISOString().slice(0, 10);

/** Pure: given today's counts, may one more go? */
export function sendVerdict(
  counts: { total: number; toTarget: number },
  lim: SendLimits,
  what: { botName: string; target: string; channel: string },
): SendRefusal | null {
  const via = what.channel === "computer" ? " through its computer" : "";
  if (counts.total >= lim.perDay)
    return {
      scope: "bot",
      message: `${what.botName} has reached today's sending limit (${lim.perDay} send${lim.perDay === 1 ? "" : "s"} a day${via}). It starts again tomorrow (UTC); an admin can change the limit in Settings → Bot's computer.`,
    };
  if (counts.toTarget >= lim.perTargetDay)
    return {
      scope: "target",
      message: `${what.botName} already sent ${counts.toTarget} time${counts.toTarget === 1 ? "" : "s"} to ${what.target} today (the limit is ${lim.perTargetDay} a day for one recipient or page).`,
    };
  return null;
}

export async function sendCounts(
  tenantId: string,
  botId: string,
  channel: string,
  target: string,
  day = utcDay(),
): Promise<{ total: number; toTarget: number }> {
  const rows = await withTenant(db(), tenantId, (tx) =>
    tx
      .select({ target: botSendCounts.target, count: botSendCounts.count })
      .from(botSendCounts)
      .where(
        and(
          eq(botSendCounts.tenantId, tenantId),
          eq(botSendCounts.botId, botId),
          eq(botSendCounts.channel, channel),
          eq(botSendCounts.day, day),
        ),
      ),
  );
  return {
    total: rows.reduce((a, r) => a + r.count, 0),
    toTarget: rows.find((r) => r.target === target)?.count ?? 0,
  };
}

export async function checkSend(
  tenantId: string,
  w: { botId: string; botName: string; channel: string; target: string },
  lim: SendLimits,
): Promise<SendRefusal | null> {
  return sendVerdict(await sendCounts(tenantId, w.botId, w.channel, w.target), lim, w);
}

export async function countSend(tenantId: string, w: { botId: string; channel: string; target: string }) {
  const day = utcDay();
  await withTenant(db(), tenantId, (tx) =>
    tx
      .insert(botSendCounts)
      .values({ tenantId, botId: w.botId, channel: w.channel, day, target: w.target.slice(0, 300), count: 1 })
      .onConflictDoUpdate({
        target: [
          botSendCounts.tenantId,
          botSendCounts.botId,
          botSendCounts.channel,
          botSendCounts.day,
          botSendCounts.target,
        ],
        set: { count: sql`${botSendCounts.count} + 1`, updatedAt: new Date() },
      }),
  );
}
