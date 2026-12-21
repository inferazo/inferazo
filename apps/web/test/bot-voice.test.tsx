// @vitest-environment happy-dom
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CallBar, CallEngine } from "../app/(app)/ask/bots/bot/call";
import { CallCard, callBlocks, formatDuration, shownBody, transcriptText } from "../app/(app)/ask/bots/bot/call-card";
import { DictateButton, turnEnded } from "../app/(app)/ask/bots/bot/voice";
import { cleanCallPrefs, nextPiece } from "../lib/bot-call";
import { click, flush, render } from "./dom";

vi.mock("next/navigation", () => ({ usePathname: () => "/ask/bots/dm/b1" }));

/** Browser audio stand-ins: a microphone whose loudness the test sets, a recorder, and an audio player. */
let level = 0;
const players: FakeAudio[] = [];
class FakeRecorder {
  state = "inactive";
  mimeType = "audio/webm";
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  start() {
    this.state = "recording";
  }
  stop() {
    this.state = "inactive";
    this.ondataavailable?.({ data: new Blob(["sound"], { type: "audio/webm" }) });
    this.onstop?.();
  }
}
class FakeAudio {
  src = "";
  onended: (() => void) | null = null;
  paused = true;
  constructor() {
    players.push(this);
  }
  async play() {
    this.paused = false;
  }
  pause() {
    this.paused = true;
  }
}
let streams: FakeES[] = [];
class FakeES {
  url: string;
  handlers: Record<string, () => void> = {};
  closed = false;
  constructor(url: string) {
    this.url = url;
    streams.push(this);
  }
  addEventListener(n: string, f: () => void) {
    this.handlers[n] = f;
  }
  close() {
    this.closed = true;
  }
}
const track = { enabled: true, stop() {} };
class FakeAudioContext {
  createAnalyser() {
    return {
      fftSize: 1024,
      getFloatTimeDomainData: (b: Float32Array) => b.fill(level),
    };
  }
  createMediaStreamSource() {
    return { connect() {} };
  }
  async close() {}
}

type Call = { url: string; method: string; body: unknown };
let reply: { id: string; seq: number; authorType: string; body: string; state: string | null };
let calls: Call[] = [];

beforeEach(() => {
  level = 0;
  players.length = 0;
  calls = [];
  vi.stubGlobal("MediaRecorder", FakeRecorder);
  vi.stubGlobal("AudioContext", FakeAudioContext);
  vi.stubGlobal("Audio", FakeAudio);
  vi.stubGlobal("EventSource", FakeES);
  streams = [];
  track.enabled = true;
  reply = { id: "m9", seq: 12, authorType: "bot", body: "", state: "thinking" };
  vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: () => "blob:x", revokeObjectURL: () => {} }));
  Object.defineProperty(navigator, "mediaDevices", {
    configurable: true,
    value: { getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }) },
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method ?? "GET", body: init?.body });
      if (url.endsWith("/dm/dictate")) return Response.json({ text: "Book the meeting room" });
      if (url.endsWith("/dm/voice"))
        return Response.json(
          { text: "What is the rate?", message: { id: "u1", seq: 11 }, runs: [{}] },
          { status: 201 },
        );
      if (url.endsWith("/api/bots/b1/dm") && (init?.method ?? "GET") === "GET")
        return Response.json({ room: { slug: "dm-b1-u" }, prefs: { voice: "af_heart" } });
      if (url.endsWith("/api/bots/b1/dm/call")) return Response.json({ call: { id: "c1" } }, { status: 201 });
      if (url.includes("/api/bots/rooms/dm-b1-u/messages")) return Response.json({ messages: [reply], approvals: [] });
      if (url.endsWith("/dm/speak"))
        return new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "audio/mpeg" } });
      return Response.json({});
    }),
  );
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("voice activity", () => {
  it("a turn ends after a pause following speech, or at the time limit; silence alone never ends it early", () => {
    const t0 = 1000;
    expect(turnEnded({ spoke: false, quietSince: t0, startedAt: t0 }, t0 + 5000)).toBe(false);
    expect(turnEnded({ spoke: true, quietSince: t0 + 1000, startedAt: t0 }, t0 + 1500)).toBe(false);
    expect(turnEnded({ spoke: true, quietSince: t0 + 1000, startedAt: t0 }, t0 + 2300)).toBe(true);
    expect(turnEnded({ spoke: true, quietSince: null, startedAt: t0 }, t0 + 30_000)).toBe(true);
  });
});

