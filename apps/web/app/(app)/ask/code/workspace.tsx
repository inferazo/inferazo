"use client";
import { TerminalView } from "@inferazo/terminal/react";
import { useRouter, useSearchParams } from "next/navigation";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AnswerMarkdown } from "@/lib/answer-markdown";
import { api, fmtDate } from "@/lib/client";
import { askConfirm } from "@/lib/in-page-dialog";
import { NewProjectDialog, PrDialog, PreviewSettingsDialog, RepoPicker } from "./dialogs";
import { CodeEditor } from "./editor";
import s from "./workspace.module.css";

/**
 * Ask → Code workspace. Left: projects and the task chat (the agent's steps stream in as it works). Middle: the
 * project's files and an editor that follows the agent's edits. Right: the running preview, the changes (accept or
 * revert per file; create the pull request), and the terminal log. Phones: one column with a tab per area.
 */
export interface Info {
  enabled: boolean;
  mode: "saas" | "onprem";
  model: string | null;
  notice: { warning: string | null; where: string };
  templates: { key: string; name: string; blurb: string }[];
  oauth: { github: boolean; gitlab: boolean };
  zipLimitMb: number;
  terminal: "shell" | "log";
  idleMinutes: number;
  deleteLimit: number;
}

export interface Project {
  id: string;
  name: string;
  source: "template" | "zip" | "repo";
  template: string | null;
  status: string;
  error: string | null;
  provider: string | null;
  repoFullName: string | null;
  defaultBranch: string | null;
  branch: string | null;
  gitLogin: string | null;
  dev: { command: string; port: number; stripBase?: boolean } | null;
  prUrl: string | null;
  hasToken: boolean;
  readOnly: boolean;
  running?: boolean;
  updatedAt: string;
}

interface Msg {
  id: string;
  role: "user" | "agent" | "system";
  content: string;
  taskId: string | null;
  author: string | null;
  createdAt?: string;
}
interface Step {
  id: string;
  taskId: string;
  seq: number;
  tool: string;
  summary: string;
  path: string | null;
  input: string | null;
  output: string | null;
  failed: number | boolean;
  state?: "running" | "done";
}
interface Task {
  id: string;
  title: string;
  status: string;
  costUsd: number;
  steps: number;
  diffStats: { files: number; added: number; removed: number } | null;
  createdAt: string;
  finishedAt: string | null;
  error: string | null;
}
interface Approval {
  id: string;
  kind: string;
  status: string;
  detail: Record<string, unknown>;
  taskId: string | null;
}
interface Detail {
  project: Project;
  tasks: Task[];
  messages: Msg[];
  steps: Step[];
  approvals: Approval[];
  sandbox: { running: boolean; previewUrl: string | null; task: string | null };
}
interface FileEntry {
  path: string;
  dir: boolean;
  size: number;
}
interface Change {
  path: string;
  status: "A" | "M" | "D";
  added: number;
  removed: number;
  binary: boolean;
  diff: string;
}

type Area = "chat" | "files" | "preview" | "changes" | "terminal";
type RightTab = "preview" | "changes" | "terminal";

const NO_HMR = new Set(["fastapi"]);

