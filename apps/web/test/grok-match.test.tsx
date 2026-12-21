// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BotPanel } from "../app/(app)/ask/bots/bot/bot-panel";
import { dayLabel, needsSeparator } from "../app/(app)/ask/bots/bot/dm-message";
import { CommandPalette } from "../app/(app)/ask/command-palette";
import { SettingsModal } from "../app/(app)/ask/settings-modal";
import { accentOf, luminance, SWATCHES } from "../lib/bot-avatar";
import { CALL_LANGUAGES, languagesFor, sttLanguage } from "../lib/bot-call";
import { cleanPrefs, PrefsError, REACTIONS, setReaction } from "../lib/prefs";
import { voiceCard } from "../lib/voices";
import { click, flush, key, render, type } from "./dom";

const pushed: string[] = [];
vi.mock("next/navigation", () => ({
  useRouter: () => ({ push: (u: string) => pushed.push(u), replace: () => {}, refresh: () => {} }),
  usePathname: () => "/ask",
  useSearchParams: () => new URLSearchParams(),
}));

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

const hex = (h: string) => [1, 3, 5].map((i) => Number.parseInt(h.slice(i, i + 2), 16));
const near = (a: string, b: string, d: number) => hex(a).every((v, i) => Math.abs(v - hex(b)[i]!) <= d);

