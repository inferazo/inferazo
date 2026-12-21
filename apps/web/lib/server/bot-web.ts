import { timingSafeEqual } from "node:crypto";
import { internalWebToken, type WebResult, type WebState } from "@inferazo/bots/web";
import { loadConfig } from "@inferazo/core";
import { activityLog, bots, logActivity, withTenant } from "@inferazo/db";
import { and, eq, gt, inArray, sql } from "drizzle-orm";
import { HttpError } from "./http";
import { mergeRelevant } from "./research";
import { searchChain } from "./search-providers";
import { db } from "./services";
import { getSettings } from "./tenants";
import { readPage, searchLanguage, searchWeb } from "./web-search";
import { webSearchUrl } from "./web-settings";

/**
 * Web search for bots (packages/bots/src/web-tool.ts), served to the worker's broker over the internal network. It is
 * Ask's Web search with the bot's own query: the same search chain (the workspace's hosted services in order, then
 * SearXNG), language rule, relevance filter and page reader (public addresses only, 10 s and 2 MB a page). Every
 * search and page read is an activity-log entry ("bot.web.search", "bot.web.read") with the bot and run, like Ask's
 * "search.web"; those entries also count against the workspace's hourly limit.
 *
 * Switches, any of which turns it off: BOT_WEB_SEARCH=0 (the whole server), Settings → Allow web search or "Bots can
 * search the web" (the workspace), the bot's own "Search the web", or no search service set up.
 */

export function checkBotWebToken(header: string | null): boolean {
  const want = Buffer.from(`Bearer ${internalWebToken(loadConfig().appSecret)}`);
  const got = Buffer.from(header ?? "");
  return got.length === want.length && timingSafeEqual(got, want);
}

/** Searches plus page reads a workspace's bots may make per hour: BOT_WEB_PER_HOUR, else 300 in the trial, 3000. */
export function botWebPerHour(
  mode: "saas" | "onprem" = loadConfig().mode,
  env: Record<string, string | undefined> = process.env,
): number {
  const v = Number(env.BOT_WEB_PER_HOUR);
  if (env.BOT_WEB_PER_HOUR && Number.isInteger(v) && v >= 0) return v;
  return mode === "saas" ? 300 : 3000;
}

/** The server switch: BOT_WEB_SEARCH=0 (or off/false) turns bots' web search off for every workspace. */
export function serverAllowsBotWeb(env: Record<string, string | undefined> = process.env): boolean {
  return !/^(0|off|false|no)$/i.test((env.BOT_WEB_SEARCH ?? "").trim());
}

interface Who {
  tenantId: string;
  botId: string;
  runId: string;
}

function who(b: Record<string, unknown>): Who {
  const tenantId = String(b.tenantId ?? "");
  const botId = String(b.botId ?? "");
  const runId = String(b.runId ?? "");
  if (!tenantId || !botId || !runId) throw new HttpError(400, "Missing fields");
  return { tenantId, botId, runId };
}

async function load(w: Who) {
  return withTenant(db(), w.tenantId, async (tx) => {
    const settings = await getSettings(tx, w.tenantId);
    const [bot] = await tx
      .select({ id: bots.id, name: bots.name, enabled: bots.enabled, webSearch: bots.webSearch })
      .from(bots)
      .where(and(eq(bots.tenantId, w.tenantId), eq(bots.id, w.botId)));
    return { settings, bot };
  });
}

/** Whether this bot may search now, and if not, whose switch is off. */
export async function botWebState(w: Who): Promise<WebState> {
  if (!serverAllowsBotWeb()) return { on: false, why: "server" };
  const { settings, bot } = await load(w);
  if (!bot?.enabled) throw new HttpError(404, "Bot not found or switched off");
  if (!settings.allowWebSearch || !settings.botWebSearch) return { on: false, why: "workspace" };
  if (!bot.webSearch) return { on: false, why: "bot" };
  const chain = await searchChain(w.tenantId, webSearchUrl(settings) ? async () => [] : null);
  return chain.available ? { on: true } : { on: false, why: "unavailable" };
}

