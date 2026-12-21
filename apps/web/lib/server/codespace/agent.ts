import { randomUUID } from "node:crypto";
import { readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  codeProjectApprovals,
  codeProjectMessages,
  codeProjectSteps,
  codeProjects,
  codeProjectTasks,
  logActivity,
  PgSpendMeter,
  withTenant,
} from "@inferazo/db";
import { terminalEvent } from "@inferazo/terminal";
import { and, asc, desc, eq } from "drizzle-orm";
import { packageRequests } from "../coding/pi-events";
import { startRelay } from "../coding/relay";
import { piModels } from "../coding/runner";
import { codeConfig, resolveCodeTarget } from "../coding/service";
import type { TenantContext } from "../context";
import { HttpError } from "../http";
import { db } from "../services";
import { assertTrialActive, getSettings } from "../tenants";
import { normaliseHost } from "./egress";
import { PiStream, type StreamStep, workspaceRules } from "./pi-stream";
import { bus, getRunning, type Running, refFor, workspace } from "./runtime";
import { addMessage, assertWorkspace, audit, deleteLimit, openWorkspace, projectOf } from "./service";
import { restore, snapshot, snapshotDiff, stats } from "./snapshots";
import { TEMPLATES, type TemplateKey } from "./templates";

/**
 * One agent task in a code workspace: the person's request runs pi (iz-agent) inside the project's container on the
 * workspace model (Qwen4 35B-A3B through OpenRouter's zero-data-retention providers on Inferazo Cloud, metered
 * against the $2 cap; the office's own model on an install), through the relay on /sock/model.sock. Steps stream to
 * the page as they happen. Limits: CODE_WS_TASK_MINUTES (10) and CODE_WS_TASK_CALLS model calls (60); Stop kills the
 * agent's process group. After the turn the server snapshots the files and applies the gates:
 *   - more than CODE_WS_DELETE_LIMIT (10) files deleted: they are put back and a person decides;
 *   - a package the template did not have (the registries were closed, so the install failed): a person decides,
 *     and on "allow" the next turn runs with the registries open;
 *   - a host beyond the allow-list: a person decides whether the project may reach it.
 */
const maxMs = () => Number(process.env.CODE_WS_TASK_MINUTES ?? 10) * 60_000;
const maxCalls = () => Number(process.env.CODE_WS_TASK_CALLS ?? 60);

const INSTALL_RE =
  /\b(?:(?:npm|pnpm|yarn|bun)\s+(?:i|install|add)|pip3?\s+install|python3?\s+-m\s+pip\s+install|uv\s+(?:add|pip\s+install)|poetry\s+add)\s+([^&|;\n]+)/g;

/** Package names from install commands the agent ran ("npm install zod react-hook-form" -> both). */
export function installedNames(commands: string[]): string[] {
  const out = new Set<string>();
  for (const c of commands) {
    for (const m of c.matchAll(INSTALL_RE)) {
      let skip = false;
      for (const tok of (m[1] ?? "").split(/\s+/)) {
        if (skip) {
          skip = false;
          continue;
        }
        // -r requirements.txt, -e ., -c constraints.txt: files, not packages.
        if (/^(-r|-e|-c|--requirement|--editable|--constraint|--prefix|--target|-t|--index-url|-i)$/.test(tok)) {
          skip = true;
          continue;
        }
        if (!tok || tok.startsWith("-") || tok.startsWith(".") || tok.startsWith("/")) continue;
        if (tok.includes("=") && !tok.includes("==")) continue;
        if (/^[@A-Za-z0-9][@A-Za-z0-9._/<>=~^-]{0,100}$/.test(tok)) out.add(tok);
      }
    }
  }
  return [...out].slice(0, 10);
}

function titleOf(prompt: string): string {
  return (prompt.split(/[.\n]/)[0] ?? prompt).trim().slice(0, 120) || "Task";
}

async function topLevel(work: string): Promise<string> {
  const names = (await readdir(work).catch(() => [] as string[]))
    .filter((n) => !["node_modules", ".venv", ".next", "dist", "__pycache__"].includes(n))
    .slice(0, 60);
  return names.join(", ");
}

