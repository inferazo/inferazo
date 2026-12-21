"use client";
import { useEffect } from "react";
import { api } from "@/lib/client";
import { desktop, shouldAutoPair } from "@/lib/desktop";

/**
 * In the Inferazo desktop app only: once the person is signed in, pair the desktop with this server (Inferazo Connect
 * and This computer) without a terminal, the way choosing a server in the app implies. Not again after the person
 * removed it in Settings → Permissions → Network (the app remembers), and not when bots' computers are not set up
 * here. Renders nothing.
 */
export function DesktopBridge() {
  useEffect(() => {
    const d = desktop();
    if (!d) return;
    let stop = false;
    (async () => {
      const info = await d.info();
      const net = await api<{ available?: boolean }>("/api/settings/network").catch(() => null);
      if (stop || !shouldAutoPair(info, net?.available === true)) return;
      const r = await api<{ code: string }>("/api/settings/network/devices", {
        method: "POST",
        // No name: the app sends this computer's own name when it pairs.
        json: {},
      });
      if (!stop) await d.pair(r.code);
    })().catch(() => {});
    return () => {
      stop = true;
    };
  }, []);
  return null;
}
