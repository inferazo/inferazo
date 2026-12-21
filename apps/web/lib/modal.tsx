"use client";
import { useEffect, useRef } from "react";
import { createPortal } from "react-dom";

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

/**
 * A centred modal over a dark scrim, Ask's Grok Bot style (New Bot 440x560, Settings 900x700, the command palette
 * 611x713: see globals.css .gm-*). Rendered on document.body; Tab stays inside it, Escape and a click on the scrim
 * close it (unless `busy`), and focus goes back to where it was. The first field (or `initial`) gets focus.
 */
export function Modal({
  label,
  labelledBy,
  className = "",
  onClose,
  busy,
  initial,
  children,
}: {
  /** aria-label when no visible heading names the dialog. */
  label?: string;
  labelledBy?: string;
  className?: string;
  onClose: () => void;
  busy?: boolean;
  /** A selector inside the dialog to focus first. */
  initial?: string;
  children: React.ReactNode;
}) {
  const box = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  const busyRef = useRef(busy);
  busyRef.current = busy;

  useEffect(() => {
    const back = document.activeElement as HTMLElement | null;
    const el = box.current;
    const first =
      (initial ? el?.querySelector<HTMLElement>(initial) : null) ??
      el?.querySelector<HTMLElement>("input, textarea, select") ??
      el?.querySelector<HTMLElement>(FOCUSABLE) ??
      el;
    first?.focus();
    const key = (e: KeyboardEvent) => {
      if (!box.current) return;
      if (e.key === "Escape") {
        // The innermost open modal handles Escape (a menu inside it stops the event first).
        const all = document.querySelectorAll(".gm-dialog");
        if (all[all.length - 1] !== box.current) return;
        e.preventDefault();
        if (!busyRef.current) close.current();
        return;
      }
      if (e.key !== "Tab") return;
      const list = [...box.current.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((x) => x.offsetParent !== null);
      if (!list.length) return;
      const a = list[0]!;
      const z = list[list.length - 1]!;
      if (e.shiftKey && (document.activeElement === a || !box.current.contains(document.activeElement))) {
        e.preventDefault();
        z.focus();
      } else if (!e.shiftKey && document.activeElement === z) {
        e.preventDefault();
        a.focus();
      }
    };
    document.addEventListener("keydown", key);
    return () => {
      document.removeEventListener("keydown", key);
      back?.focus?.();
    };
  }, [initial]);

  if (typeof document === "undefined") return null;
  return createPortal(
    // biome-ignore lint/a11y/noStaticElementInteractions: a click on the scrim closes; Escape does too
    <div
      className="gm-scrim"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busyRef.current) close.current();
      }}
    >
      <div
        ref={box}
        className={`gm-dialog ${className}`}
        role="dialog"
        aria-modal="true"
        aria-label={labelledBy ? undefined : label}
        aria-labelledby={labelledBy}
        tabIndex={-1}
      >
        {children}
      </div>
    </div>,
    document.body,
  );
}
