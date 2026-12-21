"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { api, fmtDate } from "@/lib/client";
import { StatusPill } from "./shared";

interface Repo {
  id: string;
  fullName: string;
  provider: string;
  defaultBranch: string;
}
interface Task {
  id: string;
  title: string;
  repo: string;
  status: string;
  mrUrl: string | null;
  updatedAt: string;
}

/**
 * Repo tasks (onprem): a coding agent works on a connected repository in a sandbox and returns a diff. Shown under
 * the coding chat in Ask → Code; /code redirects there.
 */
export function RepoTasks() {
  const router = useRouter();
  const [s, setS] = useState<any>(null);
  const [repos, setRepos] = useState<Repo[]>([]);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [admin, setAdmin] = useState(false);
  const [repoId, setRepoId] = useState("");
  const [prompt, setPrompt] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const [st, r, t, me] = await Promise.all([
      api("/api/code/settings"),
      api("/api/code/repos"),
      api("/api/code/tasks"),
      api("/api/me"),
    ]);
    setS(st);
    setRepos(r.repos);
    setTasks(t.tasks);
    setAdmin(me.role === "owner" || me.role === "admin");
    setRepoId((cur) => cur || r.repos[0]?.id || "");
  }, []);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
    const t = setInterval(() => load().catch(() => {}), 5000);
    return () => clearInterval(t);
  }, [load]);

  async function start(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr("");
    try {
      const r = await api("/api/code/tasks", { method: "POST", json: { repoId, prompt } });
      router.push(`/code/tasks/${r.id}`);
    } catch (x) {
      setErr((x as Error).message);
      setBusy(false);
    }
  }

  if (!s) return <p className="note">{err || "Loading…"}</p>;
  return (
    <>
      <h2>Repository tasks</h2>
      <p className="note">
        Give a coding agent a task on one of your repositories. It works in its own locked container on the server's
        model and hands back the changes for a person to approve. It can only push a new branch and open a merge
        request.
      </p>
      {err && <p className="err">{err}</p>}
      <form className="card" onSubmit={start} style={{ marginTop: 12 }}>
        <h3>New task</h3>
        {repos.length === 0 ? (
          <p className="note">
            No repositories are connected yet.{" "}
            {admin ? <Link href="/code/settings">Connect one in Coding settings</Link> : "Ask an admin to connect one."}
          </p>
        ) : (
          <>
            <label className="lbl" htmlFor="repo">
              Repository
            </label>
            <select id="repo" value={repoId} onChange={(e) => setRepoId(e.target.value)}>
              {repos.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.fullName} ({r.defaultBranch}) · {r.provider}
                </option>
              ))}
            </select>
            <label className="lbl" htmlFor="what">
              What should it do?
            </label>
            <textarea
              id="what"
              rows={4}
              value={prompt}
              onChange={(e) => setPrompt(e.target.value)}
              placeholder="The intake form accepts phone numbers with letters. Add validation and a test."
            />
            <div className="row" style={{ marginTop: 10 }}>
              <button type="submit" className="btn" disabled={busy || !prompt.trim() || !s.runsHere}>
                {busy ? "Starting…" : "Start"}
              </button>
            </div>
          </>
        )}
        <p className="note" style={{ marginTop: 8 }}>
          {s.model ? `Model: ${s.model.model}, from ${s.model.sourceName}. ` : ""}Internet inside the container:{" "}
          {s.config.internet === "mirror" ? "package downloads only, after approval" : "none"} (set by your admin).
        </p>
      </form>

      <h3>{admin ? "Tasks" : "Your tasks"}</h3>
      <div className="tablewrap">
        <table>
          <thead>
            <tr>
              <th>Task</th>
              <th>Repository</th>
              <th>Status</th>
              <th>Updated</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {tasks.length === 0 && (
              <tr>
                <td colSpan={5} className="note">
                  No tasks yet.
                </td>
              </tr>
            )}
            {tasks.map((t) => (
              <tr key={t.id}>
                <td>{t.title}</td>
                <td>{t.repo}</td>
                <td>
                  <StatusPill s={t.status} />
                  {t.mrUrl && (
                    <div className="note">
                      <a href={t.mrUrl} target="_blank" rel="noreferrer">
                        merge request
                      </a>
                    </div>
                  )}
                </td>
                <td className="note">{fmtDate(t.updatedAt)}</td>
                <td>
                  <Link className="btn g small" href={`/code/tasks/${t.id}`}>
                    Open
                  </Link>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {admin && (
        <p className="note" style={{ marginTop: 12 }}>
          Admins connect repositories and choose the model in <Link href="/code/settings">Coding settings</Link>.
        </p>
      )}
    </>
  );
}