/** Start a task. Returns at once; the task runs in the background of this process. */
export async function startTask(
  ctx: TenantContext,
  projectId: string,
  promptRaw: unknown,
  o: { registry?: boolean; system?: string } = {},
) {
  assertWorkspace();
  const prompt = String(promptRaw ?? "").trim();
  if (!prompt) throw new HttpError(400, "Say what the agent should do");
  if (prompt.length > 8000) throw new HttpError(400, "Keep the request under 8,000 characters");
  const r = await openWorkspace(ctx, projectId);
  if (r.task) throw new HttpError(409, "The agent is already working on this project", "busy");
  const id = randomUUID();
  const abort = new AbortController();
  r.task = { id, abort };
  try {
    await withTenant(db(), ctx.tenantId, async (tx) => {
      assertTrialActive(await getSettings(tx, ctx.tenantId));
      await projectOf(tx, ctx, projectId);
      const target = await resolveCodeTarget(tx, ctx.tenantId, await codeConfig(tx, ctx.tenantId));
      await tx.insert(codeProjectTasks).values({
        id,
        tenantId: ctx.tenantId,
        projectId,
        title: titleOf(o.system ? `${o.system}` : prompt),
        prompt,
        status: "running",
        model: target.model,
        createdBy: ctx.userId,
      });
      if (!o.system)
        await addMessage(tx, ctx.tenantId, projectId, "user", prompt, { taskId: id, author: ctx.name || ctx.email });
      await audit(tx, ctx, "code.task_start", projectId, { task: id, model: target.model, registry: !!o.registry });
    });
  } catch (e) {
    r.task = null;
    throw e;
  }
  bus.emit(projectId, { type: "task", id, status: "running", title: titleOf(prompt) });
  void runTask(ctx, projectId, id, r, abort, o).catch((e) =>
    ctx.log.warn("code task failed", { project_id: projectId, task_id: id, error: (e as Error).message }),
  );
  return { id };
}

export async function stopTask(ctx: TenantContext, projectId: string) {
  await withTenant(db(), ctx.tenantId, async (tx) => {
    await projectOf(tx, ctx, projectId);
    await audit(tx, ctx, "code.task_stop", projectId);
  });
  const r = getRunning(projectId);
  if (!r?.task) return { stopped: false };
  r.task.abort.abort();
  return { stopped: true };
}

