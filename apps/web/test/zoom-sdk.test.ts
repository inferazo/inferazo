// @vitest-environment happy-dom
/**
 * Zoom through the Meeting SDK: the one-meeting JWT, link parsing, what the bot's container is given (never the
 * secret), and the bot's own page (infra/meetbot/web/zoom-sdk.js) against a stand-in ZoomMtg: Zoom's files are loaded
 * from Zoom's servers in order, the meeting is joined with the JWT, and refusals reach meetbot.py in Zoom's words.
 */
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../lib/server/services", () => ({}));
vi.mock("../lib/server/features", () => ({}));
vi.mock("../lib/server/gateway", () => ({}));
vi.mock("../lib/server/scribe", () => ({}));
vi.mock("../lib/server/teams-graph", () => ({}));
vi.mock("@inferazo/bots/docker", () => ({ DockerApi: class {}, dockerSocket: () => "" }));
vi.mock("@inferazo/db", () => ({}));

import { joinError, meetContainerSpec } from "../lib/server/meetings";
import { checkZoomSdkConfig, parseZoomLink, zoomSdkJoin, zoomSdkJwt } from "../lib/server/zoom-sdk";

const here = path.dirname(fileURLToPath(import.meta.url));
const PAGE_JS = readFileSync(path.resolve(here, "../../../infra/meetbot/web/zoom-sdk.js"), "utf8");
const SECRET = "zoom-sdk-test-secret-0123456789";

