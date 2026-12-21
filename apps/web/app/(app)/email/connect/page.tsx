"use client";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/client";
import { WhereItRuns } from "@/lib/mode-context";
import { DEFAULT_EMAIL_CATEGORIES as DEFAULT } from "@/lib/packs";

/** Connect a mailbox (S.emailconnect): pick the shared mailbox Email triage works on, and its categories. */
export default function EmailConnect() {
  const [d, setD] = useState<any>(null);
  const [err, setErr] = useState("");
  const [cats, setCats] = useState<string[]>(DEFAULT);
  const [newCat, setNewCat] = useState("");
  const [saved, setSaved] = useState("");

  const load = useCallback(async () => {
    const r = await api("/api/connectors");
    setD(r);
    const t = r.connectors.find((c: any) => c.usedBy.includes("email_triage"));
    if (t?.config?.triageCategories?.length) setCats(t.config.triageCategories);
  }, []);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [load]);

  async function run(fn: () => Promise<unknown>) {
    setErr("");
    setSaved("");
    try {
      await fn();
      setSaved("Saved");
    } catch (e) {
      setErr((e as Error).message);
    }
    await load().catch(() => {});
  }

  if (!d) return <p className="note">{err || "Loading…"}</p>;
  const mail = d.connectors.filter((c: any) => c.family === "mail");
  const chosen = mail.find((c: any) => c.usedBy.includes("email_triage"));
  const has = (kind: string) => mail.some((c: any) => c.kind === kind && c.status === "ready");

  return (
    <>
      <h1>Connect a mailbox</h1>
      <p className="note">
        Pick the shared mailbox the AI should work on. It gets permission to read mail and save drafts, nothing else.
      </p>
      {err && <p className="err">{err}</p>}
      <table>
        <tbody>
          {[
            [
              "outlook_mail",
              "Microsoft 365 shared mailbox",
              "your Microsoft admin approves read + drafts access once, then picks the mailbox",
              "ms",
            ],
            ["gmail", "Google Workspace group inbox", "the same, approved by your Google admin", "gw"],
            ["imap", "Office mail server (IMAP)", "server address, user and an app password", "im"],
          ].map(([k, n, how, tab]) => (
            <tr key={k}>
              <td>
                <b>{n}</b>
                <div className="note">{how}</div>
              </td>
              <td>
                {has(k as string) ? (
                  <span className="pill ok">Connected</span>
                ) : (
                  <Link className="btn g small" href={`/connectors/new?provider=${tab}`}>
                    Connect
                  </Link>
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <label htmlFor="mb">Mailbox Email triage works on</label>
      <select
        id="mb"
        name="mailbox"
        value={chosen?.id ?? ""}
        onChange={(e) =>
          run(async () => {
            if (e.target.value)
              await api(`/api/connectors/${e.target.value}`, { method: "PATCH", json: { usedBy: ["email_triage"] } });
            else if (chosen) await api(`/api/connectors/${chosen.id}`, { method: "PATCH", json: { usedBy: [] } });
          })
        }
      >
        <option value="">None</option>
        {mail.map((c: any) => (
          <option key={c.id} value={c.id} disabled={c.status !== "ready"}>
            {c.name} {c.status !== "ready" ? `(${c.status})` : ""}
          </option>
        ))}
      </select>

      <label htmlFor="new-cat">Sort into</label>
      <div className="row">
        {cats.map((c) => (
          <span key={c} className="pill">
            {c}{" "}
            <button
              type="button"
              aria-label={`Remove ${c}`}
              style={{ background: "none", border: 0, color: "inherit", cursor: "pointer" }}
              onClick={() => setCats(cats.filter((x) => x !== c))}
            >
              ×
            </button>
          </span>
        ))}
        <input
          id="new-cat"
          name="newCategory"
          aria-label="New category"
          placeholder="+ Add"
          value={newCat}
          style={{ maxWidth: 160 }}
          onChange={(e) => setNewCat(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && newCat.trim()) {
              setCats([...cats, newCat.trim()]);
              setNewCat("");
            }
          }}
        />
      </div>
      <p className="note" style={{ marginTop: 14 }}>
        Where the mail lives doesn't change: with Microsoft 365 or Google it stays with them.
      </p>
      <WhereItRuns work="email" />
      <div className="row" style={{ marginTop: 12 }}>
        <button
          type="button"
          className="btn"
          disabled={!chosen}
          onClick={() =>
            run(() => api(`/api/connectors/${chosen.id}`, { method: "PATCH", json: { triageCategories: cats } }))
          }
        >
          Save
        </button>
        <Link className="btn g" href="/email">
          Back to Email triage
        </Link>
        <span className="note">{saved}</span>
      </div>
    </>
  );
}
