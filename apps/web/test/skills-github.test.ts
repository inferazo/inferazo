import { describe, expect, it } from "vitest";
import { parseGithubUrl, skillsFromGithub } from "../lib/server/agent-skills";

const md = (name: string) => `---\nname: ${name}\ndescription: Does ${name}.\n---\n\n1. Go.\n`;

/** A stand-in for api.github.com and raw.githubusercontent.com, counting what was asked. */
function fakeGithub(files: Record<string, string | number>) {
  const asked: string[] = [];
  const f = (async (url: string, init?: RequestInit) => {
    asked.push(url);
    expect(init?.redirect).toBe("manual");
    const u = new URL(url);
    if (u.pathname === "/repos/acme/skills") return Response.json({ default_branch: "main" });
    if (u.pathname === "/repos/acme/skills/git/trees/main")
      return Response.json({
        tree: Object.entries(files).map(([path, v]) => ({
          path,
          type: "blob",
          size: typeof v === "number" ? v : v.length,
        })),
      });
    const m = /^\/acme\/skills\/main\/(.+)$/.exec(u.pathname);
    if (u.host === "raw.test" && m) {
      const v = files[decodeURIComponent(m[1]!)];
      return typeof v === "string" ? new Response(v) : new Response("no", { status: 404 });
    }
    return new Response("no", { status: 404 });
  }) as typeof fetch;
  return { f, asked };
}

describe("GitHub skill import", () => {
  it("parses repository, tree and blob addresses; refuses anything but github.com", () => {
    expect(parseGithubUrl("https://github.com/acme/skills")).toEqual({
      owner: "acme",
      repo: "skills",
      ref: null,
      path: "",
    });
    expect(parseGithubUrl("https://github.com/acme/skills/tree/main/office/minutes")).toMatchObject({
      ref: "main",
      path: "office/minutes",
    });
    expect(parseGithubUrl("https://github.com/acme/skills/blob/v1/office/minutes/SKILL.md")).toMatchObject({
      ref: "v1",
      path: "office/minutes",
    });
    for (const bad of [
      "http://github.com/a/b",
      "https://gitlab.com/a/b",
      "https://github.com.evil.example/a/b",
      "https://user@github.com/a/b",
      "https://github.com/a",
      "not a url",
    ])
      expect(() => parseGithubUrl(bad), bad).toThrow();
  });

  it("fetches only the linked folder's skills; oversized files refuse their skill", async () => {
    const { f, asked } = fakeGithub({
      "README.md": "x",
      "office/minutes/SKILL.md": md("minutes"),
      "office/minutes/template.md": "T",
      "office/big/SKILL.md": md("big"),
      "office/big/huge.bin": 600 * 1024,
      "other/elsewhere/SKILL.md": md("elsewhere"),
    });
    const r = await skillsFromGithub("https://github.com/acme/skills/tree/main/office", {
      fetch: f,
      bases: { api: "https://api.test", raw: "https://raw.test" },
    });
    expect(r.skills.map((s) => s.name)).toEqual(["minutes"]);
    expect(r.skills[0]!.files.map((x) => x.path)).toEqual(["template.md"]);
    expect(r.refused).toEqual([{ folder: "big", reason: expect.stringMatching(/larger than/) }]);
    expect(asked.some((u) => u.includes("README") || u.includes("elsewhere") || u.includes("huge"))).toBe(false);
  });

  it("goes only to allow-listed hosts on public addresses", async () => {
    const never = (async () => {
      throw new Error("must not fetch");
    }) as typeof fetch;
    await expect(
      skillsFromGithub("https://github.com/acme/skills", { fetch: never, resolve: async () => ["10.0.0.5"] }),
    ).rejects.toThrow(/private address/);
    await expect(
      skillsFromGithub("https://github.com/acme/skills", { fetch: never, resolve: async () => ["::1"] }),
    ).rejects.toThrow(/private address/);
  });
});