describe("Grok Bot match, round 2 (18 Dec 2026)", () => {
  it("the accent is the bot's colour, a little darker; a white bot gives grey bubbles and a white button", () => {
    // Grok: brown #996e42 -> bubble #86613b, blue #3e82f4 -> #346dcb.
    expect(near(accentOf("#996e42").bubble, "#86613b", 6)).toBe(true);
    expect(near(accentOf("#3e82f4").bubble, "#346dcb", 10)).toBe(true);
    expect(accentOf("#ffffff")).toEqual({ bubble: "#222222", button: "#f5f5f5", buttonInk: "#121212" });
    // White text stays readable on every swatch's bubble (4.5:1).
    for (const s of SWATCHES) {
      const a = accentOf(s.hex);
      if (s.name === "White") continue;
      expect(1.05 / (luminance(a.bubble) + 0.05)).toBeGreaterThanOrEqual(4.5);
      expect(a.buttonInk).toBe("#ffffff");
    }
    expect(SWATCHES).toHaveLength(12);
  });

  it("day/time separators: a new day or an hour's gap; labels like Today 10:56 AM", () => {
    const now = new Date(2026, 11, 18, 15, 0);
    expect(dayLabel(new Date(2026, 11, 18, 10, 56), now)).toBe("Today 10:56 AM");
    expect(dayLabel(new Date(2026, 11, 17, 8, 5), now)).toBe("Yesterday 8:05 AM");
    expect(dayLabel(new Date(2026, 11, 16, 8, 13), now)).toBe("Wed, Dec 16 8:13 AM");
    expect(dayLabel(new Date(2025, 0, 2, 9, 0), now)).toMatch(/2025/);
    const at = (h: number, m = 0, d = 18) => ({ createdAt: new Date(2026, 11, d, h, m).toISOString() });
    expect(needsSeparator(undefined, at(9))).toBe(true);
    expect(needsSeparator(at(9), at(9, 40))).toBe(false);
    expect(needsSeparator(at(9), at(10, 0))).toBe(true);
    expect(needsSeparator(at(23, 50, 17), at(0, 5))).toBe(true);
  });

  it("reactions and the new preferences: accent, send with ⌘↵", () => {
    let r = setReaction(undefined, "m1", "👍");
    r = setReaction(r, "m2", "🎉");
    r = setReaction(r, "m1", "❤️");
    expect(r).toEqual({ m2: "🎉", m1: "❤️" });
    expect(setReaction(r, "m1", null)).toEqual({ m2: "🎉" });
    let big: Record<string, string> = {};
    for (let i = 0; i < 320; i++) big = setReaction(big, `m${i}`, "👀");
    expect(Object.keys(big)).toHaveLength(300);
    expect(big.m0).toBeUndefined();
    expect(REACTIONS).toHaveLength(6);
    expect(cleanPrefs({ accent: "blue", sendWithMod: true })).toEqual({ accent: "blue", sendWithMod: true });
    expect(() => cleanPrefs({ accent: "green" })).toThrow(PrefsError);
    expect(() => cleanPrefs({ sendWithMod: "yes" })).toThrow(PrefsError);
  });

  it("⌘K palette: Bots, Actions and Settings; typing filters; arrows and Enter open; Esc closes", async () => {
    pushed.length = 0;
    vi.stubGlobal("fetch", async () => Response.json({}));
    let closed = 0;
    const settings: string[] = [];
    const { unmount } = await render(
      <CommandPalette
        bots={[
          { id: "b1", name: "Research Bot", enabled: true },
          { id: "b2", name: "Office Helper", enabled: true },
        ]}
        chats={[{ id: "c1", title: "Quarterly plan" } as never]}
        activeBot={null}
        admin={false}
        onClose={() => closed++}
        onNewBot={() => {}}
        onSettings={(s) => settings.push(s)}
        onToggleRail={() => {}}
      />,
    );
    const el = document.body;
    const dialog = el.querySelector('[role="dialog"]')!;
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    const groups = () => [...el.querySelectorAll(".pal-group")].map((g) => g.textContent);
    expect(groups()).toEqual(["Bots", "Actions", "Settings"]);
    // Workspace settings are for admins only.
    expect(el.textContent).not.toContain("Settings › Workspace");
    const input = el.querySelector<HTMLInputElement>("#pal-q")!;
    expect(document.activeElement).toBe(input);
    await type(input, "quarter");
    expect(groups()).toEqual(["Chats", "Actions"]);
    expect(el.textContent).toContain('Search everything for "quarter"');
    await type(input, "office");
    await key(input, "Enter");
    expect(pushed).toEqual(["/ask/bots/dm/b2"]);
    expect(closed).toBe(1);
    await type(input, "settings");
    await key(input, "ArrowDown");
    await key(input, "Enter");
    expect(settings).toHaveLength(1);
    await key(input, "Escape");
    expect(closed).toBe(3);
    unmount();
  });

  it("Settings is a modal with a section list; Esc closes it and the gear opens the bot's section", async () => {
    vi.stubGlobal("fetch", async (url: string) => {
      if (url === "/api/me/prefs") return Response.json({ prefs: { theme: "dark" } });
      if (url === "/api/bots") return Response.json({ bots: [], tools: [], canEdit: true });
      return Response.json({});
    });
    let closed = 0;
    const { unmount } = await render(
      // biome-ignore lint/a11y/useValidAriaRole: "role" is the person's workspace role, a prop, not an ARIA role
      <SettingsModal
        admin
        email="demo@example.com"
        tenantName="Demo"
        role="admin"
        mode="onprem"
        bots={[]}
        onClose={() => closed++}
      />,
    );
    await flush();
    const el = document.body;
    const nav = [...el.querySelectorAll(".gm-settings nav button")].map((b) => b.textContent?.trim());
    expect(nav).toEqual(
      expect.arrayContaining([
        "General",
        "Account",
        "Usage",
        "Bot",
        "Permissions",
        "Vault",
        "Bot's computer",
        "Workspace",
      ]),
    );
    expect(el.querySelector("#gs-h1")?.textContent).toBe("General");
    expect(el.textContent).toContain("Accent");
    await click([...el.querySelectorAll(".gm-settings nav button")].find((b) => b.textContent?.trim() === "Account")!);
    expect(el.querySelector("#gs-h1")?.textContent).toBe("Account");
    await key(document.body, "Escape");
    expect(closed).toBe(1);
    unmount();
  });

  it("call languages match the speech-to-text model: an English-only Whisper offers English only", () => {
    // services/stt/Dockerfile's default model, read from the file so a change there is tested here.
    const docker = readFileSync(path.resolve(__dirname, "../../../services/stt/Dockerfile"), "utf8");
    const model = /ARG STT_MODEL=(\S+)/.exec(docker)![1]!;
    const offered = languagesFor(model).map((l) => l.id);
    if (model.endsWith(".en")) expect(offered).toEqual(["en"]);
    else expect(offered).toEqual(CALL_LANGUAGES.map((l) => l.id));
    for (const m of ["small.en", "tiny.en", "faster-whisper/medium.en", "distil-large-v3.en"])
      expect(languagesFor(m).map((l) => l.id)).toEqual(["en"]);
    for (const m of ["small", "large-v3-turbo", "faster-whisper/large-v3", null])
      expect(languagesFor(m)).toEqual(CALL_LANGUAGES);
    expect(sttLanguage("small.en", "fr")).toBe("en");
    expect(sttLanguage("small.en", "auto")).toBe("en");
    expect(sttLanguage("small", "auto")).toBe("auto");
    expect(sttLanguage("small", "sw")).toBe("sw");
  });

  it("voice cards: a name and a short line; the picker is a chip with a popover, ▶ samples, and only admins pick", async () => {
    expect(voiceCard("af_heart", "Heart (US, female)")).toEqual({
      id: "af_heart",
      name: "Heart",
      line: "Warm & clear · US",
    });
    expect(voiceCard("bm_lewis")).toEqual({ id: "bm_lewis", name: "Lewis", line: "UK male" });
    expect(voiceCard("custom-voice-1")).toEqual({ id: "custom-voice-1", name: "custom-voice-1", line: "" });
    vi.stubGlobal("fetch", async (url: string) => {
      if (url === "/api/bots/voices")
        return Response.json({
          available: true,
          metered: true,
          model: null,
          why: null,
          voices: [voiceCard("af_heart"), voiceCard("am_adam")],
          languages: [{ id: "en", label: "English" }],
        });
      return Response.json({ routines: [], runs: [], computer: null });
    });
    const changes: unknown[] = [];
    const panel = (canEdit: boolean) => (
      <BotPanel
        bot={{ id: "b1", name: "Ada", enabled: true, avatar: { color: "#996e42", glyph: "A" } }}
        canEdit={canEdit}
        voice="am_adam"
        speed={1}
        onVoice={(v) => changes.push(v)}
        onOpenComputer={() => {}}
        onClose={() => {}}
        library={null}
      />
    );
    const { el, unmount } = await render(panel(true));
    await flush();
    await flush();
    const chip = el.querySelector<HTMLButtonElement>(".bp-voice-chip")!;
    expect(chip.textContent).toContain("Adam");
    await click(chip);
    const cards = [...el.querySelectorAll(".bp-voice-card")];
    expect(cards.map((c) => c.querySelector(".bp-voice-name")?.textContent)).toEqual(["Heart", "Adam"]);
    expect(cards[1]!.className).toContain("on");
    expect(cards[1]!.querySelector(".bot-av, svg, img")).not.toBeNull();
    expect(el.querySelector(".bp-voice-x")?.textContent).toBe("1.0x");
    await click(cards[0]!.querySelector(".bp-voice-pick")!);
    expect(changes).toEqual([{ voice: "af_heart" }]);
    expect(el.querySelector('[aria-label="Play a Heart sample"]')).not.toBeNull();
    unmount();
    const member = await render(panel(false));
    await flush();
    await flush();
    await click(member.el.querySelector(".bp-voice-chip")!);
    expect(member.el.querySelector<HTMLButtonElement>(".bp-voice-pick")?.disabled).toBe(true);
    expect(member.el.textContent).toContain("a workspace admin picks it");
    member.unmount();
  });
});
