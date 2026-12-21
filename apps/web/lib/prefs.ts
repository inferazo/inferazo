/** Personal preferences (Profile → Preferences): validation shared by the server and its tests. No server imports. */
import type { UserPrefs } from "@inferazo/db";

export const THEMES = ["system", "light", "dark"] as const;
export const DENSITIES = ["comfortable", "compact"] as const;
export const ACCENTS = ["bot", "blue", "amber", "grey"] as const;
export const NOTIFY_KINDS = ["approvals", "mentions"] as const;
export const MAX_UNREAD = 200;

export class PrefsError extends Error {}

/**
 * The changes in a PATCH, validated. Only known keys are taken; `unread` and `attentionClearedAt` are not set here
 * (they have their own routes).
 */
export function cleanPrefs(body: Record<string, unknown>): Partial<UserPrefs> {
  const out: Partial<UserPrefs> = {};
  if ("theme" in body) {
    if (!(THEMES as readonly unknown[]).includes(body.theme)) throw new PrefsError("Theme: system, light or dark");
    out.theme = body.theme as UserPrefs["theme"];
  }
  if ("density" in body) {
    if (!(DENSITIES as readonly unknown[]).includes(body.density))
      throw new PrefsError("Density: comfortable or compact");
    out.density = body.density as UserPrefs["density"];
  }
  if ("accent" in body) {
    if (!(ACCENTS as readonly unknown[]).includes(body.accent))
      throw new PrefsError("Accent: bot, blue, amber or grey");
    out.accent = body.accent as UserPrefs["accent"];
  }
  if ("sendWithMod" in body) {
    if (typeof body.sendWithMod !== "boolean") throw new PrefsError("Send with: on or off");
    out.sendWithMod = body.sendWithMod;
  }
  if ("defaultBotId" in body) {
    const v = body.defaultBotId;
    if (v !== null && (typeof v !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(v)))
      throw new PrefsError("Default bot: pick one of your bots");
    out.defaultBotId = v as string | null;
  }
  if ("notify" in body) {
    const n = body.notify as Record<string, unknown> | null;
    if (!n || typeof n !== "object") throw new PrefsError("Notifications: on or off for each kind");
    const notify: NonNullable<UserPrefs["notify"]> = {};
    for (const k of NOTIFY_KINDS)
      if (k in n) {
        if (typeof n[k] !== "boolean") throw new PrefsError("Notifications: on or off for each kind");
        notify[k] = n[k] as boolean;
      }
    out.notify = notify;
  }
  if ("getStartedDismissed" in body) {
    if (typeof body.getStartedDismissed !== "boolean") throw new PrefsError("Get started: dismissed or not");
    out.getStartedDismissedAt = body.getStartedDismissed ? new Date().toISOString() : null;
  }
  return out;
}

/** Whether this person wants a kind of notification (missing = yes). */
export const wantsNotify = (p: UserPrefs | null | undefined, kind: (typeof NOTIFY_KINDS)[number]) =>
  p?.notify?.[kind] !== false;

/** Add or remove a message from the marked-unread list (newest last, capped). */
/** The reactions a person may put on a message (the hover picker). */
export const REACTIONS = ["👍", "👎", "❤️", "😂", "🎉", "👀"] as const;
const MAX_REACTIONS = 300;

/** Set (or with null clear) my reaction on a message; the oldest drop off past MAX_REACTIONS. */
export function setReaction(
  map: Record<string, string> | undefined,
  id: string,
  emoji: string | null,
): Record<string, string> {
  const rest = Object.entries(map ?? {}).filter(([k]) => k !== id);
  if (emoji) rest.push([id, emoji]);
  return Object.fromEntries(rest.slice(-MAX_REACTIONS));
}

export function toggleUnread(list: string[] | undefined, id: string, on: boolean): string[] {
  const rest = (list ?? []).filter((x) => x !== id);
  return (on ? [...rest, id] : rest).slice(-MAX_UNREAD);
}

/** What the page shell needs before paint. */
export const shellPrefs = (p: UserPrefs | null | undefined) => ({
  theme: p?.theme ?? "dark",
  density: p?.density ?? "comfortable",
  accent: p?.accent ?? "bot",
  send: p?.sendWithMod ? "mod" : "enter",
});