describe("Meeting SDK JWT and links", () => {
  it("signs a JWT for one meeting as an attendee, HS256 with the SDK secret", () => {
    const now = Date.UTC(2026, 11, 17, 12, 0, 0);
    const [h, b, sig] = zoomSdkJwt("KEY1234567", SECRET, "81234567890", 150, now).split(".");
    expect(JSON.parse(Buffer.from(h!, "base64url").toString())).toEqual({ alg: "HS256", typ: "JWT" });
    const iat = now / 1000 - 30;
    expect(JSON.parse(Buffer.from(b!, "base64url").toString())).toEqual({
      appKey: "KEY1234567",
      sdkKey: "KEY1234567",
      mn: "81234567890",
      role: 0,
      iat,
      exp: iat + 150 * 60,
      tokenExp: iat + 150 * 60,
    });
    expect(sig).toBe(createHmac("sha256", SECRET).update(`${h}.${b}`).digest("base64url"));
    // Zoom's limits: at least 30 minutes, at most 48 hours.
    const exp = (m: number) =>
      JSON.parse(Buffer.from(zoomSdkJwt("K", SECRET, "1", m, now).split(".")[1]!, "base64url").toString()).exp;
    expect(exp(1)).toBe(iat + 30 * 60);
    expect(exp(100_000)).toBe(iat + 48 * 3600);
  });

  it("reads the meeting number and passcode from join links", () => {
    expect(parseZoomLink("https://us02web.zoom.us/j/81234567890?pwd=AbC.1")).toEqual({
      meetingNumber: "81234567890",
      passcode: "AbC.1",
    });
    expect(parseZoomLink("https://app.zoom.us/wc/join/8123456789")).toEqual({
      meetingNumber: "8123456789",
      passcode: "",
    });
    expect(parseZoomLink("https://zoom.us/wc/81234567890/join?pwd=x")).toEqual({
      meetingNumber: "81234567890",
      passcode: "x",
    });
    expect(parseZoomLink("https://zoom.us/my/ann.organiser")).toBeNull();
    expect(parseZoomLink("https://zoom.us/j/12")).toBeNull();
    expect(parseZoomLink("not a link")).toBeNull();
  });

  it("checks what the admin enters, including accepting Zoom's terms", () => {
    const ok = { sdkKey: "abcDEF123456", sdkVersion: "3.13.2", acceptTerms: true };
    expect(checkZoomSdkConfig(ok)).toEqual({ sdkKey: "abcDEF123456", sdkVersion: "3.13.2" });
    expect(() => checkZoomSdkConfig({ ...ok, acceptTerms: undefined })).toThrow(/accepts Zoom's terms/);
    expect(() => checkZoomSdkConfig({ ...ok, sdkVersion: "3.13.2/../../x" })).toThrow(/version/);
    expect(() => checkZoomSdkConfig({ ...ok, sdkKey: "a b" })).toThrow(/Client ID/);
  });

  it("the container gets the JWT and Zoom's address, never the secret; a web-guest Zoom join gets none of it", () => {
    const base = {
      tenantId: "t1",
      meetingId: "m1",
      url: "https://zoom.us/j/81234567890?pwd=pw",
      platform: "zoom" as const,
      maxMinutes: 60,
    };
    const zoomSdk = zoomSdkJoin({ sdkKey: "abcDEF123456", sdkVersion: "3.13.2" }, SECRET, base.url, 60);
    const env = meetContainerSpec({ ...base, zoomSdk }, {}).body.Env;
    expect(env).toEqual(
      expect.arrayContaining([
        "MEET_ZOOM_SDK_ORIGIN=https://source.zoom.us",
        "MEET_ZOOM_SDK_VERSION=3.13.2",
        "MEET_ZOOM_SDK_KEY=abcDEF123456",
        "MEET_ZOOM_NUMBER=81234567890",
        "MEET_ZOOM_PASSCODE=pw",
        `MEET_ZOOM_SIGNATURE=${zoomSdk.signature}`,
      ]),
    );
    expect(env.join("\n")).not.toContain(SECRET);
    expect(meetContainerSpec(base, {}).body.Env.join("\n")).not.toContain("MEET_ZOOM");
    expect(() => zoomSdkJoin({ sdkKey: "k", sdkVersion: "3.13.2" }, SECRET, "https://zoom.us/my/ann", 60)).toThrow(
      "zoom_sdk_link",
    );
    expect(joinError("zoom_sdk:Signature is invalid. (3712)")).toMatch(
      /^Zoom refused the bot: Signature is invalid\. \(3712\)\. For meetings hosted by another Zoom account, Zoom must have approved/,
    );
  });
});

describe("the bot's Zoom SDK page", () => {
  const cfg = {
    origin: "https://source.zoom.us",
    version: "3.13.2",
    sdkKey: "abcDEF123456",
    signature: "jwt.for.meeting",
    meetingNumber: "81234567890",
    passcode: "pw",
    name: "Inferazo notes (recording)",
  };
  const w = window as any;
  beforeEach(() => {
    delete w.ZoomMtg;
    delete w.__iz;
    // The page script is plain browser JavaScript: run it in the window as the browser would.
    w.eval(PAGE_JS);
  });

  /** A stand-in for Zoom's SDK: records calls; `join` decides how Zoom answers. */
  function fakeSdk(join: (o: any, listeners: Record<string, (d: any) => void>) => void) {
    const calls: string[] = [];
    const listeners: Record<string, (d: any) => void> = {};
    let joinArgs: any = null;
    let initArgs: any = null;
    const Z = {
      preLoadWasm: () => calls.push("preLoadWasm"),
      prepareWebSDK: () => calls.push("prepareWebSDK"),
      init: (o: any) => {
        calls.push("init");
        initArgs = o;
        o.success();
      },
      join: (o: any) => {
        calls.push("join");
        joinArgs = o;
        join(o, listeners);
      },
      inMeetingServiceListener: (name: string, fn: (d: any) => void) => {
        listeners[name] = fn;
      },
      getAttendeeslist: (o: any) =>
        o.success({
          result: {
            attendeesList: [
              { userName: "Ann Organiser" },
              { userName: "Inferazo notes (recording)" },
              { userName: "" },
            ],
          },
        }),
      leaveMeeting: () => calls.push("leave"),
    };
    const loaded: string[] = [];
    const deps = {
      loadCss: (href: string) => loaded.push(href),
      loadScript: async (src: string) => {
        loaded.push(src);
        if (src.includes("zoom-meeting-")) w.ZoomMtg = Z;
      },
    };
    return { deps, loaded, calls, listeners, joinArgs: () => joinArgs, initArgs: () => initArgs };
  }

  it("loads Zoom's files from Zoom in order, joins with the JWT as a named attendee, and lists who is there", async () => {
    const f = fakeSdk((o) => o.success());
    await w.izZoomStart(cfg, f.deps);
    expect(f.loaded).toEqual([
      "https://source.zoom.us/3.13.2/css/bootstrap.css",
      "https://source.zoom.us/3.13.2/css/react-select.css",
      "https://source.zoom.us/3.13.2/lib/vendor/react.min.js",
      "https://source.zoom.us/3.13.2/lib/vendor/react-dom.min.js",
      "https://source.zoom.us/3.13.2/lib/vendor/redux.min.js",
      "https://source.zoom.us/3.13.2/lib/vendor/redux-thunk.min.js",
      "https://source.zoom.us/3.13.2/lib/vendor/lodash.min.js",
      "https://source.zoom.us/zoom-meeting-3.13.2.min.js",
    ]);
    expect(f.calls).toEqual(["preLoadWasm", "prepareWebSDK", "init", "join"]);
    expect(f.joinArgs()).toMatchObject({
      signature: "jwt.for.meeting",
      sdkKey: "abcDEF123456",
      meetingNumber: "81234567890",
      passWord: "pw",
      userName: "Inferazo notes (recording)",
    });
    expect(f.initArgs().leaveUrl).toMatch(/\/left\.html$/);
    expect(w.__iz).toMatchObject({
      state: "in",
      error: "",
      participants: ["Ann Organiser", "Inferazo notes (recording)"],
    });
    // The host ends the meeting, or removes the bot.
    f.listeners.onMeetingStatus!({ meetingStatus: 3 });
    expect(w.__iz.state).toBe("ended");
  });

  it("the waiting room is reported, then the meeting once the host lets the bot in", async () => {
    const f = fakeSdk((_o, l) => l.onUserIsInWaitingRoom!({}));
    await w.izZoomStart(cfg, f.deps);
    expect(w.__iz.state).toBe("waiting");
    f.listeners.onMeetingStatus!({ meetingStatus: 2 });
    expect(w.__iz.state).toBe("in");
    w.izZoomLeave();
    expect(f.calls.at(-1)).toBe("leave");
    expect(w.__iz.state).toBe("ended");
  });

  it("Zoom's refusal reaches the bot in Zoom's words; a version Zoom no longer serves is a load failure", async () => {
    const f = fakeSdk((o) => o.error({ errorCode: 3712, errorMessage: "Signature is invalid." }));
    await w.izZoomStart(cfg, f.deps);
    expect(w.__iz).toMatchObject({ state: "error", error: "zoom_sdk:Signature is invalid. (3712)" });
    await w.izZoomStart(cfg, {
      loadCss: () => {},
      loadScript: async (src: string) => {
        if (src.includes("zoom-meeting-")) throw new Error("404");
      },
    });
    expect(w.__iz).toMatchObject({ state: "error", error: "zoom_sdk_load_failed" });
  });
});
