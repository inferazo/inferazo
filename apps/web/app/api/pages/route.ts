import { requireTenant } from "@/lib/server/context";
import { HttpError, handle, json, readJson } from "@/lib/server/http";
import { saveLivePage } from "@/lib/server/live-pages";
import { buildPage, listPages, publishBotRun, publishMessage } from "@/lib/server/pages";

export const dynamic = "force-dynamic";
export const maxDuration = 180;

/** Pages I can see (mine, shared in the workspace, bots' for admins); ?bot=<id> for one bot's. */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json({ pages: await listPages(ctx, new URL(req.url).searchParams.get("bot")) });
});

/**
 * Make a page: {messageId} publishes one of my chat answers, {botRunId} a bot's reply, {build: {request, data?,
 * title?}} asks the model to build an app page, {live: {title, blocks}} makes a page of live blocks (live-pages.ts).
 */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  const b = await readJson<{
    messageId?: string;
    botRunId?: string;
    build?: { request?: string; data?: unknown; title?: string };
    live?: { title?: string; blocks?: unknown };
  }>(req);
  if (b.live) return json(await saveLivePage(ctx, { title: b.live.title, blocks: b.live.blocks }), 201);
  if (typeof b.messageId === "string") return json({ id: await publishMessage(ctx, b.messageId) }, 201);
  if (typeof b.botRunId === "string") return json({ id: await publishBotRun(ctx, b.botRunId) }, 201);
  if (b.build && typeof b.build.request === "string") {
    return json(await buildPage(ctx, { request: b.build.request, data: b.build.data, title: b.build.title }), 201);
  }
  throw new HttpError(400, "Say what to publish or build");
});