describe("dictation", () => {
  it("records, sends the audio to the bot's dictation endpoint, and puts the words in the box", async () => {
    const got: string[] = [];
    const { el, unmount } = await render(<DictateButton botId="b1" onText={(t) => got.push(t)} onError={() => {}} />);
    const btn = el.querySelector("button")!;
    expect(btn.getAttribute("aria-label")).toBe("Dictate");
    await click(btn);
    await flush();
    expect(btn.getAttribute("aria-label")).toBe("Stop dictating");
    await click(btn);
    await flush();
    await flush();
    expect(calls.map((c) => [c.method, c.url])).toEqual([["POST", "/api/bots/b1/dm/dictate"]]);
    expect(calls[0]!.body).toBeInstanceOf(FormData);
    expect(got).toEqual(["Book the meeting room"]);
    expect(btn.getAttribute("aria-label")).toBe("Dictate");
    unmount();
  });
});

describe("voice calls: pieces, prefs, cards", () => {
  it("reads a streaming answer a sentence at a time, and the rest when it is final", () => {
    const body = "Pulling the latest numbers. The rate is";
    expect(nextPiece(body, 0, false)).toBe(27);
    expect(nextPiece(body, 27, false)).toBeNull();
    expect(nextPiece(`${body} 120 a night.`, 27, true)).toBe(`${body} 120 a night.`.length);
    // A short first sentence waits for more so speech doesn't start on one word; a long run-on cuts at a space.
    expect(nextPiece("Sure. Let me check that for you now. Ok", 0, false)).toBe(36);
    expect(nextPiece("a ".repeat(300), 0, false)).toBeLessThanOrEqual(400);
  });

  it("checks call choices and leaves out the ones not sent", () => {
    expect(cleanCallPrefs({ speed: 1.1, mode: "ptt" })).toEqual({ speed: 1.1, mode: "ptt" });
    expect(cleanCallPrefs({ language: null })).toEqual({ language: null });
    expect(() => cleanCallPrefs({ speed: 3 })).toThrow();
    expect(() => cleanCallPrefs({ language: "xx" })).toThrow();
    expect(() => cleanCallPrefs({ mode: "loud" })).toThrow();
  });

  it("gathers a call's turns where the call started, hides the follow-up's title line, formats lengths", () => {
    const m = (id: string, callId?: string) => ({ id, callId, authorType: "user", authorName: "a@x", body: id });
    const b = callBlocks([m("1"), m("2", "c"), m("3"), m("4", "c")]);
    expect(b.map((x) => (x.kind === "msg" ? x.m.id : `call:${x.msgs.map((y) => y.id).join(",")}`))).toEqual([
      "1",
      "call:2,4",
      "3",
    ]);
    expect(shownBody({ body: "Title: Rates for May\nThe rate is 120.", state: "streaming" })).toBe("The rate is 120.");
    expect(formatDuration(153)).toBe("02:33");
    expect(formatDuration(3753)).toBe("1:02:33");
    expect(transcriptText(undefined, "Rates Bot", [m("hello")])).toContain("a@x: hello");
  });

  it("a call card shows the title and length, sends thumbs, collapses, and deletes its transcript", async () => {
    const changed = vi.fn(async () => {});
    const call = {
      id: "c1",
      title: "Rates: 120 a night, ask for May",
      startedAt: new Date().toISOString(),
      endedAt: new Date().toISOString(),
      seconds: 153,
      turns: 2,
      feedback: null,
    };
    const msgs = [{ id: "u1", callId: "c1", authorType: "user", authorName: "a@x", body: "What is the rate?" }];
    const { el, unmount } = await render(
      <CallCard
        botId="b1"
        botName="Rates Bot"
        call={call}
        msgs={msgs}
        canAct
        render={(m) => <p key={m.id}>{m.body}</p>}
        onChanged={changed}
      />,
    );
    expect(el.textContent).toContain("Rates: 120 a night, ask for May");
    expect(el.textContent).toContain("02:33");
    // An ended call is one line (56); its turns open from the arrow.
    expect(el.textContent).not.toContain("What is the rate?");
    await click(el.querySelector('[aria-label="Expand call"]')!);
    expect(el.textContent).toContain("What is the rate?");
    await click(el.querySelector('[aria-label="Good call"]')!);
    await flush();
    expect(calls.at(-1)).toMatchObject({ url: "/api/bots/b1/dm/call/c1", method: "PATCH" });
    expect(JSON.parse(String(calls.at(-1)!.body))).toEqual({ feedback: "up" });
    expect(changed).toHaveBeenCalled();
    await click(el.querySelector('[aria-label="Collapse call"]')!);
    expect(el.textContent).not.toContain("What is the rate?");
    await click(el.querySelector('[aria-label="More for this call"]')!);
    await click([...el.querySelectorAll('[role="menuitem"]')].find((b) => b.textContent === "Delete transcript")!);
    await click([...document.querySelectorAll('[role="alertdialog"] button')].find((b) => b.textContent === "Delete")!);
    await flush();
    expect(calls.at(-1)).toMatchObject({ url: "/api/bots/b1/dm/call/c1", method: "DELETE" });
    unmount();
  });
});

