"use client";
import "./model-picker.css";
import { useEffect, useState } from "react";
import { api } from "@/lib/client";

/** One model a bot or routine may run on (GET /api/bots/models). */
export interface BotModelOption {
  id: string;
  name: string;
  model: string;
  sourceName: string;
  local: boolean;
  /** "Runs on your server" | "Runs on our cloud, zero data retention" | "Sent to OpenRouter, zero data retention" */
  where: string;
  /** Price per million tokens when metered; null on your own server. */
  cost: string | null;
}
export interface BotModels {
  options: BotModelOption[];
  defaultLabel: string;
  workspaceBackups: string[];
  /** A member whose admin limited the models members may pick. */
  restricted: boolean;
  all?: BotModelOption[];
  memberModels?: string[] | null;
}

/** The models this person may pick for a bot or routine, loaded once per mount. */
export function useBotModels(): BotModels | null {
  const [m, setM] = useState<BotModels | null>(null);
  useEffect(() => {
    let stop = false;
    api<BotModels>("/api/bots/models")
      .then((r) => !stop && setM(r))
      .catch(() => !stop && setM({ options: [], defaultLabel: "", workspaceBackups: [], restricted: false }));
    return () => {
      stop = true;
    };
  }, []);
  return m;
}

export const optionLine = (o: BotModelOption) => `${o.name} · ${o.where}${o.cost ? ` · ${o.cost}` : ""}`;

/**
 * A select of models: the empty choice first (Workspace default, or the bot's model for a routine, or no backup),
 * then each model with where it runs and its price. A saved value no longer on the list stays shown, marked, so
 * opening a form never changes it silently.
 */
export function ModelSelect(p: {
  id: string;
  models: BotModels | null;
  value: string | null;
  onChange: (v: string | null) => void;
  emptyLabel: string;
  disabled?: boolean;
  exclude?: string | null;
}) {
  const opts = (p.models?.options ?? []).filter((o) => o.id !== p.exclude);
  const known = !p.value || opts.some((o) => o.id === p.value);
  return (
    <select
      id={p.id}
      name={p.id}
      className="gs-pill gs-model"
      disabled={p.disabled || !p.models}
      value={p.value ?? ""}
      onChange={(e) => p.onChange(e.target.value || null)}
    >
      <option value="">{p.emptyLabel}</option>
      {!known && p.value && <option value={p.value}>{p.value.split("::")[1] ?? p.value} (no longer offered)</option>}
      {opts.map((o) => (
        <option key={o.id} value={o.id}>
          {optionLine(o)}
        </option>
      ))}
    </select>
  );
}

/** The line under a model picker: where the chosen model runs and what it costs. */
export function modelHint(models: BotModels | null, value: string | null, fallback: string): string {
  const o = value ? models?.options?.find((x) => x.id === value) : undefined;
  if (!o) return fallback;
  return `${o.where}${o.cost ? `. ${o.cost}` : ""}`;
}
