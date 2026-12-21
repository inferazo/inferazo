"use client";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useRef, useState } from "react";
import { api } from "@/lib/client";

type Step = { key: string; title: string; hint: string; href: string; done: boolean; adminOnly: boolean };
type State = { steps: Step[]; done: number; total: number; show: boolean };

/** Where the checklist shows: the first pages a new workspace lands on. */
const ON = ["/status", "/ask", "/documents"];

/** Get started: five steps for a new workspace, ticked from what already exists; dismissing it is saved per person. */
export function GetStarted({ admin, initial }: { admin: boolean; initial?: State | null }) {
  const path = usePathname();
  const here = ON.includes(path);
  // The layout reads it with the first page (no card popping in above the page); later visits read it again.
  const [s, setS] = useState<State | null>(initial ?? null);
  const first = useRef(!!initial);
  useEffect(() => {
    if (!here) return;
    if (first.current) {
      first.current = false;
      return;
    }
    api("/api/me/get-started")
      .then(setS)
      .catch(() => {});
  }, [here]);
  if (!here || !s?.show) return null;
  const dismiss = async () => {
    setS({ ...s, show: false });
    await api("/api/me/prefs", { method: "PATCH", json: { getStartedDismissed: true } }).catch(() => {});
  };
  return (
    <section className="card get-started" aria-label="Get started">
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h3 style={{ margin: 0 }}>
          Get started · {s.done} of {s.total} done
        </h3>
        <button type="button" className="btn g" onClick={dismiss}>
          Dismiss
        </button>
      </div>
      <ol>
        {s.steps.map((st) => (
          <li key={st.key} className={st.done ? "done" : ""}>
            <span aria-hidden="true">{st.done ? "✓" : "○"}</span>
            <span>
              {st.done || (st.adminOnly && !admin) ? <b>{st.title}</b> : <Link href={st.href}>{st.title}</Link>}
              <span className="sr-only">{st.done ? " (done)" : " (to do)"}</span>
              <br />
              <span className="note">
                {st.hint}
                {st.adminOnly && !admin && !st.done ? " An admin does this." : ""}
              </span>
            </span>
          </li>
        ))}
      </ol>
    </section>
  );
}
