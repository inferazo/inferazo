"use client";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api, fmtDate } from "@/lib/client";

type Item = { kind: string; id: string; title: string; detail: string; href: string; at: string };
const LABEL: Record<string, string> = {
  approval: "Approval",
  form: "Form",
  failed_run: "Failed run",
  mention: "Mention",
  unread: "Unread",
};

/** Needs attention: one inbox across all bots. */
export default function Attention() {
  const [items, setItems] = useState<Item[] | null>(null);
  const [err, setErr] = useState("");
  const load = useCallback(
    () =>
      api("/api/attention")
        .then((r) => setItems(r.items))
        .catch((e) => setErr((e as Error).message)),
    [],
  );
  useEffect(() => {
    load();
  }, [load]);
  const clear = () =>
    api("/api/attention", { method: "POST" })
      .then((r) => setItems(r.items))
      .catch((e) => setErr((e as Error).message));
  const passing = items?.some((i) => i.kind === "failed_run" || i.kind === "mention" || i.kind === "unread");
  return (
    <>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h1>Needs attention</h1>
        {passing && (
          <button type="button" className="btn g" onClick={clear}>
            Mark all as seen
          </button>
        )}
      </div>
      <p className="note">
        Approvals and forms stay here until someone deals with them. Failed runs and mentions cover the last 7 days.
      </p>
      {err && <p className="err">{err}</p>}
      {items && !items.length && <p className="card">Nothing needs you right now.</p>}
      {items?.map((i) => (
        <Link key={`${i.kind}-${i.id}`} href={i.href} className="card" style={{ display: "block", color: "inherit" }}>
          <span className="note">
            {LABEL[i.kind] ?? i.kind} · {fmtDate(i.at)}
          </span>
          <br />
          <b>{i.title}</b>
          <br />
          <span className="note">{i.detail}</span>
        </Link>
      ))}
    </>
  );
}
