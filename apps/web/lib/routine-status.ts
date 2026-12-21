/**
 * Why a routine's last run did not work, in one line shown inline on the Routines page (OpenMausBot shows the same:
 * "out of credit", "usage limit"). Pure, so the page, the API and unit tests share it.
 */
export type ProblemKind = "budget" | "connector" | "model" | "person" | "paused" | "time" | "error";

export interface RoutineProblem {
  kind: ProblemKind;
  text: string;
}

export const PROBLEM_TITLES: Record<ProblemKind, string> = {
  budget: "Out of budget",
  connector: "Connector expired",
  model: "Model error",
  person: "Needs a person",
  paused: "Paused",
  time: "Time limit",
  error: "Failed",
};

const BUDGET = /spend cap|spending limit|budget|daily limit|monthly limit|trial has ended|AI usage|computer-hours/i;
const CONNECTOR =
  /connector|reconnect|expired token|token expired|invalid_grant|unauthori[sz]ed|\b401\b|not connected|sign in again|consent/i;
const MODEL = /model server|model returned|model error|upstream|\b50[234]\b|unreachable|no answer|rate limit/i;

/** Classify an error message. */
export function classifyError(error: string): RoutineProblem {
  const e = error.trim();
  if (BUDGET.test(e)) return { kind: "budget", text: e };
  if (/time limit/i.test(e)) return { kind: "time", text: e };
  if (CONNECTOR.test(e)) return { kind: "connector", text: e };
  if (MODEL.test(e)) return { kind: "model", text: e };
  return { kind: "error", text: e || "It stopped without saying why" };
}

/**
 * The problem to show for a routine: its last run's (failed, paused for budget, waiting for an approval), or a
 * later skipped start (out of budget, all paused, could not check its mailbox). null when the last run was fine.
 */
export function routineProblem(
  lastRun: { status: string; error: string | null; createdAt: Date | string } | null | undefined,
  lastSkip: { status: string; summary: string; createdAt: Date | string } | null | undefined,
): RoutineProblem | null {
  const t = (d: Date | string) => new Date(d).getTime();
  if (lastSkip && (!lastRun || t(lastSkip.createdAt) > t(lastRun.createdAt))) {
    if (lastSkip.status === "budget") return { kind: "budget", text: lastSkip.summary };
    if (lastSkip.status === "paused") return { kind: "paused", text: lastSkip.summary };
    if (lastSkip.status === "error") return classifyError(lastSkip.summary);
  }
  if (!lastRun) return null;
  if (lastRun.status === "paused_budget")
    return { kind: "budget", text: lastRun.error ?? "Paused: the spending limit was reached" };
  if (lastRun.status === "waiting_approval")
    return { kind: "person", text: "Waiting for a person to approve (Approvals)" };
  if (lastRun.status === "expired") return { kind: "person", text: "Nobody answered its approval in time" };
  if (lastRun.status === "failed") return classifyError(lastRun.error ?? "");
  return null;
}

/** Run status as people read it: "paused_budget" is "paused: budget". */
export function runStatusLabel(s: string): string {
  if (s === "paused_budget") return "paused: budget";
  return s.replace(/_/g, " ");
}
