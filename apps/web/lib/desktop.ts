/**
 * The Inferazo desktop app (apps/desktop) injects `window.__INFERAZO_DESKTOP__` into this server's pages only (not
 * into other sites the window may show). Pages use it to show desktop-only settings and to pair the desktop for
 * Inferazo Connect and This computer without a terminal. In a browser it is absent and everything here is a no-op.
 */

export interface DesktopInfo {
  version: string;
  platform: string;
  server: string;
  paired: boolean;
  connect: { state: string; routed: number; message: string };
  connect_bundled: boolean;
  /** The device was removed in Settings: the app does not pair again on its own. */
  removed: boolean;
  this_computer: boolean;
}

export interface DesktopBridge {
  version: string;
  platform: string;
  server: string;
  info(): Promise<DesktopInfo>;
  status(): Promise<DesktopInfo>;
  pair(code: string): Promise<DesktopInfo>;
  openSettings(): Promise<void>;
}

export function desktop(): DesktopBridge | null {
  if (typeof window === "undefined") return null;
  const d = (window as unknown as { __INFERAZO_DESKTOP__?: DesktopBridge }).__INFERAZO_DESKTOP__;
  return d && typeof d.info === "function" ? d : null;
}

/** Pure: should the page pair this desktop by itself (once: never after the person removed it). */
export function shouldAutoPair(i: Pick<DesktopInfo, "paired" | "removed">, available: boolean): boolean {
  return available && !i.paired && !i.removed;
}

/** Pure: the desktop's Connect line in words. */
export function desktopConnectText(i: DesktopInfo): string {
  if (!i.paired) return i.removed ? "Removed: connect it again below." : "Not connected yet.";
  switch (i.connect.state) {
    case "online":
      return `Online now · ${i.connect.routed} connections routed`;
    case "not_installed":
      return "Paired. Routing needs Inferazo Connect, which this build of the app does not include yet.";
    case "starting":
    case "reconnecting":
      return "Connecting…";
    default:
      return "Paired.";
  }
}