async function runTask(
  ctx: TenantContext,
  projectId: string,
  taskId: string,
  r: Running,
  abort: AbortController,
  o: { registry?: boolean },
) {
  const tenantId = ctx.tenantId;
  const totals = { prompt: 0, completion: 0, cost: 0, calls: 0, model: "" };
  let relay: Awaited<ReturnType<typeof startRelay>> | undefined;
  let seq = 0;
  let timedOut = false;
  const stepIds = new Map<string, string>();
  const steps: StreamStep[] = [];
  let lastThink = 0;
  let status: "done" | "failed" | "stopped" | "needs_you" = "done";
  let error: string | null = null;
  let reply = "";
  let diffText = "";
  let diffStats = { files: 0, added: 0, removed: 0 };
  let before = "";
  const dirs = r.dirs;
  try {
    const { project, target, history } = await withTenant(db(), tenantId, async (tx) => {
      const project = await projectOf(tx, ctx, projectId);
      const target = await resolveCodeTarget(tx, tenantId, await codeConfig(tx, tenantId));
      const history = await tx
        .select({ title: codeProjectTasks.title, status: codeProjectTasks.status, id: codeProjectTasks.id })
        .from(codeProjectTasks)
        .where(and(eq(codeProjectTasks.tenantId, tenantId), eq(codeProjectTasks.projectId, projectId)))
        .orderBy(desc(codeProjectTasks.createdAt))
        .limit(6);
      const replies = await tx
        .select({ taskId: codeProjectMessages.taskId, content: codeProjectMessages.content })
        .from(codeProjectMessages)
        .where(
          and(
            eq(codeProjectMessages.tenantId, tenantId),
            eq(codeProjectMessages.projectId, projectId),
            eq(codeProjectMessages.role, "agent"),
          ),
        )
        .orderBy(desc(codeProjectMessages.createdAt))
        .limit(6);
      const by = new Map(replies.map((m) => [m.taskId, m.content]));
      return {
        project,
        target,
        history: history
          .filter((h) => h.id !== taskId)
          .reverse()
          .map((h) => `- "${h.title}" (${h.status}): ${(by.get(h.id) ?? "").replace(/\s+/g, " ").slice(0, 300)}`),
      };
    });
    const [task] = await withTenant(db(), tenantId, (tx) =>
      tx
        .select()
        .from(codeProjectTasks)
        .where(and(eq(codeProjectTasks.tenantId, tenantId), eq(codeProjectTasks.id, taskId))),
    );
    if (!task) throw new Error("task vanished");
    if (r.ready) {
      bus.emit(projectId, { type: "thinking", taskId, text: "Waiting for the project's dependencies to install…" });
      await r.ready;
    }
    before = await snapshot(dirs, `${taskId}/before`);
    const tpl = project.template ? TEMPLATES[project.template as TemplateKey] : null;
    const prompt = [
      workspaceRules({ deleteLimit: deleteLimit(), template: project.template, hasTests: !!tpl }),
      "",
      "## Project",
      `Name: ${project.name}. ${tpl ? `Template: ${tpl.name}.` : ""} ${project.dev ? `The preview runs \`${project.dev.command}\` on port ${project.dev.port}.` : "It has no preview command."}`,
      `Top-level files: ${await topLevel(dirs.work)}`,
      history.length ? `\n## Earlier tasks in this project (oldest first)\n${history.join("\n")}` : "",
      o.registry ? "\nA person allowed package installs for this task: the package registries are open now." : "",
      "\n## Request",
      task.prompt,
    ].join("\n");
    await writeFile(path.join(dirs.sock, "agent", "models.json"), JSON.stringify(piModels(target.model)));
    await writeFile(path.join(dirs.sock, "agent", "model"), target.model);
    await writeFile(path.join(dirs.sock, "agent", "prompt.txt"), prompt);
    const meter = new PgSpendMeter(db());
    relay = await startRelay(
      path.join(dirs.sock, "model.sock"),
      target,
      {
        before: async () => (target.metered ? meter.reserve(tenantId, 0.02) : null),
        after: async (res, u) => {
          totals.calls++;
          totals.prompt += u.promptTokens;
          totals.completion += u.completionTokens;
          totals.model = u.model;
          const cost = u.costUsd ?? (target.metered ? 0.02 : 0);
          totals.cost += cost;
          bus.emit(projectId, {
            type: "usage",
            taskId,
            calls: totals.calls,
            costUsd: totals.cost,
            tokens: totals.prompt + totals.completion,
          });
          if (res)
            await meter.settle(res as { tenantId: string; amountUsd: number }, {
              tenantId,
              providerKind: target.openrouter ? "openrouter" : "local",
              model: u.model,
              provider: u.provider,
              generationId: u.id,
              promptTokens: u.promptTokens,
              completionTokens: u.completionTokens,
              costUsd: cost,
            });
        },
        failed: async (res) => {
          if (res) await meter.release(res as { tenantId: string; amountUsd: number });
        },
      },
      fetch,
      maxCalls(),
    );
    if (o.registry) r.registryOpenUntil = Date.now() + maxMs();
    r.refused = [];
    const writes: Promise<unknown>[] = [];
    const stream = new PiStream({
      thinking: (t) => {
        const now = Date.now();
        if (now - lastThink < 250) return;
        lastThink = now;
        bus.emit(projectId, { type: "thinking", taskId, text: t.slice(-400) });
      },
      text: (t) => bus.emit(projectId, { type: "draft", taskId, text: t.slice(-1500) }),
      stepStart: (s) => {
        const id = randomUUID();
        stepIds.set(s.id, id);
        steps.push(s);
        const n = ++seq;
        bus.emit(projectId, {
          type: "step",
          taskId,
          id,
          seq: n,
          tool: s.tool,
          summary: s.summary,
          path: s.path,
          input: s.input,
          state: "running",
        });
        writes.push(
          withTenant(db(), tenantId, (tx) =>
            tx.insert(codeProjectSteps).values({
              id,
              tenantId,
              projectId,
              taskId,
              seq: n,
              tool: s.tool,
              summary: s.summary.slice(0, 300),
              path: s.path,
              input: s.input,
            }),
          ).catch(() => {}),
        );
      },
      stepEnd: (s) => {
        const id = stepIds.get(s.id);
        if (!id) return;
        bus.emit(projectId, {
          type: "step",
          taskId,
          id,
          tool: s.tool,
          summary: s.summary,
          path: s.path,
          output: s.output,
          failed: !!s.failed,
          state: "done",
        });
        if (s.path && (s.tool === "edit" || s.tool === "write") && !s.failed)
          bus.emit(projectId, { type: "file", path: s.path, by: "agent" });
        if (s.tool === "bash") bus.emit(projectId, terminalEvent("agent", `$ ${s.input}\n${s.output ?? ""}\n`));
        writes.push(
          Promise.all(writes.slice()).then(() =>
            withTenant(db(), tenantId, (tx) =>
              tx
                .update(codeProjectSteps)
                .set({ output: s.output ?? "", failed: s.failed ? 1 : 0, endedAt: new Date() })
                .where(and(eq(codeProjectSteps.tenantId, tenantId), eq(codeProjectSteps.id, id))),
            ).catch(() => {}),
          ),
        );
      },
    });
    const timer = setTimeout(() => {
      timedOut = true;
      abort.abort();
    }, maxMs());
    timer.unref();
    const stopInside = () =>
      void workspace()
        .exec(refFor(r), ["iz-stop", "agent"], () => {})
        .catch(() => {});
    abort.signal.addEventListener("abort", stopInside, { once: true });
    let exit = -1;
    try {
      const res = await workspace().exec(
        refFor(r),
        ["iz-agent"],
        (chunk, s) => {
          if (s === "out") stream.push(chunk);
        },
        { signal: abort.signal, timeoutMs: maxMs() + 30_000 },
      );
      exit = res.exitCode;
    } finally {
      clearTimeout(timer);
      stream.end();
    }
    await Promise.all(writes);
    reply = stream.reply;
    if (abort.signal.aborted) {
      status = "stopped";
      error = timedOut ? `Stopped after ${maxMs() / 60_000} minutes (the task time limit).` : "Stopped by a person.";
    } else if (exit !== 0 && !reply) {
      status = "failed";
      error =
        stream.errors[0] ??
        (relay.calls() >= maxCalls() ? "The agent reached its model-call limit." : `The agent stopped (exit ${exit}).`);
    } else if (relay.calls() >= maxCalls()) {
      error = `The agent reached the limit of ${maxCalls()} model calls.`;
    }
    // Gates and the task's diff.
    const after = await snapshot(dirs, `${taskId}/after`);
    let files = await snapshotDiff(dirs, before, after);
    const deleted = files.filter((f) => f.status === "D").map((f) => f.path);
    const approvals: { kind: string; detail: Record<string, unknown>; text: string }[] = [];
    if (deleted.length > deleteLimit()) {
      await restore(dirs, deleted, before);
      approvals.push({
        kind: "delete",
        detail: { paths: deleted.slice(0, 500), count: deleted.length },
        text: `The agent deleted ${deleted.length} files (the limit is ${deleteLimit()}). They were put back. Approve to delete them again.`,
      });
      files = files.filter((f) => f.status !== "D");
    }
    const refusedRegistry = r.refused.some((d) => d.kind === "registry");
    const asked = packageRequests(reply);
    const tried = refusedRegistry ? installedNames(steps.filter((s) => s.tool === "bash").map((s) => s.input)) : [];
    const pkgs = [...new Set([...asked, ...tried])];
    if (pkgs.length || refusedRegistry) {
      approvals.push({
        kind: "package",
        detail: { packages: pkgs },
        text: pkgs.length
          ? `The agent wants to install ${pkgs.join(", ")}, which the project does not have yet.`
          : "The agent tried to install packages, which needs your approval.",
      });
    }
    const hosts = [...new Set(r.refused.filter((d) => d.kind === "other").map((d) => d.host))].slice(0, 3);
    for (const h of hosts) {
      approvals.push({
        kind: "network",
        detail: { host: h },
        text: `The agent tried to reach ${h}, which is not on this project's allow-list.`,
      });
    }
    if (approvals.length && status === "done") status = "needs_you";
    diffStats = stats(files);
    diffText = files
      .map((f) => f.diff)
      .join("")
      .slice(0, 400_000);
    await withTenant(db(), tenantId, async (tx) => {
      const clean = reply.replace(/^NEED_PACKAGE:.*$/gm, "").trim();
      await addMessage(
        tx,
        tenantId,
        projectId,
        "agent",
        clean ||
          (status === "stopped" ? "Stopped." : status === "failed" ? "The agent stopped without an answer." : "Done."),
        { taskId, author: "pi" },
      );
      for (const a of approvals) {
        const aid = randomUUID();
        await tx
          .insert(codeProjectApprovals)
          .values({ id: aid, tenantId, projectId, taskId, kind: a.kind, detail: { ...a.detail, text: a.text } });
        bus.emit(projectId, {
          type: "approval",
          id: aid,
          kind: a.kind,
          detail: { ...a.detail, text: a.text },
          status: "pending",
        });
      }
      if (error) await addMessage(tx, tenantId, projectId, "system", error, { taskId });
      await tx
        .update(codeProjectTasks)
        .set({
          status,
          beforeSha: before,
          afterSha: after,
          diff: diffText,
          diffStats,
          steps: seq,
          modelCalls: totals.calls,
          promptTokens: totals.prompt,
          completionTokens: totals.completion,
          costUsd: totals.cost,
          error,
          finishedAt: new Date(),
        })
        .where(and(eq(codeProjectTasks.tenantId, tenantId), eq(codeProjectTasks.id, taskId)));
      await tx
        .update(codeProjects)
        .set({ updatedAt: new Date(), lastActiveAt: new Date() })
        .where(and(eq(codeProjects.tenantId, tenantId), eq(codeProjects.id, projectId)));
      await logActivity(tx, {
        tenantId,
        actorId: ctx.userId,
        actorEmail: ctx.email,
        action: "model.call",
        targetType: "code_project",
        targetId: projectId,
        detail: { use: "code", task: taskId, calls: totals.calls, steps: seq, files: diffStats.files, status },
        model: totals.model || target.model,
        promptTokens: totals.prompt,
        completionTokens: totals.completion,
        costUsd: totals.cost,
      });
    });
  } catch (e) {
    status = "failed";
    error = e instanceof HttpError ? e.message : `The task failed: ${(e as Error).message}`.slice(0, 500);
    await withTenant(db(), tenantId, async (tx) => {
      await tx
        .update(codeProjectTasks)
        .set({ status, error, finishedAt: new Date(), modelCalls: totals.calls, costUsd: totals.cost })
        .where(and(eq(codeProjectTasks.tenantId, tenantId), eq(codeProjectTasks.id, taskId)));
      await addMessage(tx, tenantId, projectId, "system", error ?? "The task failed", { taskId });
    }).catch(() => {});
  } finally {
    await relay?.close().catch(() => {});
    await rm(path.join(dirs.sock, "agent", "prompt.txt"), { force: true }).catch(() => {});
    r.registryOpenUntil = 0;
    if (r.task?.id === taskId) r.task = null;
    r.lastActive = Date.now();
    bus.emit(projectId, {
      type: "task",
      id: taskId,
      status,
      error,
      diffStats,
      costUsd: totals.cost,
      calls: totals.calls,
    });
    bus.emit(projectId, { type: "changes" });
    bus.emit(projectId, { type: "files" });
  }
}

