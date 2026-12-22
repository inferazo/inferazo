"use client";
import { useCallback, useEffect, useRef, useState } from "react";

type TurnstileApi = {
  render: (el: HTMLElement, o: Record<string, unknown>) => string;
  reset: (id: string) => void;
  remove: (id: string) => void;
};
declare global {
  interface Window {
    turnstile?: TurnstileApi;
  }
}

const SRC = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
let loading: Promise<void> | null = null;

function loadScript(): Promise<void> {
  if (window.turnstile) return Promise.resolve();
  loading ??= new Promise((resolve, reject) => {
    const s = document.createElement("script");
    s.src = SRC;
    s.async = true;
    s.onload = () => resolve();
    s.onerror = () => {
      loading = null;
      reject(new Error("Turnstile did not load"));
    };
    document.head.appendChild(s);
  });
  return loading;
}

/**
 * Cloudflare Turnstile (bot check) for the sign-in forms. The server checks its token on sign-up, password sign-in,
 * email links and password resets (packages/auth/src/auth.ts CAPTCHA_ENDPOINTS), sent as the x-captcha-response
 * header. A token works once: `headers()` hands it out and the widget makes a new one. No site key: no widget and
 * no header (the server then checks nothing either).
 */
export function useTurnstile(siteKey: string | null) {
  const widget = useRef<string | null>(null);
  const [token, setToken] = useState("");
  const [failed, setFailed] = useState(false);

  // A callback ref: each form view has its own box, so the widget is drawn whenever a box mounts and removed when
  // it goes (a plain effect drew it only into the first view's box).
  const box = useCallback(
    (el: HTMLDivElement | null) => {
      if (widget.current && window.turnstile) window.turnstile.remove(widget.current);
      widget.current = null;
      setToken("");
      if (!el || !siteKey) return;
      loadScript()
        .then(() => {
          if (!el.isConnected || !window.turnstile || widget.current) return;
          widget.current = window.turnstile.render(el, {
            sitekey: siteKey,
            theme: "dark",
            size: "flexible",
            callback: (t: string) => setToken(t),
            "expired-callback": () => setToken(""),
            "error-callback": () => setToken(""),
          });
        })
        .catch(() => setFailed(true));
    },
    [siteKey],
  );

  useEffect(() => {
    return () => {
      if (widget.current && window.turnstile) window.turnstile.remove(widget.current);
    };
  }, []);

  /** Headers for one guarded request; the widget then makes a fresh token for the next. */
  const headers = useCallback((): Record<string, string> => {
    if (!siteKey) return {};
    const t = token;
    setToken("");
    if (widget.current && window.turnstile) window.turnstile.reset(widget.current);
    return t ? { "x-captcha-response": t } : {};
  }, [siteKey, token]);

  const ready = !siteKey || !!token;
  const element = siteKey ? (
    <div style={{ marginTop: 14 }}>
      <div ref={box} />
      {failed && (
        <p className="err">The bot check didn't load. Check your connection or ad blocker, then reload the page.</p>
      )}
    </div>
  ) : null;
  return { element, headers, ready };
}
