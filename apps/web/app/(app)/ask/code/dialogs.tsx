"use client";
import { useEffect, useState } from "react";
import { api } from "@/lib/client";
import type { Info, Project } from "./workspace";
import s from "./workspace.module.css";

function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  useEffect(() => {
    const k = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", k);
    return () => window.removeEventListener("keydown", k);
  }, [onClose]);
  return (
    // biome-ignore lint/a11y/useKeyWithClickEvents: Escape closes it (above)
    // biome-ignore lint/a11y/noStaticElementInteractions: clicking the backdrop closes the dialog
    <div className={s.dialogBack} onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className={s.dialog} role="dialog" aria-modal="true" aria-label={title}>
        <div className="row" style={{ justifyContent: "space-between", marginBottom: 8 }}>
          <h2 style={{ margin: 0 }}>{title}</h2>
          <button type="button" className={s.icon} onClick={onClose}>
            Close
          </button>
        </div>
        {children}
      </div>
    </div>
  );
}

type Source = "template" | "zip" | "github" | "gitlab" | "public";

/** New project: a template, a zip, or a GitHub/GitLab repository (token, sign-in, or public read-only). */
export function NewProjectDialog({
  info,
  onClose,
  onCreated,
}: {
  info: Info;
  onClose: () => void;
  onCreated: (id: string, pick: boolean) => void;
}) {
  const [src, setSrc] = useState<Source>("template");
  const [tpl, setTpl] = useState(info.templates[1]?.key ?? info.templates[0]?.key ?? "static");
  const [name, setName] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [token, setToken] = useState("");
  const [fullName, setFullName] = useState("");
  const [publicProvider, setPublicProvider] = useState<"github" | "gitlab">("github");
  const [ack, setAck] = useState(false);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const needsAck = info.mode === "saas" && src !== "template";
  const blocked = needsAck && !ack;

  async function create() {
    setErr("");
    setBusy(true);
    try {
      if (src === "template") {
        const r = await api<{ id: string }>("/api/code/projects", {
          method: "POST",
          json: { template: tpl, name: name || undefined },
        });
        onCreated(r.id, false);
      } else if (src === "zip") {
        if (!file) throw new Error("Choose a .zip file");
        const fd = new FormData();
        fd.set("file", file);
        if (name) fd.set("name", name);
        if (ack) fd.set("acknowledged", "1");
        const r = await api<{ id: string }>("/api/code/projects/upload", { method: "POST", body: fd });
        onCreated(r.id, false);
      } else if (src === "public") {
        const r = await api<{ id: string }>("/api/code/projects/connect", {
          method: "POST",
          json: { provider: publicProvider, fullName: fullName.trim(), name: name || undefined, acknowledged: ack },
        });
        onCreated(r.id, false);
      } else {
        const r = await api<{ id: string }>("/api/code/projects/connect", {
          method: "POST",
          json: { provider: src, token: token.trim(), name: name || undefined, acknowledged: ack },
        });
        setToken("");
        onCreated(r.id, true);
      }
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const oauth = src === "github" ? info.oauth.github : src === "gitlab" ? info.oauth.gitlab : false;

  return (
    <Dialog title="New project" onClose={onClose}>
      <div className={s.tabs} role="tablist" aria-label="Start from" style={{ flexWrap: "wrap", marginBottom: 8 }}>
        {(
          [
            ["template", "Template"],
            ["zip", "Upload a zip"],
            ["github", "GitHub"],
            ["gitlab", "GitLab"],
            ["public", "Public repository"],
          ] as [Source, string][]
        ).map(([k, label]) => (
          <button key={k} type="button" role="tab" aria-selected={src === k} onClick={() => setSrc(k)}>
            {label}
          </button>
        ))}
      </div>

      {src === "template" && (
        <div className={s.templates}>
          {info.templates.map((t) => (
            <button
              key={t.key}
              type="button"
              className={s.tpl}
              aria-pressed={tpl === t.key}
              onClick={() => setTpl(t.key)}
            >
              <strong>{t.name}</strong>
              <small>{t.blurb}</small>
            </button>
          ))}
        </div>
      )}
      {src === "zip" && (
        <>
          <label htmlFor="cw-zip">
            Zip file (up to {info.zipLimitMb} MB; node_modules, .git and .venv are skipped)
          </label>
          <input
            id="cw-zip"
            type="file"
            accept=".zip,application/zip"
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
          />
        </>
      )}
      {(src === "github" || src === "gitlab") && (
        <>
          {oauth && (
            <p>
              <a
                className={`btn${blocked ? "" : ""}`}
                aria-disabled={blocked}
                href={
                  blocked
                    ? undefined
                    : `/api/code/oauth/${src}/start?ack=${ack ? 1 : 0}&name=${encodeURIComponent(name)}`
                }
                onClick={(e) => blocked && e.preventDefault()}
              >
                Sign in with {src === "github" ? "GitHub" : "GitLab"}
              </a>{" "}
              <span className="note">
                {src === "github" ? "Install the app on the one repository you want to use." : "Then pick one project."}
              </span>
            </p>
          )}
          <label htmlFor="cw-token">{oauth ? "Or paste a token" : "Access token"}</label>
          <input
            id="cw-token"
            type="password"
            autoComplete="off"
            value={token}
            onChange={(e) => setToken(e.target.value)}
            placeholder={src === "github" ? "github_pat_…" : "glpat-…"}
          />
          <p className="note" style={{ marginTop: 6 }}>
            {src === "github"
              ? "GitHub → Settings → Developer settings → Fine-grained tokens → Generate. Repository access: Only select repositories (pick one). Permissions: Contents read and write, Pull requests read and write. "
              : "GitLab → your project → Settings → Access tokens. Role Developer; scopes api and write_repository. "}
            The token is encrypted, used only by this server to clone, push the working branch and open the pull
            request, and never shown again. Deleting the project deletes it.
          </p>
        </>
      )}
      {src === "public" && (
        <>
          <div className="row">
            <select
              aria-label="Provider"
              value={publicProvider}
              onChange={(e) => setPublicProvider(e.target.value as "github" | "gitlab")}
              style={{ width: 130 }}
            >
              <option value="github">GitHub</option>
              <option value="gitlab">GitLab</option>
            </select>
            <input
              aria-label="Repository"
              value={fullName}
              onChange={(e) => setFullName(e.target.value)}
              placeholder="owner/name"
              style={{ flex: 1 }}
            />
          </div>
          <p className="note" style={{ marginTop: 6 }}>
            Read-only: the agent works on a copy; there is no pull request without a token.
          </p>
        </>
      )}

      <label htmlFor="cw-name">Project name (optional)</label>
      <input id="cw-name" value={name} onChange={(e) => setName(e.target.value)} maxLength={80} />

      {needsAck && info.notice.warning && (
        <div className={s.warn}>
          <p style={{ margin: "0 0 6px" }}>{info.notice.warning}</p>
          <label style={{ display: "flex", gap: 8, alignItems: "center", color: "var(--ink)", margin: 0 }}>
            <input
              type="checkbox"
              checked={ack}
              onChange={(e) => setAck(e.target.checked)}
              style={{ width: "auto", minHeight: 0 }}
            />
            I understand
          </label>
        </div>
      )}
      {err && (
        <p className="note" role="alert" style={{ color: "var(--rd)" }}>
          {err}
        </p>
      )}
      <div className="row" style={{ marginTop: 12 }}>
        <button
          type="button"
          className="btn"
          onClick={create}
          disabled={
            busy ||
            blocked ||
            (src === "zip" && !file) ||
            ((src === "github" || src === "gitlab") && !token.trim()) ||
            (src === "public" && !fullName.includes("/"))
          }
        >
          {busy
            ? "Working…"
            : src === "template"
              ? "Create"
              : src === "zip"
                ? "Upload"
                : src === "public"
                  ? "Clone"
                  : "Connect"}
        </button>
        <span className="note">{info.notice.where}</span>
      </div>
    </Dialog>
  );
}

/** Pick the one repository a connected token will work on. */
export function RepoPicker({
  projectId,
  provider,
  onClose,
  onPicked,
}: {
  projectId: string;
  provider: string;
  onClose: () => void;
  onPicked: () => void;
}) {
  const [repos, setRepos] = useState<{ fullName: string; defaultBranch: string; private: boolean }[] | null>(null);
  const [q, setQ] = useState("");
  const [err, setErr] = useState("");
  useEffect(() => {
    api<{ repos: { fullName: string; defaultBranch: string; private: boolean }[] }>(
      `/api/code/projects/${projectId}/repos`,
    )
      .then((r) => setRepos(r.repos))
      .catch((e) => setErr(e.message));
  }, [projectId]);
  async function pick(fullName: string) {
    try {
      await api(`/api/code/projects/${projectId}/repos`, { method: "POST", json: { fullName } });
      onPicked();
    } catch (e) {
      setErr((e as Error).message);
    }
  }
  const shown = (repos ?? []).filter((r) => r.fullName.toLowerCase().includes(q.toLowerCase()));
  return (
    <Dialog title={`Pick a ${provider === "gitlab" ? "GitLab project" : "GitHub repository"}`} onClose={onClose}>
      <p className="note">
        The agent works on a new branch (inferazo/…) of the one repository you pick. Nothing is pushed until you create
        the pull request; the default branch is never pushed to and nothing is merged.
      </p>
      <input aria-label="Filter" placeholder="Filter" value={q} onChange={(e) => setQ(e.target.value)} />
      <div className={s.repoList} style={{ marginTop: 8 }}>
        {repos === null && !err && <p className={s.empty}>Loading…</p>}
        {repos?.length === 0 && <p className={s.empty}>This token cannot push to any repository.</p>}
        {shown.map((r) => (
          <button key={r.fullName} type="button" onClick={() => pick(r.fullName)}>
            <span>{r.fullName}</span>
            <span className="note">
              {r.private ? "private" : "public"} · {r.defaultBranch}
            </span>
          </button>
        ))}
      </div>
      {err && (
        <p className="note" role="alert" style={{ color: "var(--rd)" }}>
          {err}
        </p>
      )}
    </Dialog>
  );
}

/** Create the pull request: the title and body the agent wrote, editable; creating it is the approval. */
export function PrDialog({
  projectId,
  onClose,
  onDone,
}: {
  projectId: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const [draft, setDraft] = useState<{ title: string; body: string; branch: string; base: string } | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const [url, setUrl] = useState<string | null>(null);
  useEffect(() => {
    api<{ title: string; body: string; branch: string; base: string }>(`/api/code/projects/${projectId}/pr`)
      .then(setDraft)
      .catch((e) => setErr(e.message));
  }, [projectId]);
  async function create() {
    if (!draft) return;
    setBusy(true);
    setErr("");
    try {
      const r = await api<{ url: string }>(`/api/code/projects/${projectId}/pr`, {
        method: "POST",
        json: { title: draft.title, body: draft.body },
      });
      setUrl(r.url);
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <Dialog title="Create pull request" onClose={url ? onDone : onClose}>
      {url ? (
        <>
          <p>
            Opened:{" "}
            <a href={url} target="_blank" rel="noreferrer">
              {url}
            </a>
          </p>
          <p className="note">Nothing was merged. Review and merge it on the provider.</p>
          <button type="button" className="btn" onClick={onDone}>
            Done
          </button>
        </>
      ) : draft ? (
        <>
          <p className="note">
            Commits every change, pushes the branch <code>{draft.branch}</code> (new, never forced) and opens a pull
            request into <code>{draft.base}</code>. It is not merged.
          </p>
          <label htmlFor="pr-title">Title</label>
          <input
            id="pr-title"
            value={draft.title}
            onChange={(e) => setDraft({ ...draft, title: e.target.value })}
            maxLength={200}
          />
          <label htmlFor="pr-body">Description</label>
          <textarea
            id="pr-body"
            value={draft.body}
            onChange={(e) => setDraft({ ...draft, body: e.target.value })}
            rows={10}
          />
          {err && (
            <p className="note" role="alert" style={{ color: "var(--rd)" }}>
              {err}
            </p>
          )}
          <div className="row" style={{ marginTop: 10 }}>
            <button type="button" className="btn" onClick={create} disabled={busy || !draft.title.trim()}>
              {busy ? "Pushing…" : "Approve and create"}
            </button>
            <button type="button" className="btn g" onClick={onClose}>
              Cancel
            </button>
          </div>
        </>
      ) : (
        <p className="note">{err || "Loading…"}</p>
      )}
    </Dialog>
  );
}

/** The preview's dev server: command, port, and whether it takes the base path. */
export function PreviewSettingsDialog({
  project,
  onClose,
  onSaved,
}: {
  project: Project;
  onClose: () => void;
  onSaved: () => void;
}) {
  const [command, setCommand] = useState(project.dev?.command ?? "");
  const [port, setPort] = useState(String(project.dev?.port ?? 5173));
  const [strip, setStrip] = useState(!!project.dev?.stripBase);
  const [err, setErr] = useState("");
  async function save() {
    try {
      await api(`/api/code/projects/${project.id}`, {
        method: "PATCH",
        json: { dev: command.trim() ? { command: command.trim(), port: Number(port), stripBase: strip } : null },
      });
      await api(`/api/code/projects/${project.id}/preview`, { method: "POST" }).catch(() => {});
      onSaved();
    } catch (e) {
      setErr((e as Error).message);
    }
  }
  return (
    <Dialog title="Preview settings" onClose={onClose}>
      <p className="note">
        The command starts the project's dev server inside the sandbox. It must listen on 127.0.0.1 and the port below.
        $IZ_BASE is the preview's base path and $IZ_PORT the port.
      </p>
      <label htmlFor="dev-cmd">Command</label>
      <input
        id="dev-cmd"
        value={command}
        onChange={(e) => setCommand(e.target.value)}
        placeholder='exec npm run dev -- --port "$IZ_PORT"'
      />
      <label htmlFor="dev-port">Port</label>
      <input
        id="dev-port"
        value={port}
        onChange={(e) => setPort(e.target.value)}
        inputMode="numeric"
        style={{ width: 140 }}
      />
      <label style={{ display: "flex", gap: 8, alignItems: "center", color: "var(--ink)" }}>
        <input
          type="checkbox"
          checked={strip}
          onChange={(e) => setStrip(e.target.checked)}
          style={{ width: "auto", minHeight: 0 }}
        />
        The server cannot take a base path (strip it before forwarding)
      </label>
      {err && (
        <p className="note" role="alert" style={{ color: "var(--rd)" }}>
          {err}
        </p>
      )}
      <div className="row" style={{ marginTop: 10 }}>
        <button type="button" className="btn" onClick={save}>
          Save and restart the preview
        </button>
      </div>
    </Dialog>
  );
}