export function Workspace({ info }: { info: Info }) {
  const router = useRouter();
  const search = useSearchParams();
  const [projects, setProjects] = useState<Project[]>([]);
  const [pid, setPid] = useState<string | null>(search.get("project"));
  const [d, setD] = useState<Detail | null>(null);
  const [err, setErr] = useState("");
  const [creating, setCreating] = useState(false);
  const [picking, setPicking] = useState(search.get("pick") === "1");
  const [area, setArea] = useState<Area>("chat");
  const [right, setRight] = useState<RightTab>("preview");
  const [files, setFiles] = useState<FileEntry[]>([]);
  const [open, setOpen] = useState<{ path: string; text: string; saved: string; binary: boolean } | null>(null);
  const [outside, setOutside] = useState<string | null>(null);
  const [flash, setFlash] = useState<Record<string, number>>({});
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [changes, setChanges] = useState<{ files: Change[]; base: string } | null>(null);
  const [term, setTerm] = useState({ dev: "", setup: "", commands: "", agent: "" });
  const [live, setLive] = useState<{
    taskId: string;
    thinking: string;
    draft: string;
    cost: number;
    calls: number;
  } | null>(null);
  const [prompt, setPrompt] = useState("");
  const [busy, setBusy] = useState("");
  const [previewPath, setPreviewPath] = useState("");
  const [frameKey, setFrameKey] = useState(0);
  const [prOpen, setPrOpen] = useState(false);
  const [devOpen, setDevOpen] = useState(false);
  const openRef = useRef(open);
  openRef.current = open;
  const chatEnd = useRef<HTMLDivElement>(null);
  const reloadTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const loadProjects = useCallback(async () => {
    const r = await api<{ projects: Project[] }>("/api/code/projects");
    setProjects(r.projects);
    return r.projects;
  }, []);

  const loadDetail = useCallback(async (id: string) => {
    const r = await api<Detail>(`/api/code/projects/${id}`);
    setD(r);
    return r;
  }, []);

  const loadFiles = useCallback(async (id: string) => {
    const r = await api<{ files: FileEntry[] }>(`/api/code/projects/${id}/files`);
    setFiles(r.files);
  }, []);

  const loadChanges = useCallback(async (id: string) => {
    const r = await api<{ files: Change[]; base: string }>(`/api/code/projects/${id}/changes`);
    setChanges(r);
  }, []);

  const loadTerm = useCallback(async (id: string) => {
    const r = await api<{ dev: string; setup: string; commands: string }>(`/api/code/projects/${id}/terminal`);
    setTerm((t) => ({ ...t, ...r }));
  }, []);

  const openFile = useCallback(
    async (path: string) => {
      if (!pid) return;
      const r = await api<{ path: string; content: string | null; binary: boolean }>(
        `/api/code/projects/${pid}/file?path=${encodeURIComponent(path)}`,
      );
      setOpen({ path, text: r.content ?? "", saved: r.content ?? "", binary: r.binary });
      setOutside(null);
    },
    [pid],
  );

  useEffect(() => {
    loadProjects()
      .then((list) => {
        if (!pid && list[0]) setPid(list[0].id);
        if (!list.length) setCreating(true);
      })
      .catch((e) => setErr(e.message));
  }, [loadProjects, pid]);

  // Open a project: details, files, start its sandbox, follow its events.
  // biome-ignore lint/correctness/useExhaustiveDependencies: onEvent reads state through setters
  useEffect(() => {
    if (!pid) return;
    let gone = false;
    setD(null);
    setOpen(null);
    setChanges(null);
    setLive(null);
    setTerm({ dev: "", setup: "", commands: "", agent: "" });
    setPreviewPath("");
    const url = new URL(window.location.href);
    if (url.searchParams.get("project") !== pid) {
      url.searchParams.set("project", pid);
      url.searchParams.delete("pick");
      router.replace(`${url.pathname}?${url.searchParams}`, { scroll: false });
    }
    (async () => {
      try {
        const det = await loadDetail(pid);
        if (gone) return;
        if (det.project.status === "connecting") setPicking(true);
        if (det.project.status !== "ready") return;
        await loadFiles(pid);
        void loadChanges(pid).catch(() => {});
        void loadTerm(pid).catch(() => {});
        if (!det.sandbox.running) {
          setBusy("Starting the sandbox…");
          const sb = await api<Detail["sandbox"]>(`/api/code/projects/${pid}/open`, { method: "POST" });
          if (!gone) setD((x) => (x ? { ...x, sandbox: sb } : x));
        }
      } catch (e) {
        if (!gone) setErr((e as Error).message);
      } finally {
        if (!gone) setBusy("");
      }
    })();
    const es = new EventSource(`/api/code/projects/${pid}/stream`);
    es.onmessage = (m) => {
      let e: Record<string, any>;
      try {
        e = JSON.parse(m.data);
      } catch {
        return;
      }
      onEvent(pid, e);
    };
    return () => {
      gone = true;
      es.close();
    };
  }, [pid, loadDetail, loadFiles, loadChanges, loadTerm, router]);

  const scheduleReload = useCallback((ms: number) => {
    if (reloadTimer.current) clearTimeout(reloadTimer.current);
    reloadTimer.current = setTimeout(() => setFrameKey((k) => k + 1), ms);
  }, []);

  function onEvent(id: string, e: Record<string, any>) {
    switch (e.type) {
      case "message":
        setD((x) =>
          x && !x.messages.some((m) => m.id === e.id)
            ? {
                ...x,
                messages: [
                  ...x.messages,
                  {
                    id: e.id,
                    role: e.role,
                    content: e.content,
                    taskId: e.taskId,
                    author: e.author,
                    createdAt: new Date().toISOString(),
                  },
                ],
              }
            : x,
        );
        break;
      case "step":
        setD((x) => {
          if (!x) return x;
          const i = x.steps.findIndex((st) => st.id === e.id);
          const st: Step = {
            ...(i >= 0 ? x.steps[i] : { seq: e.seq ?? x.steps.length + 1, input: null, output: null, failed: 0 }),
            id: e.id,
            taskId: e.taskId,
            tool: e.tool,
            summary: e.summary,
            path: e.path ?? null,
            ...(e.input !== undefined ? { input: e.input } : {}),
            ...(e.output !== undefined ? { output: e.output } : {}),
            failed: e.failed ? 1 : 0,
            state: e.state,
          } as Step;
          const steps = i >= 0 ? x.steps.map((o, j) => (j === i ? st : o)) : [...x.steps, st];
          return { ...x, steps };
        });
        break;
      case "thinking":
        setLive((l) => ({
          taskId: e.taskId,
          thinking: e.text,
          draft: l && l.taskId === e.taskId ? l.draft : "",
          cost: l?.cost ?? 0,
          calls: l?.calls ?? 0,
        }));
        break;
      case "draft":
        setLive((l) => ({
          taskId: e.taskId,
          thinking: l?.thinking ?? "",
          draft: e.text,
          cost: l?.cost ?? 0,
          calls: l?.calls ?? 0,
        }));
        break;
      case "usage":
        setLive((l) => ({
          taskId: e.taskId,
          thinking: l?.thinking ?? "",
          draft: l?.draft ?? "",
          cost: e.costUsd,
          calls: e.calls,
        }));
        break;
      case "task":
        if (e.status === "running") {
          setD((x) => (x ? { ...x, sandbox: { ...x.sandbox, task: e.id } } : x));
          setLive({ taskId: e.id, thinking: "Starting…", draft: "", cost: 0, calls: 0 });
        } else {
          setLive(null);
          void loadDetail(id).catch(() => {});
          void loadChanges(id).catch(() => {});
          scheduleReload(600);
        }
        break;
      case "file": {
        setFlash((f) => ({ ...f, [e.path]: Date.now() }));
        const o = openRef.current;
        if (o && o.path === e.path && e.by === "agent") {
          if (o.text === o.saved) void openFile(e.path);
          else setOutside(e.path);
        }
        void loadFiles(id).catch(() => {});
        if (NO_HMR.has(d?.project.template ?? "")) scheduleReload(1500);
        break;
      }
      case "files":
        void loadFiles(id).catch(() => {});
        break;
      case "changes":
        void loadChanges(id).catch(() => {});
        break;
      case "approval":
        setD((x) => {
          if (!x) return x;
          const i = x.approvals.findIndex((a) => a.id === e.id);
          const a: Approval = {
            ...(i >= 0 ? x.approvals[i] : { taskId: null }),
            id: e.id,
            kind: e.kind,
            status: e.status,
            detail: e.detail ?? x.approvals[i]?.detail ?? {},
          } as Approval;
          return { ...x, approvals: i >= 0 ? x.approvals.map((o, j) => (j === i ? a : o)) : [a, ...x.approvals] };
        });
        break;
      case "sandbox":
        if (e.state === "stopped")
          setD((x) => (x ? { ...x, sandbox: { running: false, previewUrl: null, task: null } } : x));
        if (e.state === "running")
          setD((x) => (x ? { ...x, sandbox: { ...x.sandbox, running: true, previewUrl: e.previewUrl } } : x));
        break;
      case "preview":
        scheduleReload(2500);
        break;
      case "setup":
        if (e.state === "running") setBusy("Installing the project's dependencies…");
        else {
          setBusy("");
          void loadTerm(id).catch(() => {});
        }
        break;
      case "terminal":
        setTerm((t) => {
          const k = e.source === "setup" ? "setup" : e.source === "command" ? "commands" : "agent";
          return { ...t, [k]: (t[k as keyof typeof t] + e.text).slice(-60_000) };
        });
        break;
      case "project":
        void loadDetail(id).then((det) => {
          if (det.project.status === "ready") {
            void loadFiles(id);
            void api(`/api/code/projects/${id}/open`, { method: "POST" })
              .then(() => loadDetail(id))
              .catch((x) => setErr(x.message));
          }
        });
        void loadProjects();
        break;
    }
  }

  // biome-ignore lint/correctness/useExhaustiveDependencies: scroll on new chat content
  useEffect(() => {
    chatEnd.current?.scrollIntoView({ block: "end" });
  }, [d?.messages.length, d?.steps.length, live?.thinking]);

  const running = !!d?.sandbox.task || !!live;
  const project = d?.project ?? null;

  async function send() {
    if (!pid || !prompt.trim()) return;
    setErr("");
    try {
      await api(`/api/code/projects/${pid}/tasks`, { method: "POST", json: { prompt } });
      setPrompt("");
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  async function stop() {
    if (!pid) return;
    await api(`/api/code/projects/${pid}/stop`, { method: "POST" }).catch((e) => setErr(e.message));
  }

  async function save() {
    if (!pid || !open || open.binary) return;
    try {
      await api(`/api/code/projects/${pid}/file`, { method: "PUT", json: { path: open.path, content: open.text } });
      setOpen({ ...open, saved: open.text });
      setOutside(null);
      void loadChanges(pid);
      if (NO_HMR.has(project?.template ?? "")) scheduleReload(1500);
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  async function decide(a: Approval, decision: "approve" | "decline") {
    if (!pid) return;
    try {
      await api(`/api/code/projects/${pid}/approvals/${a.id}`, { method: "POST", json: { decision } });
      setD((x) =>
        x
          ? {
              ...x,
              approvals: x.approvals.map((o) =>
                o.id === a.id ? { ...o, status: decision === "approve" ? "approved" : "declined" } : o,
              ),
            }
          : x,
      );
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  async function changeAction(action: "accept" | "revert", paths: string[]) {
    if (!pid || !paths.length) return;
    if (
      action === "revert" &&
      !(await askConfirm({
        message: `Revert ${paths.length === 1 ? paths[0] : `${paths.length} files`} to the base? Your and the agent's changes to ${paths.length === 1 ? "it" : "them"} are lost.`,
        confirmLabel: "Revert",
        danger: true,
      }))
    )
      return;
    try {
      const r = await api<{ files: Change[]; base: string }>(`/api/code/projects/${pid}/changes`, {
        method: "POST",
        json: { action, paths },
      });
      setChanges(r);
      if (open && paths.includes(open.path)) void openFile(open.path);
      void loadFiles(pid);
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  async function removeProject() {
    if (
      !project ||
      !(await askConfirm({
        message: `Delete ${project.name}? Its files, sandbox, history${project.hasToken ? " and repository token" : ""} are deleted. Nothing is deleted on GitHub or GitLab.`,
        confirmLabel: "Delete",
        danger: true,
      }))
    )
      return;
    await api(`/api/code/projects/${project.id}`, { method: "DELETE" }).catch((e) => setErr(e.message));
    const list = await loadProjects();
    setPid(list[0]?.id ?? null);
    if (!list.length) setCreating(true);
  }

  async function startStop() {
    if (!pid) return;
    if (d?.sandbox.running)
      await api(`/api/code/projects/${pid}/close`, { method: "POST" }).catch((e) => setErr(e.message));
    else {
      setBusy("Starting the sandbox…");
      const sb = await api<Detail["sandbox"]>(`/api/code/projects/${pid}/open`, { method: "POST" }).catch((e) => {
        setErr(e.message);
        return null;
      });
      setBusy("");
      if (sb) setD((x) => (x ? { ...x, sandbox: sb } : x));
    }
  }

  async function runCmd(c: string) {
    if (!pid || !c.trim()) return;
    await api(`/api/code/projects/${pid}/terminal`, { method: "POST", json: { command: c } }).catch((e) =>
      setErr(e.message),
    );
  }

  const timeline = useMemo(() => buildTimeline(d), [d]);
  const pending = d?.approvals.filter((a) => a.status === "pending") ?? [];
  const lastTask = d?.tasks[0];
  const previewSrc = d?.sandbox.previewUrl ? `${d.sandbox.previewUrl}${previewPath.replace(/^\/+/, "")}` : null;
  const isolated = !!previewSrc && /^https?:/.test(previewSrc);

  const col = (a: Area | Area[]) => `${s.col} ${(Array.isArray(a) ? a : [a]).includes(area) ? s.show : ""}`;

  return (
    <div>
      {err && (
        <p className="note" role="alert" style={{ color: "var(--rd)" }}>
          {err}{" "}
          <button type="button" className={s.icon} onClick={() => setErr("")}>
            Dismiss
          </button>
        </p>
      )}
      <div className={`${s.ws} code-workspace`}>
        <div className={s.mobileTabs} role="tablist" aria-label="Workspace">
          {(["chat", "files", "preview", "changes", "terminal"] as Area[]).map((a) => (
            <button
              key={a}
              type="button"
              role="tab"
              aria-selected={area === a}
              onClick={() => {
                setArea(a);
                if (a === "preview" || a === "changes" || a === "terminal") setRight(a);
              }}
            >
              {a === "chat"
                ? "Chat"
                : a === "files"
                  ? "Files"
                  : a === "preview"
                    ? "Preview"
                    : a === "changes"
                      ? `Changes${changes?.files.length ? ` (${changes.files.length})` : ""}`
                      : "Terminal"}
            </button>
          ))}
        </div>

        {/* ------------------------------------------------------------------ left: projects + chat */}
        <section className={col("chat")} aria-label="Projects and task chat">
          <div className={s.bar}>
            <select
              aria-label="Project"
              className={s.grow}
              value={pid ?? ""}
              onChange={(e) => {
                setPid(e.target.value || null);
                setPicking(false);
              }}
            >
              {!projects.length && <option value="">No projects yet</option>}
              {projects.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                  {p.status !== "ready" ? ` (${p.status})` : ""}
                </option>
              ))}
            </select>
            <button type="button" className={s.icon} onClick={() => setCreating(true)}>
              New
            </button>
            {project && (
              <button type="button" className={`${s.icon} ${s.danger}`} onClick={removeProject} title="Delete project">
                Delete
              </button>
            )}
          </div>
          {project && (
            <div className={s.bar} style={{ minHeight: 34, background: "transparent" }}>
              <span className={`${s.small} ${s.grow}`}>
                {project.source === "repo"
                  ? `${project.repoFullName ?? "Repository"} · ${project.readOnly ? "read-only" : `branch ${project.branch}`}`
                  : project.source === "zip"
                    ? "Uploaded project"
                    : `Template: ${info.templates.find((t) => t.key === project.template)?.name ?? project.template}`}
              </span>
              <span className={s.small}>{d?.sandbox.running ? "Sandbox running" : "Sandbox stopped"}</span>
              <button
                type="button"
                className={s.icon}
                onClick={startStop}
                disabled={!!d?.sandbox.task || project.status !== "ready"}
              >
                {d?.sandbox.running ? "Stop sandbox" : "Start"}
              </button>
            </div>
          )}
          <div className={s.chat} aria-live="polite">
            {!project && (
              <p className={s.empty}>Create a project to start: a template, a zip, or a GitHub/GitLab repository.</p>
            )}
            {project?.status === "creating" && <p className={s.system}>Setting up the project…</p>}
            {project?.status === "failed" && (
              <p className={s.system} style={{ color: "var(--rd)" }}>
                {project.error}
              </p>
            )}
            {timeline.map((item) =>
              item.kind === "msg" ? (
                <div
                  key={item.m.id}
                  className={`${s.msg} ${item.m.role === "user" ? s.user : item.m.role === "agent" ? s.agent : s.system}`}
                >
                  {item.m.role === "agent" ? <AnswerMarkdown text={item.m.content} /> : item.m.content}
                </div>
              ) : (
                <div key={`st-${item.taskId}`} className={s.steps}>
                  {item.steps.map((st) => (
                    <details key={st.id} className={s.step}>
                      <summary>
                        <span
                          className={`${s.dot} ${st.state === "running" ? s.dotRun : st.failed ? s.dotFail : ""}`}
                        />
                        <span>{st.summary}</span>
                        {st.path && (st.tool === "edit" || st.tool === "write" || st.tool === "read") && (
                          <button
                            type="button"
                            className={s.icon}
                            style={{ padding: "0 6px", fontSize: 11 }}
                            onClick={(ev) => {
                              ev.preventDefault();
                              if (st.path) void openFile(st.path);
                              setArea("files");
                            }}
                          >
                            open
                          </button>
                        )}
                      </summary>
                      {st.input ? <pre>{st.tool === "bash" ? `$ ${st.input}` : st.input}</pre> : null}
                      {st.output ? <pre>{st.output}</pre> : st.state === "running" ? <pre>…</pre> : null}
                    </details>
                  ))}
                </div>
              ),
            )}
            {live && (
              <div>
                {live.draft ? (
                  <div className={`${s.msg} ${s.agent}`}>
                    <AnswerMarkdown text={live.draft} streaming />
                  </div>
                ) : null}
                <div className={s.thinking} title={live.thinking}>
                  {live.thinking ? `Thinking: ${live.thinking.replace(/\s+/g, " ").slice(-160)}` : "Working…"}
                </div>
                <div className={s.small}>
                  {live.calls} model calls{live.cost ? ` · $${live.cost.toFixed(4)}` : ""}
                </div>
              </div>
            )}
            {pending.map((a) => (
              <section key={a.id} className={s.approval} aria-label="Approval needed">
                <strong>Needs your approval</strong>
                <p style={{ margin: "4px 0 8px" }}>{String(a.detail.text ?? a.kind)}</p>
                {a.kind === "delete" && Array.isArray(a.detail.paths) && (
                  <p className={s.small}>
                    {(a.detail.paths as string[]).slice(0, 12).join(", ")}
                    {(a.detail.paths as string[]).length > 12 ? " …" : ""}
                  </p>
                )}
                <div className="row">
                  <button type="button" className="btn sm" onClick={() => decide(a, "approve")} disabled={running}>
                    {a.kind === "package"
                      ? "Allow install"
                      : a.kind === "network"
                        ? `Allow ${String(a.detail.host)}`
                        : "Approve"}
                  </button>
                  <button type="button" className="btn g sm" onClick={() => decide(a, "decline")} disabled={running}>
                    Decline
                  </button>
                </div>
              </section>
            ))}
            {busy && <p className={s.system}>{busy}</p>}
            <div ref={chatEnd} />
          </div>
          <div className={s.composer}>
            <textarea
              aria-label="Ask the agent"
              placeholder={
                project?.status === "ready"
                  ? "Ask the agent to build, fix or explain something…"
                  : "Pick or create a project first"
              }
              value={prompt}
              disabled={project?.status !== "ready"}
              onChange={(e) => setPrompt(e.target.value)}
              onKeyDown={(e) => {
                // Enter sends, as in Ask; Shift+Enter is a new line. Not while an input method is composing.
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault();
                  if (prompt.trim() && !running) void send();
                }
              }}
            />
            <div className="row">
              {running ? (
                <button type="button" className="btn g" onClick={stop}>
                  Stop
                </button>
              ) : (
                <button
                  type="button"
                  className="btn"
                  onClick={send}
                  disabled={!prompt.trim() || project?.status !== "ready"}
                >
                  Send
                </button>
              )}
              {lastTask && !running && (
                <span className={s.small}>
                  Last task: {lastTask.status}, {lastTask.steps} steps, ${Number(lastTask.costUsd ?? 0).toFixed(4)}
                </span>
              )}
            </div>
            <p className={s.where}>{info.notice.where}</p>
          </div>
        </section>

        {/* ------------------------------------------------------------------ middle: files + editor */}
        <section className={col("files")} aria-label="Files">
          <div className={s.bar}>
            <strong
              className={s.grow}
              style={{ fontSize: 14, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
            >
              {open ? open.path : "Files"}
            </strong>
            {open && !open.binary && (
              <>
                {open.text !== open.saved && <span className={s.small}>Not saved</span>}
                <button type="button" className={s.icon} onClick={save} disabled={open.text === open.saved}>
                  Save
                </button>
              </>
            )}
          </div>
          <div className={s.mid}>
            <nav className={s.tree} aria-label="Project files">
              {files.length === 0 && <p className={s.empty}>No files yet.</p>}
              {visibleTree(files, collapsed).map((f) => (
                <button
                  key={f.path}
                  type="button"
                  className={`${open?.path === f.path ? s.on : ""} ${flash[f.path] && Date.now() - (flash[f.path] ?? 0) < 4000 ? s.flash : ""}`}
                  style={{ paddingLeft: 8 + 12 * (f.path.split("/").length - 1) }}
                  onClick={() => {
                    if (f.dir) setCollapsed((c) => ({ ...c, [f.path]: !c[f.path] }));
                    else void openFile(f.path);
                  }}
                  title={f.path}
                >
                  {f.dir ? (collapsed[f.path] ? "▸ " : "▾ ") : ""}
                  {f.path.split("/").pop()}
                </button>
              ))}
            </nav>
            <div className={s.editorPane}>
              {outside && open?.path === outside && (
                <div className={s.banner}>
                  The agent changed this file.
                  <button type="button" className={s.icon} onClick={() => void openFile(outside)}>
                    Load its version
                  </button>
                  <button type="button" className={s.icon} onClick={() => setOutside(null)}>
                    Keep mine
                  </button>
                </div>
              )}
              <div className={s.editorHost}>
                {open ? (
                  open.binary ? (
                    <p className={s.empty}>This file is not text (or is over 1 MB).</p>
                  ) : (
                    <CodeEditor
                      path={open.path}
                      value={open.text}
                      onChange={(v) => setOpen((o) => (o ? { ...o, text: v } : o))}
                      onSave={save}
                    />
                  )
                ) : (
                  <p className={s.empty}>
                    Open a file from the list. Files the agent edits light up and update here as it works.
                  </p>
                )}
              </div>
            </div>
          </div>
        </section>

        {/* ------------------------------------------------------------------ right: preview / changes / terminal */}
        <section className={col(["preview", "changes", "terminal"])} aria-label="Preview, changes and terminal">
          <div className={s.bar}>
            <div className={s.tabs} role="tablist" aria-label="Right panel">
              {(["preview", "changes", "terminal"] as RightTab[]).map((t) => (
                <button key={t} type="button" role="tab" aria-selected={right === t} onClick={() => setRight(t)}>
                  {t === "preview"
                    ? "Preview"
                    : t === "changes"
                      ? `Changes${changes?.files.length ? ` (${changes.files.length})` : ""}`
                      : "Terminal"}
                </button>
              ))}
            </div>
          </div>
          {right === "preview" && (
            <>
              <div className={s.urlbar}>
                <button
                  type="button"
                  className={s.icon}
                  onClick={() => setFrameKey((k) => k + 1)}
                  title="Reload"
                  disabled={!previewSrc}
                >
                  ↻
                </button>
                <input
                  aria-label="Preview path"
                  value={previewPath}
                  placeholder="/"
                  onChange={(e) => setPreviewPath(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") setFrameKey((k) => k + 1);
                  }}
                />
                <button
                  type="button"
                  className={s.icon}
                  disabled={!previewSrc}
                  onClick={() => previewSrc && window.open(previewSrc, "_blank", "noopener,noreferrer")}
                >
                  Open in new tab
                </button>
                <button type="button" className={s.icon} onClick={() => setDevOpen(true)} disabled={!project}>
                  Settings
                </button>
              </div>
              {previewSrc ? (
                <iframe
                  key={frameKey}
                  className={s.frame}
                  src={previewSrc}
                  title="Preview"
                  sandbox={`allow-scripts allow-forms allow-modals allow-popups allow-downloads${isolated ? " allow-same-origin" : ""}`}
                  referrerPolicy="no-referrer"
                />
              ) : (
                <p className={s.empty}>
                  {!project
                    ? "No project open."
                    : !project.dev
                      ? "This project has no preview command. Set one under Settings."
                      : d?.sandbox.running
                        ? "Starting the preview…"
                        : `The sandbox is stopped (it stops after ${info.idleMinutes} minutes without use). Start it to see the preview.`}
                </p>
              )}
            </>
          )}
          {right === "changes" && (
            <div className={s.pane}>
              <div className="row" style={{ marginBottom: 8 }}>
                <span className={`${s.small} ${s.grow}`}>
                  {changes
                    ? `${changes.files.length} changed file${changes.files.length === 1 ? "" : "s"} vs ${changes.base}`
                    : "Loading…"}
                </span>
                {!!changes?.files.length && (
                  <>
                    <button
                      type="button"
                      className={s.icon}
                      onClick={() =>
                        changeAction(
                          "accept",
                          changes.files.map((f) => f.path),
                        )
                      }
                      disabled={running}
                    >
                      Accept all
                    </button>
                    <button
                      type="button"
                      className={`${s.icon} ${s.danger}`}
                      onClick={() =>
                        changeAction(
                          "revert",
                          changes.files.map((f) => f.path),
                        )
                      }
                      disabled={running}
                    >
                      Revert all
                    </button>
                  </>
                )}
                {project?.source === "repo" &&
                  (project.prUrl ? (
                    <a className={s.icon} href={project.prUrl} target="_blank" rel="noreferrer">
                      Pull request
                    </a>
                  ) : (
                    <button
                      type="button"
                      className="btn sm"
                      onClick={() => setPrOpen(true)}
                      disabled={running || project.readOnly}
                      title={project.readOnly ? "Connected read-only, without a token" : ""}
                    >
                      Create pull request
                    </button>
                  ))}
              </div>
              {changes?.files.length === 0 && (
                <p className={s.empty}>No changes. The agent's edits and yours show up here, file by file.</p>
              )}
              {changes?.files.map((f) => (
                <div key={f.path} className={s.change}>
                  <header>
                    <span className="pill">{f.status === "A" ? "new" : f.status === "D" ? "deleted" : "changed"}</span>
                    <button
                      type="button"
                      className={s.grow}
                      style={{ all: "unset", cursor: "pointer", overflow: "hidden", textOverflow: "ellipsis" }}
                      onClick={() => f.status !== "D" && openFile(f.path)}
                    >
                      {f.path}
                    </button>
                    <span className={s.add}>+{f.added}</span>
                    <span className={s.del}>-{f.removed}</span>
                    <button
                      type="button"
                      className={s.icon}
                      onClick={() => changeAction("accept", [f.path])}
                      disabled={running}
                    >
                      Accept
                    </button>
                    <button
                      type="button"
                      className={`${s.icon} ${s.danger}`}
                      onClick={() => changeAction("revert", [f.path])}
                      disabled={running}
                    >
                      Revert
                    </button>
                  </header>
                  {f.binary ? <p className={s.empty}>Binary file</p> : <DiffView text={f.diff} />}
                </div>
              ))}
            </div>
          )}
          {right === "terminal" && (
            <div className={s.pane}>
              <p className={s.small}>
                {info.terminal === "shell"
                  ? d?.sandbox.running && !running
                    ? "Type a command and press Enter; it runs in the project's sandbox (10 minutes at most)."
                    : "Commands can be typed when the sandbox is running and the agent is not."
                  : "app.inferazo.com shows what ran in the sandbox; typing commands is for installs on your own server."}
              </p>
              <h3 style={{ fontSize: 13 }}>Commands</h3>
              <TerminalView
                label="Commands the agent and you ran"
                content={
                  (agentCommands(d?.steps ?? []) || term.agent || "") + (term.commands ? `\n${term.commands}` : "")
                }
                onCommand={info.terminal === "shell" ? (c) => void runCmd(c) : undefined}
                disabled={running || !d?.sandbox.running}
                height={280}
              />
              <h3 style={{ fontSize: 13, marginTop: 10 }}>
                Preview server{" "}
                <button type="button" className={s.icon} onClick={() => pid && loadTerm(pid)}>
                  Refresh
                </button>
              </h3>
              <TerminalView label="Preview server log" content={term.dev} height={200} />
              {term.setup && (
                <>
                  <h3 style={{ fontSize: 13, marginTop: 10 }}>Dependency install</h3>
                  <TerminalView label="Dependency install log" content={term.setup} height={160} />
                </>
              )}
            </div>
          )}
        </section>
      </div>
      {d?.tasks.length ? (
        <p className="note" style={{ marginTop: 8 }}>
          {d.tasks.length} task{d.tasks.length === 1 ? "" : "s"} in this project; last {fmtDate(d.tasks[0]?.createdAt)}.
          Total model cost: ${d.tasks.reduce((n, t) => n + Number(t.costUsd ?? 0), 0).toFixed(4)}.
        </p>
      ) : null}

      {creating && (
        <NewProjectDialog
          info={info}
          onClose={() => setCreating(false)}
          onCreated={async (id, pick) => {
            setCreating(false);
            await loadProjects();
            setPid(id);
            setPicking(pick);
          }}
        />
      )}
      {picking && project?.status === "connecting" && (
        <RepoPicker
          projectId={project.id}
          provider={project.provider ?? "github"}
          onClose={() => setPicking(false)}
          onPicked={async () => {
            setPicking(false);
            await loadProjects();
            await loadDetail(project.id);
          }}
        />
      )}
      {prOpen && project && (
        <PrDialog
          projectId={project.id}
          onClose={() => setPrOpen(false)}
          onDone={async () => {
            setPrOpen(false);
            await loadDetail(project.id);
            await loadChanges(project.id);
          }}
        />
      )}
      {devOpen && project && (
        <PreviewSettingsDialog
          project={project}
          onClose={() => setDevOpen(false)}
          onSaved={async () => {
            setDevOpen(false);
            await loadDetail(project.id);
            setFrameKey((k) => k + 1);
          }}
        />
      )}
    </div>
  );
}

type TimelineItem = { kind: "msg"; m: Msg } | { kind: "steps"; taskId: string; steps: Step[] };

/** Messages in order, with each task's steps placed after the person's request (or before the agent's answer). */
function buildTimeline(d: Detail | null): TimelineItem[] {
  if (!d) return [];
  const byTask = new Map<string, Step[]>();
  for (const st of [...d.steps].sort((a, b) => a.seq - b.seq)) {
    const list = byTask.get(st.taskId) ?? [];
    list.push(st);
    byTask.set(st.taskId, list);
  }
  const out: TimelineItem[] = [];
  const done = new Set<string>();
  const put = (taskId: string | null) => {
    if (!taskId || done.has(taskId)) return;
    const steps = byTask.get(taskId);
    if (steps?.length) {
      out.push({ kind: "steps", taskId, steps });
      done.add(taskId);
    }
  };
  for (const m of d.messages) {
    if (m.role === "agent" || m.role === "system") put(m.taskId);
    out.push({ kind: "msg", m });
    if (m.role === "user") put(m.taskId);
  }
  for (const [taskId] of byTask) put(taskId);
  return out;
}

function visibleTree(files: FileEntry[], collapsed: Record<string, boolean>): FileEntry[] {
  const hidden = Object.keys(collapsed).filter((k) => collapsed[k]);
  return files.filter((f) => !hidden.some((h) => f.path.startsWith(`${h}/`)));
}

function agentCommands(steps: Step[]): string {
  return steps
    .filter((st) => st.tool === "bash")
    .slice(-40)
    .map((st) => `\u001b[1;36m$ ${st.input ?? ""}\u001b[0m\n${(st.output ?? "").slice(-3000)}`)
    .join("\n\n");
}

function DiffView({ text }: { text: string }) {
  const lines = text
    .split("\n")
    .filter((l) => !l.startsWith("diff --git") && !l.startsWith("index "))
    .map((l, n) => ({ l, k: `${n}` }));
  return (
    <pre className="diff">
      {lines.map(({ l, k }) => (
        <span
          key={k}
          className={
            l.startsWith("+++") || l.startsWith("---")
              ? ""
              : l.startsWith("+")
                ? "add"
                : l.startsWith("-")
                  ? "del"
                  : l.startsWith("@@")
                    ? "hunk"
                    : ""
          }
        >
          {l}
          {"\n"}
        </span>
      ))}
    </pre>
  );
}
