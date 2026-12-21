"use client";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { api, fmtDate, plural } from "@/lib/client";
import { Diff, StatusPill } from "../../shared";

interface Ev {
  id: string;
  kind: "user" | "agent" | "step" | "request" | "system";
  author: string | null;
  content: string;
  meta: Record<string, any>;
  createdAt: string;
}

/** One coding task (S.codetask): the conversation with the agent, its steps, requests and the diff to approve. */
export default function CodeTask() {
  const { id } = useParams<{ id: string }>();
  const [d, setD] = useState<any>(null);
  const [text, setText] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState("");

  const load = useCallback(async () => setD(await api(`/api/code/tasks/${id}`)), [id]);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
    const t = setInterval(() => load().catch(() => {}), 3000);
    return () => clearInterval(t);
  }, [load]);

  async function act(key: string, fn: () => Promise<unknown>) {
    setErr("");
    setBusy(key);
    try {
      await fn();
      await load();
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy("");
  }

  if (!d) return <p className="note">{err || "Loading…"}</p>;
  const t = d.task;
  const working = t.status === "running" || t.status === "queued" || t.status === "approving";
  const closed = t.status === "approved" || t.status === "discarded";
  const events = d.events as Ev[];
  return (
    <>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <div>
          <h1>{t.title}</h1>
          <p className="note">
            {d.repo.fullName} · branch {t.branch} · pi on {t.model ?? "the server's model"} ·{" "}
            <StatusPill s={t.status} />
          </p>
        </div>
        <Link className="btn g" href="/ask/code">
          ← All tasks
        </Link>
      </div>
      {err && <p className="err">{err}</p>}
      <div className="msgs" style={{ marginTop: 12 }}>
        {events.map((e) =>
          e.kind === "request" ? (
            <div key={e.id} className="msg assistant" style={{ borderColor: "var(--am)" }}>
              <b>pi</b> <span className="note">{fmtDate(e.createdAt)}</span>
              <p>{e.content}</p>
              {e.meta.decision ? (
                <p className="note">
                  {e.meta.decision === "allowed" ? "Allowed from the package mirror" : "Declined"} by {e.meta.decidedBy}
                </p>
              ) : (
                <div className="row">
                  <button
                    type="button"
                    className="btn small"
                    disabled={busy !== "" || d.internet !== "mirror"}
                    title={d.internet !== "mirror" ? "An admin can allow a package mirror in Coding settings" : ""}
                    onClick={() =>
                      act(e.id, () =>
                        api(`/api/code/tasks/${id}/requests/${e.id}`, { method: "POST", json: { allow: true } }),
                      )
                    }
                  >
                    Allow from the package mirror
                  </button>
                  <button
                    type="button"
                    className="btn g small"
                    disabled={busy !== ""}
                    onClick={() =>
                      act(e.id, () =>
                        api(`/api/code/tasks/${id}/requests/${e.id}`, { method: "POST", json: { allow: false } }),
                      )
                    }
                  >
                    No, do without it
                  </button>
                </div>
              )}
            </div>
          ) : (
            <div key={e.id} className={`msg ${e.kind === "user" ? "user" : "assistant"}`}>
              <b>{e.kind === "system" ? "Server" : (e.author ?? "pi")}</b>{" "}
              <span className="note">{fmtDate(e.createdAt)}</span>
              {Array.isArray(e.meta.steps) && e.meta.steps.length > 0 && (
                <div className="cites" style={{ color: "var(--mu)" }}>
                  {e.meta.steps.map((s: { summary: string; failed?: boolean }, i: number) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: steps are an ordered log
                    <span key={i} className={s.failed ? "rd" : ""}>
                      ▸ {s.summary}
                    </span>
                  ))}
                </div>
              )}
              <p style={{ whiteSpace: "pre-wrap" }}>{e.content}</p>
              {e.meta.mrUrl && (
                <a href={e.meta.mrUrl} target="_blank" rel="noreferrer">
                  Open the merge request
                </a>
              )}
            </div>
          ),
        )}
        {working && <p className="note">The agent is working in its sandbox…</p>}
      </div>
      {!closed && (
        <form
          className="row"
          style={{ marginTop: 10 }}
          onSubmit={(e) => {
            e.preventDefault();
            act("send", async () => {
              await api(`/api/code/tasks/${id}/messages`, { method: "POST", json: { text } });
              setText("");
            });
          }}
        >
          <input
            style={{ flex: 1 }}
            value={text}
            onChange={(e) => setText(e.target.value)}
            placeholder="Reply to the agent… (it keeps working in the same sandbox)"
            disabled={working}
          />
          <button type="submit" className="btn" disabled={working || !text.trim() || busy !== ""}>
            Send
          </button>
        </form>
      )}
      <div className="card" style={{ marginTop: 14 }}>
        <h3>
          Diff
          {t.diffStats && (
            <span className="note">
              {" "}
              · {plural(t.diffStats.files, "file")}, <span className="ok">+{t.diffStats.added}</span>{" "}
              <span className="rd">−{t.diffStats.removed}</span>
            </span>
          )}
        </h3>
        {t.diff ? <Diff text={t.diff} /> : <p className="note">No changes yet.</p>}
        {t.error && <p className="err">{t.error}</p>}
        {t.mrUrl && (
          <p>
            <a href={t.mrUrl} target="_blank" rel="noreferrer">
              Merge request
            </a>
          </p>
        )}
        {!closed && (
          <div className="row" style={{ marginTop: 10 }}>
            <button
              type="button"
              className="btn"
              disabled={t.status !== "ready" || !t.diffStats?.files || busy !== ""}
              onClick={() => act("approve", () => api(`/api/code/tasks/${id}/approve`, { method: "POST" }))}
            >
              {busy === "approve" ? "Pushing…" : "Approve and open merge request"}
            </button>
            <button
              type="button"
              className="btn g"
              disabled={working}
              onClick={() => document.querySelector<HTMLInputElement>("form input")?.focus()}
            >
              Ask for changes
            </button>
            <button
              type="button"
              className="btn g"
              disabled={working || busy !== ""}
              onClick={() => act("discard", () => api(`/api/code/tasks/${id}`, { method: "DELETE" }))}
            >
              Discard
            </button>
          </div>
        )}
        <p className="note" style={{ marginTop: 10 }}>
          Approving pushes only the new branch {t.branch} and opens a merge request into {d.repo.defaultBranch}. Nothing
          is merged from here. The sandbox has no internet unless an admin allows a package mirror.
        </p>
      </div>
    </>
  );
}
