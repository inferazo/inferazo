import { internalWebToken } from "@inferazo/bots/web";
import { describe, expect, it } from "vitest";
import { botWebPerHour, checkBotWebToken, serverAllowsBotWeb } from "../lib/server/bot-web";
import { readPage } from "../lib/server/web-search";

/** Bots' web search in the web app (lib/server/bot-web.ts): switches, limits, the worker's token, the page reader. */
describe("bot web search: switches and limits", () => {
  it("BOT_WEB_SEARCH=0 switches it off for the whole server; anything else leaves it on", () => {
    expect(serverAllowsBotWeb({})).toBe(true);
    expect(serverAllowsBotWeb({ BOT_WEB_SEARCH: "1" })).toBe(true);
    for (const v of ["0", "off", "false", "No"]) expect(serverAllowsBotWeb({ BOT_WEB_SEARCH: v })).toBe(false);
  });
  it("searches plus pages per workspace per hour: 300 in the trial, 3000 on your own server, or BOT_WEB_PER_HOUR", () => {
    expect(botWebPerHour("saas", {})).toBe(300);
    expect(botWebPerHour("onprem", {})).toBe(3000);
    expect(botWebPerHour("saas", { BOT_WEB_PER_HOUR: "20" })).toBe(20);
  });
  it("only the worker's token is let in", () => {
    const secret = process.env.APP_SECRET ?? "";
    if (!secret) return; // loadConfig's secret is only known when APP_SECRET is set
    expect(checkBotWebToken(`Bearer ${internalWebToken(secret)}`)).toBe(true);
    expect(checkBotWebToken(`Bearer ${internalWebToken(`${secret}x`)}`)).toBe(false);
    expect(checkBotWebToken(null)).toBe(false);
  });
});

describe("bot web search: the page reader refuses private addresses (the same reader as Ask)", () => {
  const ok = (async () =>
    new Response("<title>t</title>hello", { headers: { "content-type": "text/html" } })) as unknown as typeof fetch;
  for (const [url, addr] of [
    ["http://10.0.0.5/", "10.0.0.5"],
    ["http://169.254.169.254/latest/meta-data/", "169.254.169.254"],
    ["http://intranet.example/", "192.168.1.10"],
    ["http://db.internal/", "8.8.8.8"],
  ] as const)
    it(`refuses ${url}`, async () => {
      await expect(readPage(url, { resolve: async () => [addr], fetch: ok })).rejects.toThrow(/Not a public site/);
    });
  it("refuses other ports and logins in links", async () => {
    await expect(
      readPage("http://public.example:8080/", { resolve: async () => ["8.8.8.8"], fetch: ok }),
    ).rejects.toThrow(/standard web ports/);
    await expect(
      readPage("https://u:p@public.example/", { resolve: async () => ["8.8.8.8"], fetch: ok }),
    ).rejects.toThrow(/login/);
  });
  it("reads a public page", async () => {
    const p = await readPage("https://public.example/", { resolve: async () => ["8.8.8.8"], fetch: ok });
    expect(p.text).toContain("hello");
  });
});
