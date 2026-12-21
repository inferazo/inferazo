"use client";
import { useState } from "react";
import { api } from "@/lib/client";
import { secureFormPrivacy } from "@/lib/privacy";

/**
 * A secure form a bot (or a computer at a 2-step code page) is waiting on. Secret and code fields are masked; what is
 * typed is posted once to /api/forms/<id> and goes to the bot's next step (or is typed into the sign-in page). It is
 * never shown again, never put in the conversation and never sent back by the server. Used in a bot's page, rooms,
 * Approvals (phone), the Computers "Needs you" card and Needs attention.
 */
export interface FormCardData {
  id: string;
  source: string;
  title: string;
  fields: {
    key: string;
    label: string;
    kind: "text" | "secret" | "code" | "number" | "choice";
    why?: string;
    choices?: string[];
  }[];
  status: string;
  who: string;
  expiresAt: string;
  createdAt: string;
  canFill: boolean;
}

const DONE: Record<string, string> = {
  filled: "Filled",
  used: "Filled",
  cancelled: "Said no",
  expired: "Lapsed: nobody filled it in time",
};

export function FormCard({
  f,
  compact = false,
  onDone,
}: {
  f: FormCardData;
  compact?: boolean;
  /** After it was filled or turned down (reload the list). */
  onDone?: (status: string) => void;
}) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [show, setShow] = useState<Record<string, boolean>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [done, setDone] = useState<string | null>(null);
  const status = done ?? f.status;
  const pending = status === "pending";
  const btn = compact ? { minHeight: 34, padding: "4px 12px" } : undefined;

  async function send(action: "fill" | "cancel") {
    setErr("");
    setBusy(true);
    try {
      const r = await api(`/api/forms/${f.id}`, {
        method: "POST",
        json: action === "fill" ? { action, values } : { action },
      });
      // Nothing typed stays on this page.
      setValues({});
      setDone(r.status ?? (action === "fill" ? "filled" : "cancelled"));
      onDone?.(r.status);
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy(false);
  }

  return (
    <section className="draft-card form-card" aria-label={`Secure form: ${f.title}`}>
      <div className="draft-head">
        <b>
          <span className="note">Secure form · </span>
          {f.title}
        </b>
        {!pending && (
          <span className={`pill ${status === "filled" || status === "used" ? "ok" : "rd"}`}>
            {DONE[status] ?? status}
          </span>
        )}
      </div>
      {pending && <p className="note">{secureFormPrivacy(f.source === "computer" ? "computer" : "bot", f.who)}</p>}
      {pending && f.canFill && (
        <form
          onSubmit={(e) => {
            e.preventDefault();
            void send("fill");
          }}
          autoComplete="off"
        >
          <dl className="draft-fields">
            {f.fields.map((x) => {
              const id = `form-${f.id}-${x.key}`;
              const masked = (x.kind === "secret" || x.kind === "code") && !show[x.key];
              return (
                <div key={x.key} className="draft-field">
                  <dt>
                    <label htmlFor={id}>{x.label}</label>
                  </dt>
                  <dd>
                    {x.kind === "choice" ? (
                      <select
                        id={id}
                        value={values[x.key] ?? ""}
                        onChange={(e) => setValues({ ...values, [x.key]: e.target.value })}
                      >
                        <option value="">Choose…</option>
                        {x.choices?.map((c) => (
                          <option key={c} value={c}>
                            {c}
                          </option>
                        ))}
                      </select>
                    ) : (
                      <span className="row" style={{ gap: 6, flexWrap: "nowrap" }}>
                        <input
                          id={id}
                          name={`f-${x.key}`}
                          type={masked ? "password" : "text"}
                          inputMode={x.kind === "code" || x.kind === "number" ? "numeric" : undefined}
                          autoComplete={x.kind === "code" ? "one-time-code" : "off"}
                          spellCheck={false}
                          value={values[x.key] ?? ""}
                          onChange={(e) => setValues({ ...values, [x.key]: e.target.value })}
                        />
                        {(x.kind === "secret" || x.kind === "code") && (
                          <button
                            type="button"
                            className="btn g"
                            style={{ minHeight: 30, padding: "2px 8px" }}
                            aria-pressed={!!show[x.key]}
                            onClick={() => setShow({ ...show, [x.key]: !show[x.key] })}
                          >
                            {show[x.key] ? "Hide" : "Show"}
                          </button>
                        )}
                      </span>
                    )}
                    {x.why && <div className="note">{x.why}</div>}
                  </dd>
                </div>
              );
            })}
          </dl>
          {err && <p className="err">{err}</p>}
          <div className="row approval-actions">
            <button type="submit" className="btn" style={btn} disabled={busy}>
              Send securely
            </button>
            <button type="button" className="btn g" style={btn} disabled={busy} onClick={() => send("cancel")}>
              Not now
            </button>
          </div>
        </form>
      )}
      {pending && !f.canFill && (
        <p className="note">
          {f.source === "computer"
            ? "An admin of this workspace needs to do this."
            : "Only the person who asked the bot, or an admin, can fill this."}
        </p>
      )}
    </section>
  );
}
