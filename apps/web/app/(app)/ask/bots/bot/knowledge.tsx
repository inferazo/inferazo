"use client";
import Link from "next/link";
import { useCallback, useEffect, useMemo, useState } from "react";
import { api } from "@/lib/client";

interface Item {
  key: string;
  name: string;
  description: string;
  source: "builtin" | "workspace" | "personal" | "bot" | "pack" | "library" | "taught";
  enabled: boolean;
  scripts: number;
  warnings: string[];
  category?: string;
}

const GROUPS: { id: string; label: string; match: (i: Item) => boolean }[] = [
  { id: "bot", label: "This bot's own", match: (i) => i.source === "bot" },
  { id: "taught", label: "Taught tasks and site playbooks", match: (i) => i.source === "taught" },
  { id: "workspace", label: "Workspace", match: (i) => i.source === "workspace" },
  { id: "personal", label: "Yours", match: (i) => i.source === "personal" },
  { id: "pack", label: "From packs and the library", match: (i) => i.source === "pack" || i.source === "library" },
  { id: "builtin", label: "Built-in", match: (i) => i.source === "builtin" },
];

/**
 * A bot's Knowledge: the skills it may use, by where they come from, each with an on/off switch (admins). The bot's
 * prompt lists the names and descriptions of the switched-on ones; it reads a skill in full when one fits.
 */
export function KnowledgePanel({ botId, botName }: { botId: string; botName: string }) {
  const [items, setItems] = useState<Item[] | null>(null);
  const [canEdit, setCanEdit] = useState(false);
  const [q, setQ] = useState("");
  const [err, setErr] = useState("");
  const load = useCallback(async () => {
    const r = await api(`/api/bots/${botId}/skills`);
    setItems(r.skills);
    setCanEdit(r.canEdit);
  }, [botId]);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [load]);
  const shown = useMemo(() => {
    const w = q.trim().toLowerCase();
    return (items ?? []).filter((i) => !w || `${i.name} ${i.description}`.toLowerCase().includes(w));
  }, [items, q]);

  async function toggle(i: Item) {
    setErr("");
    setItems((xs) => xs?.map((x) => (x.key === i.key ? { ...x, enabled: !i.enabled } : x)) ?? null);
    try {
      await api(`/api/bots/${botId}/skills`, { method: "PUT", json: { key: i.key, enabled: !i.enabled } });
    } catch (e) {
      setErr((e as Error).message);
      await load().catch(() => {});
    }
  }

  if (!items) return <p className="note">{err || "Loading skills…"}</p>;
  const on = items.filter((i) => i.enabled).length;
  return (
    <div>
      <p className="note">
        {botName} uses {on} of {items.length} skills. It sees their names and descriptions and reads a skill in full
        when a request matches. <Link href="/ask/bots/skills">Write or import skills</Link>.
      </p>
      {err && <p className="err">{err}</p>}
      <input
        aria-label="Search this bot's skills"
        placeholder="Search skills"
        value={q}
        onChange={(e) => setQ(e.target.value)}
        style={{ width: "100%" }}
      />
      {GROUPS.map((g) => {
        const list = shown.filter(g.match);
        if (!list.length) return null;
        return (
          <div key={g.id} style={{ marginTop: 12 }}>
            <h4 style={{ margin: "6px 0" }}>
              {g.label} ({list.filter((i) => i.enabled).length}/{list.length})
            </h4>
            {list.map((i) => (
              <label key={i.key} className="row" style={{ gap: 8, alignItems: "flex-start", padding: "4px 0" }}>
                <input
                  type="checkbox"
                  checked={i.enabled}
                  disabled={!canEdit}
                  onChange={() => toggle(i)}
                  aria-label={`${i.name} on for ${botName}`}
                />
                <span>
                  <b>{i.name}</b>
                  {i.scripts > 0 && <span className="note"> · has scripts (sandbox only)</span>}
                  <div className="note">{i.description}</div>
                  {i.warnings
                    .filter((w) => !/locked sandbox/.test(w))
                    .map((w) => (
                      <div key={w} className="note am">
                        {w}
                      </div>
                    ))}
                </span>
              </label>
            ))}
          </div>
        );
      })}
    </div>
  );
}
