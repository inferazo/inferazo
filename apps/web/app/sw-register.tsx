"use client";
import { useEffect } from "react";

/** Registers the service worker (public/sw.js: shell cache and push notifications only). */
export function SwRegister() {
  useEffect(() => {
    if ("serviceWorker" in navigator && window.isSecureContext) {
      navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {});
    }
  }, []);
  return null;
}
