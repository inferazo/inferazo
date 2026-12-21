import { createHmac } from "node:crypto";
import { HttpError } from "./http";

/**
 * Zoom through Zoom's official route for bots, the Meeting SDK (docs/meetings.md). The customer makes their own
 * Meeting SDK app in the Zoom Marketplace and an admin enters its SDK key (client ID) and secret here. For each
 * meeting this module signs a short-lived Meeting SDK JWT for that one meeting number; the bot's browser loads Zoom's
 * Meeting SDK for web, unmodified, from Zoom's own servers at run time and joins with the JWT.
 *
 * The Meeting SDK is Zoom's software under Zoom's terms, not an open-source licence, so none of it is in this
 * repository or in any Inferazo image: it is downloaded by the bot's browser from Zoom, under the customer's app,
 * only after an admin named the SDK version and accepted Zoom's terms. The SDK secret never leaves the web app
 * (the container gets only the signed JWT).
 */
export interface ZoomSdkConfig {
  sdkKey: string;
  sdkVersion: string;
  termsAcceptedAt: string;
  termsAcceptedBy: string;
}

export function checkZoomSdkConfig(b: {
  sdkKey?: unknown;
  sdkVersion?: unknown;
  acceptTerms?: unknown;
}): Pick<ZoomSdkConfig, "sdkKey" | "sdkVersion"> {
  const sdkKey = String(b.sdkKey ?? "").trim();
  const sdkVersion = String(b.sdkVersion ?? "").trim();
  if (!/^[A-Za-z0-9_-]{10,80}$/.test(sdkKey))
    throw new HttpError(400, "Paste the Meeting SDK app's Client ID (SDK key) from the Zoom Marketplace");
  if (!/^\d{1,2}\.\d{1,3}\.\d{1,3}$/.test(sdkVersion))
    throw new HttpError(400, "Meeting SDK version looks like 3.13.2 (see Zoom's Meeting SDK for web release notes)");
  if (b.acceptTerms !== true)
    throw new HttpError(
      400,
      "Confirm your organisation accepts Zoom's terms for the Meeting SDK and its Marketplace app",
      "terms",
    );
  return { sdkKey, sdkVersion };
}

/** The meeting number and passcode from a Zoom join link (/j/<number>?pwd=…, /wc/join/<number>, /wc/<number>/join). */
export function parseZoomLink(url: string): { meetingNumber: string; passcode: string } | null {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return null;
  }
  const m = /\/(?:j|w|s|wc\/join|wc)\/(\d{9,12})(?:\/|$)/.exec(u.pathname);
  if (!m) return null;
  return { meetingNumber: m[1]!, passcode: u.searchParams.get("pwd") ?? "" };
}

const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");

/**
 * A Meeting SDK JWT (HS256 with the SDK secret) for one meeting, as an attendee (role 0). Valid from 30 seconds ago
 * (clock drift) for `minutes` (Zoom allows 30 minutes to 48 hours); the bot can't use it for any other meeting.
 */
export function zoomSdkJwt(
  sdkKey: string,
  sdkSecret: string,
  meetingNumber: string,
  minutes = 180,
  now = Date.now(),
): string {
  const iat = Math.floor(now / 1000) - 30;
  const exp = iat + Math.min(48 * 60, Math.max(30, Math.floor(minutes))) * 60;
  const head = b64({ alg: "HS256", typ: "JWT" });
  const body = b64({ appKey: sdkKey, sdkKey, mn: meetingNumber, role: 0, iat, exp, tokenExp: exp });
  const sig = createHmac("sha256", sdkSecret).update(`${head}.${body}`).digest("base64url");
  return `${head}.${body}.${sig}`;
}

/** Where the bot's browser loads Zoom's Meeting SDK for web from: Zoom's own servers (tests: a stand-in). */
export function zoomSdkOrigin(env: Record<string, string | undefined> = process.env): string {
  return (env.MEET_ZOOM_SDK_ORIGIN || "https://source.zoom.us").replace(/\/+$/, "");
}

/** What the meeting container is given to join through the Meeting SDK. No secret: the JWT covers one meeting. */
export interface ZoomSdkJoin {
  sdkKey: string;
  sdkVersion: string;
  signature: string;
  meetingNumber: string;
  passcode: string;
}

export function zoomSdkJoin(
  cfg: Pick<ZoomSdkConfig, "sdkKey" | "sdkVersion">,
  secret: string,
  url: string,
  maxMinutes: number,
): ZoomSdkJoin {
  const link = parseZoomLink(url);
  if (!link) throw new Error("zoom_sdk_link");
  return {
    sdkKey: cfg.sdkKey,
    sdkVersion: cfg.sdkVersion,
    signature: zoomSdkJwt(cfg.sdkKey, secret, link.meetingNumber, maxMinutes + 30),
    ...link,
  };
}
