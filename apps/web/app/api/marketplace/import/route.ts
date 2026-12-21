import { parseBotFile, skillFromText } from "@inferazo/bots/web";
import { libraryItems, logActivity, withTenant } from "@inferazo/db";
import { githubFile, skillErr, skillsFromGithub } from "@/lib/server/agent-skills";
import { syncBot } from "@/lib/server/bots";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { HttpError, handle, json, readJson } from "@/lib/server/http";
import { installBot, preview, recordInstall } from "@/lib/server/library-catalog";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";
const MAX_FILE = 4 * 1024 * 1024;

/**
 * Admins only.
 *  - Multipart `file`: a bot file (Inferazo .json, or a Claude Code agent .md). With `preview=1` it answers what
 *    would be added; otherwise it installs it as a new bot (routines paused) and records the install.
 *  - JSON {url}: a community item from a public GitHub address (a bot file, a SKILL.md, or a folder of skills),
 *    added to the Library as unverified. Nothing is installed until an admin installs it.
 */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const type = req.headers.get("content-type") ?? "";
  if (type.startsWith("multipart/form-data")) {
    const form = await req.formData().catch(() => null);
    const file = form?.get("file");
    if (!form || !(file instanceof File)) throw new HttpError(400, "Attach a bot file as `file`");
    if (file.size > MAX_FILE) throw new HttpError(413, "The file is larger than 4 MB");
    let parsed: ReturnType<typeof parseBotFile>;
    try {
      parsed = parseBotFile(await file.text());
    } catch (e) {
      throw new HttpError(422, (e as Error).message, "bad_file");
    }
    const key = `file:${file.name.slice(0, 120)}`;
    if (form.get("preview") === "1") {
      const p = await withTenant(db(), ctx.tenantId, (tx) =>
        preview(
          tx,
          ctx.tenantId,
          { kind: "bot", name: parsed.bot.name, description: "", bot: parsed.bot },
          "file",
          false,
        ),
      );
      return json({ preview: p, from: parsed.from });
    }
    const out = await withTenant(db(), ctx.tenantId, async (tx) => {
      const b = await installBot(tx, ctx, parsed.bot, key);
      const installId = await recordInstall(tx, ctx, { itemKey: key, kind: "bot", name: b.name, added: b.added });
      return { ...b, installId };
    });
    const { getBot } = await import("@inferazo/bots/web");
    const bot = await withTenant(db(), ctx.tenantId, (tx) => getBot(tx, ctx.tenantId, out.botId));
    if (bot) await syncBot(ctx.tenantId, bot, ctx.userId);
    return json({ installId: out.installId, botId: out.botId, name: out.name, from: parsed.from }, 201);
  }

  const { url } = await readJson<{ url?: unknown }>(req);
  const link = String(url ?? "").trim();
  if (!link) throw new HttpError(400, "Give a GitHub address as url, or upload a file");
  const o = process.env.SKILLS_GITHUB_TEST_BASES
    ? (() => {
        const [api, raw] = String(process.env.SKILLS_GITHUB_TEST_BASES).split(",");
        return { bases: { api: api!, raw: raw! } };
      })()
    : {};
  const found: { kind: "bot" | "skill"; name: string; description: string; payload: Record<string, unknown> }[] = [];
  try {
    if (/\/(tree)\//.test(link) || /^https:\/\/github\.com\/[^/]+\/[^/]+\/?$/.test(link)) {
      for (const s of (await skillsFromGithub(link, o)).skills)
        found.push({ kind: "skill", name: s.name, description: s.description, payload: { body: s.body } });
    } else {
      const f = await githubFile(link, o);
      if (/\.md$/i.test(f.name) && /(^|\n)name:/.test(f.text) && /SKILL\.md$/i.test(f.name)) {
        const s = skillFromText(f.text);
        found.push({ kind: "skill", name: s.name, description: s.description, payload: { body: s.body } });
      } else {
        const b = parseBotFile(f.text);
        found.push({
          kind: "bot",
          name: b.bot.name,
          description: b.bot.instructions.slice(0, 200),
          payload: b.bot as unknown as Record<string, unknown>,
        });
      }
    }
  } catch (e) {
    if (e instanceof HttpError) throw e;
    if ((e as Error).name === "SkillError") skillErr(e);
    throw new HttpError(422, (e as Error).message, "bad_file");
  }
  if (!found.length) throw new HttpError(422, "Nothing to import at that address");
  const rows = await withTenant(db(), ctx.tenantId, async (tx) => {
    const out = [];
    for (const f of found.slice(0, 50)) {
      const [r] = await tx
        .insert(libraryItems)
        .values({
          id: crypto.randomUUID(),
          tenantId: ctx.tenantId,
          kind: f.kind,
          source: "community",
          name: f.name,
          description: f.description,
          category: "Community",
          payload: f.payload,
          // An admin chose to import it; it is still labelled unverified everywhere.
          status: "approved",
          originUrl: link.slice(0, 500),
          submittedBy: ctx.userId,
          reviewedBy: ctx.userId,
          reviewedAt: new Date(),
        })
        .returning();
      await logActivity(tx, {
        tenantId: ctx.tenantId,
        actorId: ctx.userId,
        actorEmail: ctx.email,
        action: "library.import",
        targetType: "library_item",
        targetId: r!.id,
        detail: { name: f.name, url: link.slice(0, 300) },
      });
      out.push({ key: `workspace:${r!.id}`, kind: f.kind, name: f.name });
    }
    return out;
  });
  return json({ imported: rows }, 201);
});
