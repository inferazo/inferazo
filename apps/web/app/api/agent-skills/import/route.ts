import {
  insertSkill,
  SKILL_LIMITS,
  SkillError,
  skillFromText,
  skillsFromZip,
  type ZipImport,
} from "@inferazo/bots/web";
import { withTenant } from "@inferazo/db";
import { saveImported, skillErr, skillPlace, skillsFromGithub, skillView } from "@/lib/server/agent-skills";
import { requireTenant } from "@/lib/server/context";
import { HttpError, handle, json, readJson } from "@/lib/server/http";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

/**
 * Import skills. Multipart: `file` (a .zip with one or many skill folders, e.g. a Claude Code skills folder, or a
 * single SKILL.md) plus `scope` and `botId`. JSON: {url: "https://github.com/...", scope, botId}. Nothing is run:
 * files are checked (size, paths, no programs) and scripts listed; they only ever run in a bot's sandbox.
 */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  const type = req.headers.get("content-type") ?? "";
  let found: ZipImport;
  let origin: { kind: string; url?: string; ref?: string };
  let input: Record<string, unknown>;
  try {
    if (type.startsWith("multipart/form-data")) {
      const form = await req.formData().catch(() => null);
      const file = form?.get("file");
      if (!form || !(file instanceof File)) throw new HttpError(400, "Attach a .zip or a SKILL.md as `file`");
      input = { scope: form.get("scope") ?? undefined, botId: form.get("botId") ?? undefined };
      if (file.size > SKILL_LIMITS.zipBytes) throw new SkillError("The file is larger than 10 MB");
      const bytes = new Uint8Array(await file.arrayBuffer());
      const isZip = bytes[0] === 0x50 && bytes[1] === 0x4b;
      const claudeCode = String(form.get("from") ?? "") === "claude_code";
      if (isZip) found = skillsFromZip(bytes);
      else if (/\.md$/i.test(file.name))
        found = { skills: [skillFromText(new TextDecoder().decode(bytes))], refused: [] };
      else throw new SkillError("Upload a .zip or a SKILL.md file");
      origin = { kind: claudeCode ? "claude_code" : "upload", ref: file.name.slice(0, 200) };
    } else {
      input = await readJson<Record<string, unknown>>(req);
      const url = String(input.url ?? "");
      if (!url) throw new HttpError(400, "Give a GitHub address as url, or upload a file");
      const gh = await skillsFromGithub(url, process.env.SKILLS_GITHUB_TEST_BASES ? testBases() : {});
      found = gh;
      origin = { kind: "github", url: url.slice(0, 500), ref: gh.source.ref ?? undefined };
    }
  } catch (e) {
    skillErr(e);
  }
  const out = await withTenant(db(), ctx.tenantId, async (tx) => {
    const place = await skillPlace(tx, ctx, input);
    return saveImported(tx, ctx, found.skills, place, origin, insertSkill);
  });
  return json(
    {
      imported: out.saved.map((r) => skillView(r, ctx)),
      refused: [...found.refused, ...out.refused],
    },
    out.saved.length ? 201 : 422,
  );
});

/** Integration tests point the GitHub fetch at a local fake (never set in production). */
function testBases() {
  const [api, raw] = String(process.env.SKILLS_GITHUB_TEST_BASES).split(",");
  return { bases: { api: api!, raw: raw! } };
}