async function assertOn(w: Who) {
  const s = await botWebState(w);
  if (!s.on) throw new HttpError(403, "Web search is switched off for this bot", "web_search_off");
  const { settings, bot } = await load(w);
  const limit = botWebPerHour();
  const [used] = await withTenant(db(), w.tenantId, (tx) =>
    tx
      .select({ n: sql<number>`count(*)::int` })
      .from(activityLog)
      .where(
        and(
          eq(activityLog.tenantId, w.tenantId),
          gt(activityLog.createdAt, new Date(Date.now() - 3600_000)),
          inArray(activityLog.action, ["bot.web.search", "bot.web.read"]),
        ),
      ),
  );
  if ((used?.n ?? 0) >= limit)
    throw new HttpError(
      429,
      `the bots of this workspace searched or read ${limit} web pages in the last hour, the most allowed; try again later`,
      "bot_web_limit",
    );
  return { settings, bot: bot! };
}

async function logged(w: Who, botName: string, action: string, detail: Record<string, unknown>) {
  await withTenant(db(), w.tenantId, (tx) =>
    logActivity(tx, {
      tenantId: w.tenantId,
      actorEmail: `bot:${botName}`,
      action,
      targetType: "bot_run",
      targetId: w.runId,
      detail: { bot: botName, ...detail },
    }),
  );
}

/** One search with the bot's own words: results that share too few of the query's topic words are dropped. */
export async function botWebSearch(b: Record<string, unknown>): Promise<{ results: WebResult[]; note?: string }> {
  const w = who(b);
  const query = String(b.query ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 400);
  if (query.length < 2) throw new HttpError(400, "Give a few search words");
  const { settings, bot } = await assertOn(w);
  const url = webSearchUrl(settings);
  const chain = await searchChain(w.tenantId, url ? (q, o) => searchWeb(url, q, o) : null);
  const started = Date.now();
  try {
    const raw = await chain.search(query, {
      language: searchLanguage(typeof b.language === "string" ? b.language : "en"),
    });
    const results = mergeRelevant([{ query, results: raw }]).slice(0, 8) as WebResult[];
    await logged(w, bot.name, "bot.web.search", {
      results: results.length,
      dropped: raw.length - results.length,
      search_calls: chain.calls,
      ...(Object.keys(chain.failures).length ? { search_failures: chain.failures } : {}),
      seconds: Math.round((Date.now() - started) / 1000),
      ...(settings.logPromptText ? { query } : {}),
    });
    return {
      results: results.map((r) => ({
        title: r.title,
        url: r.url,
        snippet: r.snippet,
        ...(r.content ? { content: r.content } : {}),
      })),
      ...(results.length || !raw.length
        ? {}
        : { note: `The web search for "${query}" found only pages about something else. Try other words.` }),
    };
  } catch (e) {
    await logged(w, bot.name, "bot.web.search", { results: 0, failed: true, search_calls: chain.calls });
    throw new HttpError(502, (e as Error).message);
  }
}

/** One page, read the way Ask reads its sources (public addresses only, redirects checked again, 10 s, 2 MB). */
export async function botWebRead(b: Record<string, unknown>) {
  const w = who(b);
  const { bot } = await assertOn(w);
  let u: URL;
  try {
    u = new URL(String(b.url ?? ""));
  } catch {
    throw new HttpError(400, "That is not a web address");
  }
  try {
    const p = await readPage(u.toString(), { allowPrivate: process.env.WEB_READER_ALLOW_PRIVATE === "1" });
    await logged(w, bot.name, "bot.web.read", { site: new URL(p.url).hostname, chars: p.text.length });
    return p;
  } catch (e) {
    await logged(w, bot.name, "bot.web.read", { site: u.hostname, failed: (e as Error).message.slice(0, 120) });
    throw new HttpError(422, (e as Error).message);
  }
}
