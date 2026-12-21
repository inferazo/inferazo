"use client";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useEffect, useState } from "react";
import { api, fmtDate } from "@/lib/client";
import { LiveEditor } from "./live-editor";

interface Row {
  id: string;
  kind: string;
  title: string;
  workspace: boolean;
  botId: string | null;
  createdBy: string;
  updatedAt: string;
  currentVersion: number;
  views: number;
}

/** Pages: reports people published and pages the model built on request. "Build a page" asks for a new one. */
export function PagesIndex() {
  const router = useRouter();
  const bot = useSearchParams().get("bot");
  const [rows, setRows] = useState<Row[] | null>(null);
  const [req, setReq] = useState("");
  const [data, setData] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [live, setLive] = useState(false);
  useEffect(() => {
    api(bot ? `/api/pages?bot=${encodeURIComponent(bot)}` : "/api/pages")
      .then((r) => setRows(r.pages))
      .catch((e) => setErr(e.message));
  }, [bot]);
  async function build(e: React.FormEvent) {
    e.preventDefault();
    setErr("");
    let parsed: unknown;
    if (data.trim()) {
      try {
        parsed = JSON.parse(data);
      } catch {
        setErr("The data must be JSON (or leave it empty).");
        return;
      }
    }
    setBusy(true);
    try {
      const r = await api("/api/pages", { method: "POST", json: { build: { request: req, data: parsed } } });
      router.push(`/pages/${r.id}`);
    } catch (x) {
      setErr((x as Error).message);
      setBusy(false);
    }
  }
  return (
    <>
      <h1>{bot ? "A bot's pages" : "Pages"}</h1>
      <p className="note">
        Reports published from Ask or a bot, and small pages built for you on request (a dashboard, a calculator, a
        checklist). Built pages run sealed off: they can't reach the internet or your workspace.
      </p>
      <form className="card" onSubmit={build}>
        <h3>Build a page</h3>
        <textarea
          aria-label="What the page should be"
          rows={3}
          placeholder="A loan repayment calculator with a monthly table…"
          value={req}
          onChange={(e) => setReq(e.target.value)}
        />
        <details>
          <summary className="note">Give it data (optional JSON it can read)</summary>
          <textarea
            aria-label="Data"
            rows={4}
            value={data}
            onChange={(e) => setData(e.target.value)}
            spellCheck={false}
          />
        </details>
        <button type="submit" className="btn" disabled={busy || !req.trim()}>
          {busy ? "Building… (up to a minute)" : "Build"}
        </button>
      </form>
      <div className="card">
        <div className="row" style={{ justifyContent: "space-between" }}>
          <div>
            <h3>Make a live page</h3>
            <p className="note">
              Tables and charts that read your Data or a connector each time the page opens, buttons that run a routine
              or ask a bot, and forms that add a row to a table. Or ask a bot: "make me a page tracking open invoices
              with a refresh button".
            </p>
          </div>
          <button type="button" className="btn g" onClick={() => setLive(!live)} aria-expanded={live}>
            {live ? "Close" : "Start"}
          </button>
        </div>
      </div>
      {live && (
        <LiveEditor
          initial={'{\n  "blocks": []\n}'}
          saveLabel="Make the page"
          busy={busy}
          onSave={async (title, blocks) => {
            setErr("");
            setBusy(true);
            try {
              const r = await api("/api/pages", { method: "POST", json: { live: { title, blocks } } });
              router.push(`/pages/${r.id}`);
            } catch (x) {
              setErr((x as Error).message);
              setBusy(false);
            }
          }}
        />
      )}
      {err && <p className="err">{err}</p>}
      <div className="card">
        {rows === null ? (
          <p className="note">Loading…</p>
        ) : rows.length === 0 ? (
          <p className="note">No pages yet. Publish an answer from Ask, or build one above.</p>
        ) : (
          <table>
            <tbody>
              {rows.map((p) => (
                <tr key={p.id}>
                  <td>
                    <Link href={`/pages/${p.id}`}>{p.title}</Link>
                  </td>
                  <td className="note">
                    {p.kind === "app" ? "Built page" : p.kind === "live" ? "Live page" : "Report"}
                    {p.botId ? " · a bot's" : ""}
                    {p.workspace ? " · shared in the workspace" : ""}
                  </td>
                  <td className="note">
                    v{p.currentVersion} · {fmtDate(p.updatedAt)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </>
  );
}
