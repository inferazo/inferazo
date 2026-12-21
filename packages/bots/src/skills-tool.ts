/**
 * The skills.* tools a bot gets in a run (served by the broker, not the MCP gateway):
 *   skills.read        the whole SKILL.md of one of its skills, or one file of it
 *   skills.run_script  hands a skill's JavaScript to the runner, which runs it inside the sandbox
 *   skills.save        a new skill drafted in the conversation; always waits for a person (the approval card is the
 *                      draft card), and is saved as the bot's own skill only when accepted
 * A bot reaches only the skills switched on for it; another bot's or another workspace's skills are "not found".
 */
import {
  type BotSkill,
  cleanPath,
  composeSkillMd,
  isRunnable,
  readSkillFile,
  readSkillWhole,
  SKILL_READ_TOOL,
  SKILL_RUN_TOOL,
  SKILL_SAVE_TOOL,
  SKILLS_READ,
  SKILLS_RUN,
  type SkillDraft,
  skillFromText,
  skillsPromptBlock,
} from "./skills";
import type { ToolCallReply, ToolDef } from "./types";

export const MAX_SCRIPT_ARGS = 20;
export const MAX_STDIN = 200_000;

/** The skill tools offered in a run and the prompt block listing the skills. */
export function skillRunTools(list: BotSkill[]): { tools: ToolDef[]; block: string } {
  const canRun = list.some((s) => s.files.some((f) => isRunnable(f.path)));
  const tools: ToolDef[] = [];
  if (list.length) tools.push(SKILL_READ_TOOL);
  if (canRun) tools.push(SKILL_RUN_TOOL);
  tools.push(SKILL_SAVE_TOOL);
  return { tools, block: skillsPromptBlock(list, canRun) };
}

const find = (list: BotSkill[], name: unknown) => list.find((s) => s.name === String(name ?? "").trim());

/** skills.read and skills.run_script for one bot's skills. */
export function skillCall(list: BotSkill[], name: string, args: Record<string, unknown>): ToolCallReply {
  const s = find(list, args.name);
  if (!s)
    return {
      status: "error",
      content: `No skill named "${String(args.name ?? "").slice(0, 80)}" for you. Your skills: ${list.map((x) => x.name).join(", ") || "none"}.`,
    };
  if (name === SKILLS_READ) {
    if (args.file !== undefined && args.file !== "") {
      const text = readSkillFile(s, String(args.file));
      return text === null
        ? { status: "error", content: `The skill ${s.name} has no file ${String(args.file).slice(0, 120)}.` }
        : { status: "ok", content: text };
    }
    return { status: "ok", content: readSkillWhole(s) };
  }
  if (name === SKILLS_RUN) {
    const entry = cleanPath(String(args.script ?? ""));
    const f = entry ? s.files.find((x) => x.path === entry) : undefined;
    if (!entry || !f)
      return { status: "error", content: `The skill ${s.name} has no script ${String(args.script).slice(0, 120)}.` };
    if (!isRunnable(entry))
      return {
        status: "error",
        content: `${entry} cannot run here: the bot sandbox runs JavaScript (.js, .mjs) only.`,
      };
    const list2 = Array.isArray(args.args)
      ? args.args.slice(0, MAX_SCRIPT_ARGS).map((x) => String(x).slice(0, 2000))
      : [];
    return {
      status: "run_local",
      content: `Running ${entry} from ${s.name} in the sandbox.`,
      script: {
        skill: s.name,
        entry,
        files: s.files.map((x) => ({ path: x.path, b64: x.b64 })),
        args: list2,
        stdin: typeof args.stdin === "string" ? args.stdin.slice(0, MAX_STDIN) : "",
      },
    };
  }
  return { status: "error", content: "No such skill tool." };
}

/** skills.save's arguments as a checked skill (or the problem, for the bot to fix). */
export function draftFromArgs(args: Record<string, unknown>): { draft: SkillDraft } | { error: string } {
  try {
    const body = composeSkillMd({
      name: String(args.name ?? "").trim(),
      description: String(args.description ?? ""),
      instructions: String(args.instructions ?? ""),
    });
    return { draft: skillFromText(body) };
  } catch (e) {
    return { error: `Not saved: ${(e as Error).message}. Fix it and try again.` };
  }
}

/** The approval card's words for a drafted skill. */
export const draftSummary = (d: SkillDraft) =>
  `Save a new skill "${d.name}": ${d.description.slice(0, 300)}${d.scan.warnings.length ? ` (Check: ${d.scan.warnings.join("; ")})` : ""}`;