describe("voice call engine and bar", () => {
  it("starts a call, sends a turn after the pause, reads the streaming answer piece by piece, barge-in stops it, hang-up logs the call", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    const e = new CallEngine({ id: "b1", name: "Rates Bot" });
    await e.start();
    expect(calls.map((c) => [c.method, c.url])).toEqual([
      ["GET", "/api/bots/b1/dm"],
      ["POST", "/api/bots/b1/dm/call"],
    ]);
    expect(e.snap.callId).toBe("c1");
    expect(e.snap.phase).toBe("listening");
    expect(streams[0]!.url).toBe("/api/bots/rooms/dm-b1-u/stream");

    level = 0.2;
    await act(async () => vi.advanceTimersByTime(500));
    level = 0;
    await act(async () => vi.advanceTimersByTime(1300));
    await flush();
    await flush();
    const turn = calls.find((c) => c.url === "/api/bots/b1/dm/voice")!;
    expect((turn.body as FormData).get("callId")).toBe("c1");
    expect(e.snap.phase).toBe("thinking");
    expect(e.snap.turns).toEqual([{ id: "u1", who: "you", text: "What is the rate?" }]);

    // The answer streams in: the first sentence is read before the rest exists.
    reply = { ...reply, body: "Pulling the latest numbers. The rate", state: "streaming" };
    await act(async () => streams[0]!.handlers.change!());
    await flush();
    await flush();
    const speak = calls.filter((c) => c.url === "/api/bots/b1/dm/speak");
    expect(speak).toHaveLength(1);
    const sb = JSON.parse(String(speak[0]!.body));
    expect(sb).toMatchObject({ messageId: "m9", from: 0, to: 27 });
    expect(typeof sb.sinceTurnMs).toBe("number");
    expect(e.snap.phase).toBe("speaking");
    expect(players[0]!.paused).toBe(false);

    // Talking over the bot stops it and starts the person's turn.
    level = 0.3;
    await act(async () => vi.advanceTimersByTime(400));
    expect(players[0]!.paused).toBe(true);
    expect(e.snap.phase).toBe("listening");

    e.setMuted(true);
    expect(track.enabled).toBe(false);
    level = 0;
    await act(async () => e.end());
    expect(streams[0]!.closed).toBe(true);
    const end = calls.at(-1)!;
    expect(end).toMatchObject({ url: "/api/bots/b1/dm/call/c1", method: "POST" });
    expect(JSON.parse(String(end.body))).toMatchObject({ interruptions: 1, mode: "handsfree" });
  });

  it("the bar shows the state, mutes, opens the call's text and settings, and hangs up", async () => {
    const e = new CallEngine({ id: "b1", name: "Rates Bot" });
    e.snap = {
      ...e.snap,
      callId: "c1",
      phase: "speaking",
      turns: [
        { id: "u1", who: "you", text: "What is the rate?" },
        { id: "m9", who: "bot", text: "It is 120 a night." },
      ],
    };
    const hang = vi.fn();
    const { el, unmount } = await render(<CallBar engine={e} snap={e.snap} onEnd={hang} />);
    expect(el.querySelector('[role="status"]')!.textContent).toBe("Speaking…");
    // Not on the bot's page here (no dock), so it floats as a small pill.
    expect(el.querySelector(".call-bar.floating")).not.toBeNull();
    const order = [...el.querySelectorAll(".call-pill button")].map((b) => b.getAttribute("aria-label"));
    expect(order).toEqual(["Call settings", "Show the call's text", "Mute microphone", "Hang up"]);
    await click(el.querySelector(`[aria-label="Show the call's text"]`)!);
    expect(el.textContent).toContain("It is 120 a night.");
    await click(el.querySelector('[aria-label="Call settings"]')!);
    await flush();
    expect(el.textContent).toContain("Push to talk");
    expect(el.textContent).toContain("I speak");
    await click(el.querySelector('[aria-label="Hang up"]')!);
    expect(hang).toHaveBeenCalled();
    unmount();
  });
});
