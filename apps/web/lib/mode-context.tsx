"use client";
import { createContext, useContext } from "react";
import { type Mode, trialNote, type WhereOpts, type Work, whereItRuns } from "./privacy";

export interface ModeInfo {
  mode: Mode;
  /** saas: the workspace's text model id (OpenRouter). onprem: null. */
  model: string | null;
}

const Ctx = createContext<ModeInfo>({ mode: "onprem", model: null });

/** Set once by the app layout (server) so client pages know the mode without another request. */
export function ModeProvider(p: ModeInfo & { children: React.ReactNode }) {
  return <Ctx.Provider value={{ mode: p.mode, model: p.model }}>{p.children}</Ctx.Provider>;
}

export function useMode(): ModeInfo {
  return useContext(Ctx);
}

/** The privacy sentence for this page's work, from lib/privacy.ts. */
export function WhereItRuns(p: { work: Work; cloud?: boolean; className?: string }) {
  const { mode, model } = useMode();
  const o: WhereOpts = { model, cloud: p.cloud };
  return <p className={p.className ?? "note"}>{whereItRuns(mode, p.work, o)}</p>;
}

/** "Inferazo Cloud. Trial only: don't use real client data here." in saas; nothing on an install. */
export function TrialDataWarning() {
  const { mode } = useMode();
  const t = trialNote(mode);
  return t ? <p className="note am">{t}</p> : null;
}
