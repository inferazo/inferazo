"use client";
import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/client";
import { askConfirm } from "@/lib/in-page-dialog";
import { confirmSwitchOff } from "@/lib/packs";
import { type CardResult, type Pack, PackCard } from "./pack-card";

/**
 * Packs (S.packs). Packs add features; industry packs set the workspace up for one kind of office. Each card has
 * one control that shows its state and runs the test-then-switch-on flow in place, with the result on the card.
 */
export default function Packs() {
  const [packs, setPacks] = useState<Pack[]>([]);
  const [canManage, setCanManage] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [busy, setBusy] = useState<{ id: string; on: boolean } | null>(null);
  const [results, setResults] = useState<Record<string, CardResult>>({});
  const [err, setErr] = useState("");
  const load = useCallback(async () => {
    const r = await api<{ packs: Pack[]; canManage: boolean }>("/api/packs");
    setPacks(r.packs);
    setCanManage(r.canManage);
  }, []);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [load]);

  const name = (id: string) => packs.find((x) => x.id === id)?.name ?? id;

  async function switchPack(p: Pack, on: boolean) {
    if (
      !on &&
      !(await confirmSwitchOff(p.id, (t) => askConfirm({ message: t, confirmLabel: "Switch off", danger: true })))
    )
      return;
    setBusy({ id: p.id, on });
    setResults(({ [p.id]: _, ...rest }) => rest);
    try {
      if (on) {
        const r = await api<{ installed: string[]; checks: { pack: string; result: { detail: string } }[] }>(
          `/api/packs/${p.id}`,
          { method: "POST" },
        );
        const others = r.installed.filter((id) => id !== p.id);
        const test = r.checks.find((c) => c.pack === p.id)?.result.detail ?? r.checks[0]?.result.detail;
        const parts = [`Switched on${test ? ` (test passed: ${test})` : ""}.`];
        if (others.length) parts.push(`Also switched on: ${others.map(name).join(", ")}.`);
        if (p.kind === "industry") {
          const a = p.adds;
          const added = [
            a.bots.length && `${a.bots.length} bot preset${a.bots.length > 1 ? "s" : ""}`,
            a.prompts.length && `${a.prompts.length} saved prompt${a.prompts.length > 1 ? "s" : ""}`,
            a.templates.length && `${a.templates.length} template${a.templates.length > 1 ? "s" : ""}`,
            Object.keys(a.settings).length && "its settings",
          ].filter(Boolean);
          if (added.length) parts.push(`Added ${added.join(", ")}.`);
        }
        if (!r.installed.length) parts.splice(0, parts.length, "It was already on.");
        setResults((x) => ({ ...x, [p.id]: { ok: true, text: parts.join(" ") } }));
      } else {
        await api(`/api/packs/${p.id}`, { method: "DELETE" });
        setResults((x) => ({ ...x, [p.id]: { ok: true, text: "Switched off. Records already stored are kept." } }));
      }
      await load();
    } catch (x) {
      setResults((r) => ({ ...r, [p.id]: { ok: false, text: (x as Error).message } }));
    }
    setBusy(null);
  }

  return (
    <>
      <h1>Packs</h1>
      <p>Packs add features. Industry packs set the workspace up for one kind of office.</p>
      <p className="note">
        Switching a pack on runs a quick test with the workspace's model first; it only switches on if the test passes.
        {!canManage && " Only workspace admins can switch packs on or off."}
      </p>
      {err && <p className="err">{err}</p>}
      {(["core", "industry"] as const).map((k) => (
        <section key={k}>
          <h2 style={{ marginTop: 22 }}>{k === "core" ? "Packs" : "Industry packs"}</h2>
          <div className="cards">
            {packs
              .filter((p) => p.kind === k)
              .map((p) => (
                <PackCard
                  key={p.id}
                  pack={p}
                  all={packs}
                  canManage={canManage}
                  busy={busy?.id === p.id ? (busy.on ? "on" : "off") : null}
                  anyBusy={busy !== null}
                  result={results[p.id] ?? null}
                  open={open === p.id}
                  onToggle={() => setOpen(open === p.id ? null : p.id)}
                  onSwitch={(on) => switchPack(p, on)}
                />
              ))}
          </div>
        </section>
      ))}
    </>
  );
}
