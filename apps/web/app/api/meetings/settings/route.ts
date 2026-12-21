import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";
import { type MeetingSettings, saveMeetingSettings } from "@/lib/server/meetings";

export const dynamic = "force-dynamic";

/** Admins switch the meeting bot on or off, pick the calendar it watches and the longest meeting it stays for. */
export const PATCH = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  await saveMeetingSettings(ctx, await readJson<MeetingSettings>(req));
  return json({ ok: true });
});