/** A person's answer to an approval card. */
export async function decideApproval(ctx: TenantContext, projectId: string, approvalId: string, decisionRaw: unknown) {
  const decision = decisionRaw === "approve" ? "approved" : decisionRaw === "decline" ? "declined" : null;
  if (!decision) throw new HttpError(400, "decision is approve or decline");
  const { a, task } = await withTenant(db(), ctx.tenantId, async (tx) => {
    await projectOf(tx, ctx, projectId);
    const [a] = await tx
      .select()
      .from(codeProjectApprovals)
      .where(
        and(
          eq(codeProjectApprovals.tenantId, ctx.tenantId),
          eq(codeProjectApprovals.projectId, projectId),
          eq(codeProjectApprovals.id, approvalId),
        ),
      );
    if (!a) throw new HttpError(404, "Not found");
    if (a.status !== "pending") throw new HttpError(409, `Already ${a.status}`, "decided");
    const [task] = a.taskId
      ? await tx
          .select()
          .from(codeProjectTasks)
          .where(and(eq(codeProjectTasks.tenantId, ctx.tenantId), eq(codeProjectTasks.id, a.taskId)))
      : [];
    const upd = await tx
      .update(codeProjectApprovals)
      .set({ status: decision, decidedBy: ctx.email, decidedAt: new Date() })
      .where(
        and(
          eq(codeProjectApprovals.tenantId, ctx.tenantId),
          eq(codeProjectApprovals.id, approvalId),
          eq(codeProjectApprovals.status, "pending"),
        ),
      )
      .returning({ id: codeProjectApprovals.id });
    if (!upd.length) throw new HttpError(409, "Already decided", "decided");
    await audit(tx, ctx, "code.approval", projectId, {
      approvalId,
      kind: a.kind,
      decision,
      detail: a.detail,
    });
    return { a, task };
  });
  bus.emit(projectId, { type: "approval", id: approvalId, kind: a.kind, status: decision });
  const original = task?.prompt ?? "";
  const who = ctx.name || ctx.email;
  if (a.kind === "package") {
    const pkgs = (a.detail.packages as string[] | undefined) ?? [];
    const list = pkgs.length ? pkgs.join(", ") : "the packages you need";
    if (decision === "approved") {
      await startTask(
        ctx,
        projectId,
        `${who} approved installing ${list}. Install ${pkgs.length ? "exactly these" : "only what you need"} (add them to the project's dependency file), then finish the original request:\n${original}`,
        {
          registry: true,
          system: `Install ${list}`,
        },
      );
    } else {
      await startTask(
        ctx,
        projectId,
        `${who} declined installing ${list}. Finish the original request without new packages:\n${original}`,
        {
          system: "Continue without new packages",
        },
      );
    }
  } else if (a.kind === "network") {
    const host = normaliseHost(a.detail.host);
    if (decision === "approved" && host) {
      await withTenant(db(), ctx.tenantId, async (tx) => {
        const p = await projectOf(tx, ctx, projectId);
        const hosts = [...new Set([...(p.allowedHosts ?? []), host])].slice(0, 50);
        await tx
          .update(codeProjects)
          .set({ allowedHosts: hosts })
          .where(and(eq(codeProjects.tenantId, ctx.tenantId), eq(codeProjects.id, projectId)));
        const r = getRunning(projectId);
        if (r) r.extraHosts = hosts;
        await addMessage(tx, ctx.tenantId, projectId, "system", `${who} allowed this project to reach ${host}.`);
      });
      if (original)
        await startTask(
          ctx,
          projectId,
          `${who} allowed the project to reach ${host}. Continue the original request:\n${original}`,
          { system: `Continue with ${host}` },
        );
    } else {
      await withTenant(db(), ctx.tenantId, (tx) =>
        addMessage(tx, ctx.tenantId, projectId, "system", `${who} did not allow ${String(a.detail.host)}.`),
      );
    }
  } else if (a.kind === "delete") {
    const paths = ((a.detail.paths as string[] | undefined) ?? []).slice(0, 500);
    if (decision === "approved") {
      const r = getRunning(projectId);
      if (r?.task) throw new HttpError(409, "The agent is working; decide when it has finished", "busy");
      const { projectDirs, safeRel } = await import("./snapshots");
      const work = projectDirs(ctx.tenantId, projectId).work;
      for (const p of paths) await rm(path.join(work, safeRel(p)), { force: true }).catch(() => {});
      await withTenant(db(), ctx.tenantId, (tx) =>
        addMessage(tx, ctx.tenantId, projectId, "system", `${who} approved deleting ${paths.length} files.`),
      );
      bus.emit(projectId, { type: "files" });
      bus.emit(projectId, { type: "changes" });
    } else {
      await withTenant(db(), ctx.tenantId, (tx) =>
        addMessage(tx, ctx.tenantId, projectId, "system", `${who} kept the ${paths.length} files.`),
      );
    }
  }
  return { status: decision };
}

/** Steps of one task (for reloads). */
export async function taskSteps(ctx: TenantContext, projectId: string, taskId: string) {
  return withTenant(db(), ctx.tenantId, async (tx) => {
    await projectOf(tx, ctx, projectId);
    return tx
      .select()
      .from(codeProjectSteps)
      .where(
        and(
          eq(codeProjectSteps.tenantId, ctx.tenantId),
          eq(codeProjectSteps.projectId, projectId),
          eq(codeProjectSteps.taskId, taskId),
        ),
      )
      .orderBy(asc(codeProjectSteps.seq));
  });
}

export type { Running };
