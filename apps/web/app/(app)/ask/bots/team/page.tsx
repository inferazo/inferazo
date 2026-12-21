"use client";
import { useCallback, useEffect, useState } from "react";
import { api } from "@/lib/client";

interface MapBot {
  id: string;
  name: string;
  department: string | null;
  teamRole: string;
  leadBotId: string | null;
  coordinator: boolean;
  enabled: boolean;
  profile: string;
}
interface TeamMap {
  departments: { name: string; lead: MapBot | null; bots: MapBot[] }[];
  others: MapBot[];
  canEdit: boolean;
}
interface ProposedBot {
  name: string;
  role: string;
  instructions: string;
  tools: Record<string, "read" | "read_write">;
  existingBotId?: string | null;
  template?: string | null;
}
interface Proposal {
  goal: string;
  department: string;
  lead: ProposedBot;
  members: ProposedBot[];
  source: "model" | "suggested";
}

const MIN = 2;
const MAX = 5;

/**
 * Team map: the bots of this space by department, each department under its lead, and "Goal -> team": write a goal,
 * get a proposed team (a lead and 2-5 bots, from existing bots, Library templates or new), edit it and accept it.
 */
export default function TeamPage() {
  const [map, setMap] = useState<TeamMap | null>(null);
  const [err, setErr] = useState("");
  const [goal, setGoal] = useState("");
  const [busy, setBusy] = useState(false);
  const [prop, setProp] = useState<Proposal | null>(null);
  const [done, setDone] = useState("");

  const load = useCallback(async () => setMap(await api<TeamMap>("/api/teams")), []);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [load]);

  const names = new Map(
    (map ? [...map.departments.flatMap((d) => [d.lead, ...d.bots]), ...map.others] : [])
      .filter(Boolean)
      .map((b) => [b!.id, b!.name]),
  );

  async function propose(e: React.FormEvent) {
    e.preventDefault();
    setErr("");
    setDone("");
    setBusy(true);
    try {
      setProp((await api<{ proposal: Proposal }>("/api/teams/propose", { method: "POST", json: { goal } })).proposal);
    } catch (x) {
      setErr((x as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function accept() {
    if (!prop) return;
    setErr("");
    setBusy(true);
    try {
      const r = await api<{ created: number; botIds: string[] }>("/api/teams", { method: "POST", json: prop });
      setDone(
        `Team ready: ${r.botIds.length} bots in ${prop.department || "the team"}, ${r.created} of them new. ` +
          `Ask "@${prop.lead.name}" or "@${prop.department}" in a room.`,
      );
      setProp(null);
      setGoal("");
      await load();
    } catch (x) {
      setErr((x as Error).message);
    } finally {
      setBusy(false);
    }
  }
  const setBot = (i: number, b: ProposedBot) =>
    prop && setProp(i < 0 ? { ...prop, lead: b } : { ...prop, members: prop.members.map((m, j) => (j === i ? b : m)) });

  function botCard(b: ProposedBot, i: number) {
    const id = i < 0 ? "lead" : `m${i}`;
    return (
      <div key={id} className="card">
        <div className="row" style={{ gap: 8, flexWrap: "wrap", alignItems: "end" }}>
          <div>
            <label className="lbl" htmlFor={`${id}-name`}>
              {i < 0 ? "Lead (coordinator)" : `Bot ${i + 1}`}
            </label>
            <input
              id={`${id}-name`}
              maxLength={40}
              value={b.name}
              disabled={!!b.existingBotId}
              onChange={(e) => setBot(i, { ...b, name: e.target.value })}
            />
          </div>
          <div>
            <label className="lbl" htmlFor={`${id}-role`}>
              Role
            </label>
            <input
              id={`${id}-role`}
              maxLength={60}
              value={b.role}
              onChange={(e) => setBot(i, { ...b, role: e.target.value })}
            />
          </div>
          {b.existingBotId && <span className="pill ok">Existing bot</span>}
          {b.template && <span className="pill">From the Library: {b.template}</span>}
          {i >= 0 && prop && prop.members.length > MIN && (
            <button
              type="button"
              className="btn small"
              onClick={() => setProp({ ...prop, members: prop.members.filter((_, j) => j !== i) })}
            >
              Remove
            </button>
          )}
        </div>
        {b.existingBotId ? (
          <p className="note">Keeps its own job and apps; it joins the team and reports to the lead.</p>
        ) : (
          <>
            <label className="lbl" htmlFor={`${id}-job`}>
              Its job
            </label>
            <textarea
              id={`${id}-job`}
              rows={3}
              maxLength={2000}
              value={b.instructions}
              onChange={(e) => setBot(i, { ...b, instructions: e.target.value })}
            />
          </>
        )}
        <p className="note">
          Apps:{" "}
          {Object.entries(b.tools)
            .map(([k, v]) => `${k} (${v === "read" ? "read only" : "read and write"})`)
            .join(", ") || "none"}
          . Change them later on the bot's page.
        </p>
      </div>
    );
  }

  return (
    <>
      <h1>Team map</h1>
      <p className="note">
        The bots of this space by department, each under its lead. A coordinator splits a request, hands the pieces to
        its team and writes one answer; every hand-off is in the activity log and each bot keeps its own tools,
        approvals and spend. In a room, "@Department" goes to that department's lead.
      </p>
      {err && (
        <p className="err" role="alert">
          {err}
        </p>
      )}
      {done && (
        <p className="card" role="status">
          {done}
        </p>
      )}
      {map && !map.departments.length && !map.others.length && <p>No bots in this space yet.</p>}
      <div className="row" style={{ gap: 12, flexWrap: "wrap", alignItems: "start" }}>
        {map?.departments.map((d) => (
          <section key={d.name} className="card" aria-label={`Department ${d.name}`} style={{ minWidth: 240 }}>
            <h2>{d.name}</h2>
            {d.lead && (
              <p>
                <b>{d.lead.name}</b>
                {d.lead.teamRole ? ` · ${d.lead.teamRole}` : ""}{" "}
                {d.lead.coordinator && <span className="pill ok">Lead</span>}
              </p>
            )}
            <ul>
              {d.bots.map((b) => (
                <li key={b.id}>
                  {b.name}
                  {b.teamRole ? ` · ${b.teamRole}` : ""}
                  {b.leadBotId && b.leadBotId !== d.lead?.id && names.get(b.leadBotId)
                    ? ` (reports to ${names.get(b.leadBotId)})`
                    : ""}
                  {!b.enabled && " (switched off)"}
                </li>
              ))}
            </ul>
            <p className="note">
              @{d.name} goes to {d.lead?.name ?? "nobody yet"}.
            </p>
          </section>
        ))}
        {!!map?.others.length && (
          <section className="card" aria-label="Not in a department" style={{ minWidth: 240 }}>
            <h2>Not in a department</h2>
            <ul>
              {map.others.map((b) => (
                <li key={b.id}>
                  {b.name}
                  {b.coordinator ? " · coordinator" : ""}
                </li>
              ))}
            </ul>
          </section>
        )}
      </div>

      {map?.canEdit && (
        <>
          <h2>Goal → team</h2>
          <form className="card" onSubmit={propose}>
            <label className="lbl" htmlFor="goal">
              What should the team get done?
            </label>
            <textarea
              id="goal"
              rows={2}
              maxLength={1000}
              placeholder="e.g. Close the books every month and chase customers who pay late"
              value={goal}
              onChange={(e) => setGoal(e.target.value)}
            />
            <button type="submit" className="btn" disabled={busy || goal.trim().length < 8}>
              Propose a team
            </button>
            <p className="note">Nothing is made until you accept. New bots are made in the space you are working in.</p>
          </form>
          {prop && (
            <section aria-label="Proposed team">
              <h3>Proposed team</h3>
              <p className="note">
                {prop.source === "model"
                  ? "Written by your Ask model. Edit anything before you accept."
                  : "Built from your goal's words and the Library (the model could not answer). Edit anything before you accept."}
              </p>
              <label className="lbl" htmlFor="dept">
                Department
              </label>
              <input
                id="dept"
                maxLength={40}
                value={prop.department}
                onChange={(e) => setProp({ ...prop, department: e.target.value })}
              />
              {botCard(prop.lead, -1)}
              {prop.members.map((m, i) => botCard(m, i))}
              {prop.members.length < MAX && (
                <button
                  type="button"
                  className="btn g small"
                  onClick={() =>
                    setProp({
                      ...prop,
                      members: [
                        ...prop.members,
                        { name: "", role: "", instructions: "", tools: { workspace: "read" } },
                      ],
                    })
                  }
                >
                  Add a bot
                </button>
              )}
              <div className="row" style={{ gap: 8 }}>
                <button type="button" className="btn" disabled={busy} onClick={accept}>
                  Accept and make the team
                </button>
                <button type="button" className="btn g" onClick={() => setProp(null)}>
                  Discard
                </button>
              </div>
            </section>
          )}
        </>
      )}
    </>
  );
}
