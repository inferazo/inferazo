/**
 * The desktop's settings (start.sh reads them), the same for a container desk (apps/web/lib/server/desk.ts) and a
 * microVM desk (apps/desk-host). Only DESK_* names: the VM's guest agent drops anything else.
 */
export interface DeskEnvSpec {
  homeUrl?: string;
  allow?: string[];
  deny?: string[];
  record?: boolean;
  maxSeconds?: number;
  downloads?: { maxFileBytes: number; types: string[]; quotaBytes: number };
  home?: { profile: boolean };
  maintenance?: boolean;
}

export function deskEnv(s: DeskEnvSpec, proxy?: string): Record<string, string> {
  const e: Record<string, string> = {};
  if (proxy) e.DESK_PROXY = proxy;
  if (s.homeUrl) e.DESK_HOME_URL = s.homeUrl;
  if (s.home) e.DESK_PROFILE = s.home.profile ? "home" : "tmp";
  if (s.maintenance) e.DESK_MAINTENANCE = "1";
  if (s.allow?.length) e.DESK_ALLOW = s.allow.join(",");
  if (s.deny?.length) e.DESK_DENY = s.deny.join(",");
  if (s.record) {
    e.DESK_RECORD = "1";
    e.DESK_MAX_SECONDS = String(Math.round(s.maxSeconds ?? 900));
  }
  if (s.downloads) {
    e.DESK_DL_MAX_BYTES = String(Math.round(s.downloads.maxFileBytes));
    e.DESK_DL_TYPES = s.downloads.types.join(",");
    e.DESK_DL_QUOTA_BYTES = String(Math.round(s.downloads.quotaBytes));
  }
  return e;
}
