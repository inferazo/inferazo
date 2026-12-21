import { describe, expect, it } from "vitest";
import { messageLink, threadOrder } from "../lib/message-thread";
import { cleanPrefs, MAX_UNREAD, PrefsError, shellPrefs, toggleUnread, wantsNotify } from "../lib/prefs";
import { hideOpenChoices, quickReplyMessage, splitQuickReplies } from "../lib/quick-replies";

describe("lettered quick replies", () => {
  it("a choices block at the end of a reply becomes buttons and leaves the text", () => {
    const r = splitQuickReplies(
      "The draft is ready.\n\n<choices>\nA. Send it as it is\nB) Make it shorter\n</choices>",
    );
    expect(r.body).toBe("The draft is ready.");
    expect(r.choices).toEqual([
      { letter: "A", text: "Send it as it is" },
      { letter: "B", text: "Make it shorter" },
    ]);
    expect(quickReplyMessage(r.choices[1]!)).toBe("B. Make it shorter");
  });

  it("anything that is not a clean block stays plain text", () => {
    for (const body of [
      "No choices here.",
      "One only\n<choices>\nA. Yes\n</choices>",
      "Wrong letters\n<choices>\nA. Yes\nC. No\n</choices>",
      "Not at the end\n<choices>\nA. Yes\nB. No\n</choices>\nmore text",
      `Too long\n<choices>\nA. ${"x".repeat(81)}\nB. No\n</choices>`,
      "Seven\n<choices>\nA. 1\nB. 2\nC. 3\nD. 4\nE. 5\nF. 6\nG. 7\n</choices>",
    ])
      expect(splitQuickReplies(body)).toEqual({ body, choices: [] });
  });

  it("a block still being written is hidden while the reply streams", () => {
    expect(hideOpenChoices("Pick one.\n<choices>\nA. Ye")).toBe("Pick one.");
    expect(hideOpenChoices("Pick one.")).toBe("Pick one.");
  });
});

describe("personal preferences", () => {
  it("takes only known keys with valid values", () => {
    expect(cleanPrefs({ theme: "light", density: "compact", defaultBotId: null, junk: 1 })).toEqual({
      theme: "light",
      density: "compact",
      defaultBotId: null,
    });
    expect(cleanPrefs({ notify: { approvals: false, other: true } })).toEqual({ notify: { approvals: false } });
    expect(cleanPrefs({ getStartedDismissed: true }).getStartedDismissedAt).toMatch(/^\d{4}-/);
    expect(cleanPrefs({ getStartedDismissed: false })).toEqual({ getStartedDismissedAt: null });
    // unread and attentionClearedAt have their own routes
    expect(cleanPrefs({ unread: ["m1"], attentionClearedAt: "2020-01-01" })).toEqual({});
  });

  it("refuses bad values", () => {
    for (const bad of [
      { theme: "pink" },
      { density: "tiny" },
      { defaultBotId: "has space" },
      { notify: { mentions: "yes" } },
      { notify: null },
      { getStartedDismissed: "yes" },
    ])
      expect(() => cleanPrefs(bad)).toThrow(PrefsError);
  });

  it("defaults: the dark look, comfortable, every notification on", () => {
    expect(shellPrefs(null)).toEqual({ theme: "dark", density: "comfortable", accent: "bot", send: "enter" });
    expect(wantsNotify({}, "approvals")).toBe(true);
    expect(wantsNotify({ notify: { mentions: false } }, "mentions")).toBe(false);
    expect(wantsNotify({ notify: { mentions: false } }, "approvals")).toBe(true);
  });

  it("marked-unread list: no duplicates, newest last, capped", () => {
    expect(toggleUnread(["a", "b"], "a", true)).toEqual(["b", "a"]);
    expect(toggleUnread(["a", "b"], "a", false)).toEqual(["b"]);
    const many = Array.from({ length: MAX_UNREAD + 5 }, (_, i) => `m${i}`);
    expect(toggleUnread(many, "new", true)).toHaveLength(MAX_UNREAD);
  });
});

describe("threads and message links", () => {
  it("replies sit under their thread's first message; orphans stay in place", () => {
    const msgs = [
      { id: "1" },
      { id: "2" },
      { id: "3", replyTo: "1" },
      { id: "4", replyTo: "gone" },
      { id: "5", replyTo: "1" },
    ];
    expect(threadOrder(msgs).map((m) => m.id)).toEqual(["1", "3", "5", "2", "4"]);
  });

  it("a message link is the page with ?m=<id> and nothing else", () => {
    expect(messageLink("https://app.example/ask/bots/room/general?m=old&x=1#top", "abc")).toBe(
      "https://app.example/ask/bots/room/general?m=abc",
    );
  });
});
