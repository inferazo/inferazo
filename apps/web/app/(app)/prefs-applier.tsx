"use client";
import { useEffect } from "react";

export const PREFS_EVENT = "iz:prefs";

type Shell = { theme: string; density: string; accent?: string; send?: string };

/**
 * Puts the person's theme, density, Ask accent and send key on <html> (globals.css and the bot page read them), and
 * follows changes made in Settings or on Profile (PREFS_EVENT with the changed fields).
 */
export function PrefsApplier(p: Shell) {
  useEffect(() => {
    const apply = (d: Partial<Shell>) => {
      const ds = document.documentElement.dataset;
      if (d.theme) ds.theme = d.theme;
      if (d.density) ds.density = d.density;
      if (d.accent) ds.accent = d.accent;
      if (d.send) ds.send = d.send;
    };
    apply(p);
    const on = (e: Event) => apply((e as CustomEvent<Partial<Shell>>).detail ?? {});
    window.addEventListener(PREFS_EVENT, on);
    return () => window.removeEventListener(PREFS_EVENT, on);
  }, [p]);
  return null;
}
