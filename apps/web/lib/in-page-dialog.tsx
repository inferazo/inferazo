"use client";
/**
 * In-page replacements for the browser's own dialogs. The product never uses window.alert / confirm / prompt
 * (a test in test/no-browser-dialogs.test.ts fails on any new call):
 *   - askConfirm({ message, confirmLabel, danger }) → Promise<boolean>   (instead of confirm)
 *   - askText({ message, value, confirmLabel })      → Promise<string | null> (instead of prompt)
 *   - showToast(message)                             → a short note in the corner (instead of alert)
 * They mount one small React root on document.body the first time they are used, so any client component can
 * call them from an event handler without a provider. The dialog is role="alertdialog", aria-modal, keeps Tab
 * inside itself, Escape or a click on the backdrop cancels, and focus goes back to where it was.
 */
import { useEffect, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";

export type AskOptions = {
  /** Short heading. Without one, the message is the heading (it is usually the question itself). */
  title?: string;
  message: string;
  /** Text of the button that goes ahead, e.g. "Delete" or "Remove". */
  confirmLabel?: string;
  cancelLabel?: string;
  /** Red confirm button, for deleting or removing something. */
  danger?: boolean;
};

type Request =
  | { kind: "confirm"; opts: AskOptions; done: (ok: boolean) => void }
  | { kind: "text"; opts: AskOptions & { value?: string; label?: string }; done: (v: string | null) => void };

type State = { req: Request | null; reqId: number; toast: { id: number; text: string } | null };

let root: Root | null = null;
let state: State = { req: null, reqId: 0, toast: null };
let toastTimer: ReturnType<typeof setTimeout> | null = null;
let toastId = 0;

function draw() {
  if (typeof document === "undefined") return;
  if (!root) {
    const host = document.createElement("div");
    host.id = "in-page-dialogs";
    document.body.appendChild(host);
    root = createRoot(host);
  }
  root.render(<Layer state={state} />);
}

function open(req: Request) {
  // Only one at a time: a new question cancels the one still open.
  const prev = state.req;
  if (prev) {
    if (prev.kind === "confirm") prev.done(false);
    else prev.done(null);
  }
  state = { ...state, req, reqId: state.reqId + 1 };
  draw();
}

function close() {
  state = { ...state, req: null };
  draw();
}

/** Ask in the page; resolves true when the person confirms, false on Cancel, Escape or a click outside. */
export function askConfirm(opts: AskOptions | string): Promise<boolean> {
  const o = typeof opts === "string" ? { message: opts } : opts;
  return new Promise((resolve) => {
    open({
      kind: "confirm",
      opts: o,
      done: (ok) => {
        close();
        resolve(ok);
      },
    });
  });
}

/** Ask for a line of text in the page; resolves the text, or null when cancelled. */
export function askText(opts: AskOptions & { value?: string; label?: string }): Promise<string | null> {
  return new Promise((resolve) => {
    open({
      kind: "text",
      opts,
      done: (v) => {
        close();
        resolve(v);
      },
    });
  });
}

/** A short note in the corner that goes away by itself. */
export function showToast(text: string, ms = 5000) {
  if (toastTimer) clearTimeout(toastTimer);
  state = { ...state, toast: { id: ++toastId, text } };
  draw();
  toastTimer = setTimeout(() => {
    state = { ...state, toast: null };
    draw();
  }, ms);
}

function focusables(el: HTMLElement): HTMLElement[] {
  return Array.from(
    el.querySelectorAll<HTMLElement>(
      "button:not([disabled]), input:not([disabled]), [href], [tabindex]:not([tabindex='-1'])",
    ),
  );
}

function Layer({ state: s }: { state: State }) {
  return (
    <>
      {s.req && <Dialog key={s.reqId} req={s.req} />}
      {s.toast && (
        <div className="ipd-toast" role="status" aria-live="polite" key={s.toast.id}>
          {s.toast.text}
        </div>
      )}
    </>
  );
}

function Dialog({ req }: { req: Request }) {
  const box = useRef<HTMLDivElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const confirmBtn = useRef<HTMLButtonElement>(null);
  const [value, setValue] = useState(req.kind === "text" ? (req.opts.value ?? "") : "");
  const o = req.opts;
  const label = o.confirmLabel ?? "OK";

  const cancel = () => (req.kind === "confirm" ? req.done(false) : req.done(null));
  const ok = () => (req.kind === "confirm" ? req.done(true) : req.done(value));

  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once per dialog
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    if (req.kind === "text") {
      field.current?.focus();
      field.current?.select();
    } else confirmBtn.current?.focus();
    return () => {
      if (before && document.contains(before)) before.focus();
    };
  }, []);

  function onKey(e: React.KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      cancel();
    } else if (e.key === "Tab" && box.current) {
      const f = focusables(box.current);
      if (!f.length) return;
      const first = f[0]!;
      const last = f[f.length - 1]!;
      if (e.shiftKey && document.activeElement === first) {
        e.preventDefault();
        last.focus();
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault();
        first.focus();
      }
    }
  }

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: clicking the backdrop cancels; Escape does too (onKey)
    <div className="ipd-back" onMouseDown={(e) => e.target === e.currentTarget && cancel()}>
      <div
        ref={box}
        className="ipd"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="ipd-title"
        aria-describedby={o.title ? "ipd-msg" : undefined}
        onKeyDown={onKey}
      >
        <h2 id="ipd-title">{o.title ?? o.message}</h2>
        <form
          onSubmit={(e) => {
            e.preventDefault();
            ok();
          }}
        >
          {o.title && <p id="ipd-msg">{o.message}</p>}
          {req.kind === "text" && (
            <label className="ipd-field">
              {req.opts.label && <span>{req.opts.label}</span>}
              <input ref={field} value={value} onChange={(e) => setValue(e.target.value)} />
            </label>
          )}
          <div className="row ipd-actions">
            <button type="button" className="btn g" onClick={cancel}>
              {o.cancelLabel ?? "Cancel"}
            </button>
            <button ref={confirmBtn} type="submit" className={o.danger ? "btn ipd-danger" : "btn"}>
              {label}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
