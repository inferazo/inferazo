"use client";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api, fmtDate } from "@/lib/client";
import { whereItRuns } from "@/lib/privacy";
import { OnYourServer } from "../../on-your-server";

const PROVIDERS = [
  {
    id: "github",
    name: "GitHub",
    help: "A fine-grained personal access token or GitHub App token limited to the chosen repositories, with Contents and Pull requests read + write. No admin or secrets permissions.",
  },
  {
    id: "gitlab",
    name: "GitLab (gitlab.com or self-managed)",
    help: "A project access token with the Developer role and the api + write_repository scopes. For self-managed GitLab, give its API address (https://gitlab.office.example/api/v4).",
  },
  {
    id: "gitea",
    name: "Office git server (Gitea)",
    help: "A Gitea access token with repository read + write; its API address is https://git.office.example/api/v1. The code stays on your office's git server.",
  },
  {
    id: "git",
    name: "Any git server over HTTPS",
    help: "Branch push only: the agent's branch is pushed and a person opens the merge request in their own tool.",
  },
];

/** Coding settings (S.coderepos): repositories with scoped tokens, the agent, the model, sandbox internet. */
export default function CodeSettings() {
  const [s, setS] = useState<any>(null);
  const [repos, setRepos] = useState<any[]>([]);
  const [f, setF] = useState({ provider: "github", fullName: "", token: "", apiBase: "", cloneUrl: "" });
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const [st, r] = await Promise.all([api("/api/code/settings"), api("/api/code/repos")]);
    setS(st);
    setRepos(r.repos);
  }, []);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [load]);

  async function run(fn: () => Promise<unknown>, done: string) {
    setErr("");
    setMsg("");
    setBusy(true);
    try {
      await fn();
      await load();
      setMsg(done);
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy(false);
  }

  if (!s) return <p className="note">{err || "Loading…"}</p>;
  const prov = PROVIDERS.find((p) => p.id === f.provider);
  const save = (patch: Record<string, unknown>) =>
    run(() => api("/api/code/settings", { method: "PUT", json: patch }), "Saved");
  return (
    <>
      <h1>Coding settings</h1>
      <p className="note">Admins only. Which repositories the agent can work on, and how.</p>
      {!s.runsHere && (
        <OnYourServer
          what="Connect your repositories here; tasks run in sandboxes on your own server."
          why="app.inferazo.com does not run coding sandboxes, so tasks can't start here."
        />
      )}
      {err && <p className="err">{err}</p>}
      {msg && <p className="ok">{msg}</p>}

      <h2>Repositories</h2>
      <table>
        <thead>
          <tr>
            <th>Repository</th>
            <th>Where</th>
            <th>Default branch</th>
            <th>Token</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {repos.length === 0 && (
            <tr>
              <td colSpan={5} className="note">
                None connected yet.
              </td>
            </tr>
          )}
          {repos.map((r) => (
            <tr key={r.id}>
              <td>{r.fullName}</td>
              <td>
                {PROVIDERS.find((p) => p.id === r.provider)?.name ?? r.provider}
                <div className="note">{r.cloneUrl}</div>
              </td>
              <td>{r.defaultBranch}</td>
              <td className="note">
                {r.hasToken ? `stored encrypted (${r.tokenHint})` : "none"} · {fmtDate(r.createdAt)}
              </td>
              <td>
                <button
                  type="button"
                  className="btn g small"
                  disabled={busy}
                  onClick={() => run(() => api(`/api/code/repos/${r.id}`, { method: "DELETE" }), "Disconnected")}
                >
                  Disconnect
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>

      <form
        className={`card${s.runsHere ? "" : " off-here"}`}
        style={{ marginTop: 14, ...(s.runsHere ? {} : { opacity: 0.55 }) }}
        onSubmit={(e) => {
          e.preventDefault();
          run(async () => {
            await api("/api/code/repos", { method: "POST", json: f });
            setF({ ...f, fullName: "", token: "", cloneUrl: "" });
          }, "Connected: the server reached the repository with this token");
        }}
      >
        <h3>Connect a repository</h3>
        {!s.runsHere && (
          <p className="note am">Runs on your own server: repositories can't be connected on app.inferazo.com.</p>
        )}
        <fieldset disabled={!s.runsHere} style={{ border: 0, padding: 0, margin: 0 }}>
          <div className="opts">
            {PROVIDERS.map((p) => (
              <button
                key={p.id}
                type="button"
                className="opt"
                aria-pressed={f.provider === p.id}
                onClick={() => setF({ ...f, provider: p.id })}
              >
                {p.name}
              </button>
            ))}
          </div>
          <p className="note">{prov?.help}</p>
          <label className="lbl" htmlFor="fn">
            Repository (owner/name)
          </label>
          <input
            id="fn"
            name="fullName"
            value={f.fullName}
            onChange={(e) => setF({ ...f, fullName: e.target.value })}
            placeholder="harborlegal/client-portal"
          />
          {(f.provider === "gitlab" || f.provider === "gitea") && (
            <>
              <label className="lbl" htmlFor="api">
                API address {f.provider === "gitlab" ? "(leave empty for gitlab.com)" : ""}
              </label>
              <input
                id="api"
                name="apiBase"
                value={f.apiBase}
                onChange={(e) => setF({ ...f, apiBase: e.target.value })}
                placeholder={f.provider === "gitea" ? "https://git.office.example/api/v1" : "https://gitlab.com/api/v4"}
              />
            </>
          )}
          <label className="lbl" htmlFor="clone">
            Clone address {f.provider === "github" || f.provider === "gitlab" ? "(optional)" : ""}
          </label>
          <input
            id="clone"
            name="cloneUrl"
            value={f.cloneUrl}
            onChange={(e) => setF({ ...f, cloneUrl: e.target.value })}
            placeholder="https://…/owner/name.git"
          />
          <label className="lbl" htmlFor="tok">
            Scoped token
          </label>
          <input
            id="tok"
            name="token"
            type="password"
            autoComplete="off"
            value={f.token}
            onChange={(e) => setF({ ...f, token: e.target.value })}
          />
          <p className="note">
            Stored encrypted on the server and used only by the server to clone, push the agent's branch and open the
            merge request. The agent never sees it.
          </p>
          <button type="submit" className="btn" disabled={busy || !f.fullName.trim()}>
            {busy ? "Checking…" : "Connect and test"}
          </button>
        </fieldset>
      </form>

      <h2>Agent</h2>
      <div className={`opts${s.runsHere ? "" : " off-here"}`}>
        {s.agents.map((a: any) => (
          <button
            key={a.id}
            type="button"
            className="opt"
            aria-pressed={s.config.agent === a.id}
            disabled={!a.installed || !s.runsHere}
            title={a.note}
          >
            {a.name}
            {!a.installed && " · not installed"}
          </button>
        ))}
      </div>
      <p className="note">{s.agents[0].note}</p>

      <h2>Model</h2>
      <div className="opts">
        {s.models.length === 0 && (
          <span className="note">
            No model sources yet. Add one in <Link href="/settings/models">Model sources</Link>.
          </span>
        )}
        {s.models.map((m: any) => {
          const on = (s.config.sourceId ?? null) === m.sourceId && (s.config.model ?? s.model?.model) === m.model;
          return (
            <button
              key={`${m.sourceId}:${m.model}`}
              type="button"
              className="opt"
              aria-pressed={on}
              disabled={busy}
              onClick={() => save({ sourceId: m.sourceId, model: m.model })}
            >
              {m.model} ({m.sourceName}){m.cloud && s.mode === "onprem" ? " · cloud" : ""}
            </button>
          );
        })}
      </div>
      <p className="note">
        {s.mode === "saas"
          ? `${whereItRuns("saas", "code", { model: s.model?.model })} Counted against your plan's AI allowance.`
          : "Picking an OpenRouter model allows OpenRouter for coding only; the code in the prompt then goes to OpenRouter and the model's provider."}
      </p>

      <h2>Sandbox internet</h2>
      {!s.runsHere && <p className="note am">Runs on your own server: app.inferazo.com has no coding sandboxes.</p>}
      <div className={`opts${s.runsHere ? "" : " off-here"}`}>
        <button
          type="button"
          className="opt"
          aria-pressed={s.config.internet === "none"}
          disabled={busy || !s.runsHere}
          onClick={() => save({ internet: "none" })}
        >
          None
        </button>
        <button
          type="button"
          className="opt"
          aria-pressed={s.config.internet === "mirror"}
          disabled={busy || !s.mirrorAvailable || !s.runsHere}
          title={s.mirrorAvailable ? "" : "Needs a package mirror on the server (CODING_MIRROR_NETWORK)"}
          onClick={() => save({ internet: "mirror" })}
        >
          Package mirror only, after approval
        </button>
      </div>
      <p className="note" style={{ marginTop: 12 }}>
        The agent clones into its sandbox on {s.runsHere && s.mode === "saas" ? "the hosted server" : "your server"}.
        With GitHub or GitLab the code itself still lives with them, as it already does. The agent can only push a new
        branch and open a merge request: never to main, never merges, and its token can't change settings or secrets.
      </p>
    </>
  );
}
