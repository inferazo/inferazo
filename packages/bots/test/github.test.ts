import { generateKeyPairSync, verify } from "node:crypto";
import { describe, expect, it } from "vitest";
import { chatConfig, mayDecide } from "../src/chat";
import { slackManifest, teamsPackage } from "../src/chat-manifests";
import {
  appJwt,
  GITHUB_TOOLS,
  GitHubClient,
  githubAsk,
  githubSignature,
  repoKey,
  repoSettings,
  verifyGitHub,
} from "../src/github";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ type: "pkcs1", format: "pem" }).toString();
const conf = chatConfig({ githubAppId: "123", githubSlug: "office-bot" });
const on = repoSettings({ events: ["mention", "issue_opened", "labeled"], labels: ["Ask-Bot"] });

const comment = (body: string, extra: Record<string, unknown> = {}) => ({
  action: "created",
  installation: { id: 9 },
  repository: { full_name: "Acme/Site" },
  sender: { id: 42, login: "dana", type: "User" },
  issue: { number: 7, title: "Broken link", body: "The footer link is 404" },
  comment: { id: 1, body },
  ...extra,
});

describe("GitHub webhook checks", () => {
  it("accepts only the right signature", () => {
    const body = JSON.stringify({ a: 1 });
    expect(verifyGitHub("s3cret-s3cret-s3cret", githubSignature("s3cret-s3cret-s3cret", body), body)).toBe(true);
    expect(verifyGitHub("s3cret-s3cret-s3cret", githubSignature("other-other-other", body), body)).toBe(false);
    expect(verifyGitHub("s3cret-s3cret-s3cret", null, body)).toBe(false);
    expect(verifyGitHub("", githubSignature("", body), body)).toBe(false);
  });

  it("signs an app token GitHub can check (RS256, issuer = app id, under 10 minutes)", () => {
    const t = appJwt("123", pem, Date.UTC(2026, 0, 1));
    const [h, p, s] = t.split(".");
    expect(verify("RSA-SHA256", Buffer.from(`${h}.${p}`), publicKey, Buffer.from(s!, "base64url"))).toBe(true);
    const claims = JSON.parse(Buffer.from(p!, "base64url").toString());
    expect(claims.iss).toBe("123");
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(600);
  });
});

describe("which deliveries start a bot", () => {
  it("a comment that mentions the app", () => {
    const a = githubAsk("issue_comment", comment("@office-bot can you look at this?"), conf, on);
    expect("ignored" in a).toBe(false);
    if ("ignored" in a) return;
    expect(a).toMatchObject({
      kind: "mention",
      repo: "acme/site",
      number: 7,
      user: "42",
      login: "dana",
      isPull: false,
    });
    expect(a.text).toBe("can you look at this?");
    expect(a.extra).toContain("github_app.reply");
  });

  it("ignores comments without the mention, look-alike names, bots and the app itself", () => {
    expect(githubAsk("issue_comment", comment("thanks"), conf, on)).toEqual({ ignored: "not a mention" });
    expect(githubAsk("issue_comment", comment("@office-bot-two hi"), conf, on)).toEqual({ ignored: "not a mention" });
    expect(
      githubAsk("issue_comment", comment("@office-bot hi", { sender: { id: 5, login: "ci", type: "Bot" } }), conf, on),
    ).toEqual({ ignored: "not a person" });
    expect(
      githubAsk(
        "issue_comment",
        comment("@office-bot hi", { sender: { id: 6, login: "office-bot[bot]", type: "User" } }),
        conf,
        on,
      ),
    ).toEqual({ ignored: "not a person" });
  });

  it("an unmapped repository is ignored, and events follow the repository's settings", () => {
    expect(githubAsk("issue_comment", comment("@office-bot hi"), conf, null)).toEqual({
      ignored: "repository not mapped",
    });
    const mentionsOnly = repoSettings({});
    expect(mentionsOnly).toEqual({ events: ["mention"], labels: [], replies: "ask" });
    const opened = { ...comment(""), action: "opened", comment: undefined };
    expect("ignored" in githubAsk("issues", opened, conf, mentionsOnly)).toBe(true);
    const a = githubAsk("issues", opened, conf, on);
    expect("ignored" in a ? a : a.kind).toBe("issue_opened");
  });

  it("labels: only the listed ones, on issues and pull requests", () => {
    const labeled = (name: string) => ({
      action: "labeled",
      repository: { full_name: "acme/site" },
      sender: { id: 42, login: "dana", type: "User" },
      pull_request: { number: 3, title: "Fix footer", body: "" },
      label: { name },
    });
    const a = githubAsk("pull_request", labeled("ask-bot"), conf, on);
    expect("ignored" in a ? a : [a.kind, a.isPull, a.extra.includes("read_diff")]).toEqual(["labeled", true, true]);
    expect("ignored" in githubAsk("pull_request", labeled("bug"), conf, on)).toBe(true);
  });

  it("repository names are checked", () => {
    expect(repoKey(" Acme/Site ")).toBe("acme/site");
    for (const bad of ["acme", "acme/../x", "a/b/c", "acme/si te", ""]) expect(() => repoKey(bad)).toThrow();
  });
});

describe("GitHub tools and approvals", () => {
  it("reply and review comments count as sending (a person approves by default); labels are a change", () => {
    const by = Object.fromEntries(GITHUB_TOOLS.map((t) => [t.name.split(".")[1], t]));
    expect(by.reply?.effect).toBe("send");
    expect(by.review_comment?.effect).toBe("send");
    expect(by.add_labels?.effect).toBe("write");
    expect(by.read_thread?.effect).toBe("read");
  });

  it("the client trades the app token for an installation token once, and uses it", async () => {
    const calls: { method: string; path: string; auth: string }[] = [];
    const f = (async (url: string, init: RequestInit) => {
      const u = new URL(url);
      const auth = String((init.headers as Record<string, string>).authorization);
      calls.push({ method: String(init.method), path: u.pathname, auth });
      if (u.pathname === "/repos/acme/site/installation") return new Response(JSON.stringify({ id: 9 }));
      if (u.pathname === "/app/installations/9/access_tokens")
        return new Response(
          JSON.stringify({ token: "ghs_test", expires_at: new Date(Date.now() + 3600e3).toISOString() }),
        );
      if (u.pathname === "/repos/acme/site/issues/7/comments") return new Response(JSON.stringify({ html_url: "x" }));
      return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
    }) as unknown as typeof fetch;
    const gh = new GitHubClient("123", pem, "http://gh.test", f);
    await gh.call("acme/site", "POST", "/repos/acme/site/issues/7/comments", { body: "hi" });
    await gh.call("acme/site", "POST", "/repos/acme/site/issues/7/comments", { body: "again" });
    expect(calls.map((c) => c.path)).toEqual([
      "/repos/acme/site/installation",
      "/app/installations/9/access_tokens",
      "/repos/acme/site/issues/7/comments",
      "/repos/acme/site/issues/7/comments",
    ]);
    expect(calls[0]!.auth).toMatch(/^Bearer ey/);
    expect(calls[2]!.auth).toBe("token ghs_test");
    await expect(gh.call("acme/site", "GET", "/nope")).rejects.toThrow("GitHub said 404: Not Found");
  });
});

describe("manifests", () => {
  const c = { id: "11111111-1111-1111-1111-111111111111", name: "Acme", config: { appId: "abc" } };
  it("Slack: Events API addresses, or none with Socket Mode", () => {
    const m = slackManifest(c, "https://bots.acme.example/");
    expect(m.settings.event_subscriptions).toMatchObject({
      request_url: `https://bots.acme.example/api/chat/slack/${c.id}/events`,
      bot_events: ["app_mention", "message.im"],
    });
    expect(m.settings.socket_mode_enabled).toBe(false);
    const s = slackManifest({ ...c, config: { socketMode: true } }, "https://bots.acme.example");
    expect(s.settings.socket_mode_enabled).toBe(true);
    expect("request_url" in s.settings.event_subscriptions).toBe(false);
  });
  it("Teams: a zip with the manifest and both icons", () => {
    const z = teamsPackage(c, "https://bots.acme.example");
    expect(Buffer.from(z.subarray(0, 2)).toString()).toBe("PK");
    expect(Buffer.from(z).toString("latin1")).toContain("manifest.json");
    expect(Buffer.from(z).toString("latin1")).toContain("outline.png");
  });
});

describe("who may decide an approval from a chat", () => {
  const c = chatConfig({ approvers: ["U0LISTED"] });
  const member = (admin: boolean) => ({ userId: "u1", email: "a@x.example", name: "A", admin });
  it("admins any; the asker their own run but not a new routine or skill; listed approvers; nobody else", () => {
    expect(mayDecide(member(true), "U1", c, { tool: "routines.create_trigger", runCreatedBy: "other" })).toBe(true);
    expect(mayDecide(member(false), "U1", c, { tool: "gmail.send_message", runCreatedBy: "u1" })).toBe(true);
    expect(mayDecide(member(false), "U1", c, { tool: "gmail.send_message", runCreatedBy: "u2" })).toBe(false);
    expect(mayDecide(member(false), "U1", c, { tool: "routines.create_routine", runCreatedBy: "u1" })).toBe(false);
    expect(mayDecide(member(false), "U1", c, { tool: "skills.save", runCreatedBy: "u1" })).toBe(false);
    expect(mayDecide(null, "U0LISTED", c, { tool: "x.y", runCreatedBy: null })).toBe(true);
    expect(mayDecide(null, "U0STRANGE", c, { tool: "x.y", runCreatedBy: null })).toBe(false);
  });
});
