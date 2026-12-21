/**
 * robots.txt (RFC 9309) for the pages a bot's computer opens on its own. The agent loop asks before an open_url the
 * bot chose itself (not the person's start address or an address written in the task: a person's direct
 * instruction to open a page is theirs to give); the egress proxy fetches the file for it (GET /__robots), under the
 * desktop's own site policy and address checks.
 *
 * Rules: the group for our product token ("InferazoBot") if there is one, else "*"; the longest matching Allow or
 * Disallow wins, Allow on a tie; "*" matches any run of characters and a final "$" anchors the end. A missing or
 * unreadable file means no rules (crawlers treat 4xx as "allowed"; an unreachable file is not taken as "disallow
 * everything" because a person's task should not fail on a flaky server — the per-site page pace still applies).
 */
export const ROBOTS_AGENT = "InferazoBot";

export interface RobotsRule {
  allow: boolean;
  path: string;
}

export function parseRobots(text: string, agent = ROBOTS_AGENT): RobotsRule[] {
  const groups: { agents: string[]; rules: RobotsRule[] }[] = [];
  let cur: { agents: string[]; rules: RobotsRule[] } | null = null;
  let lastWasAgent = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.replace(/#.*$/, "").trim();
    const m = /^([A-Za-z-]+)\s*:\s*(.*)$/.exec(line);
    if (!m) continue;
    const key = (m[1] ?? "").toLowerCase();
    const value = (m[2] ?? "").trim();
    if (key === "user-agent") {
      if (!cur || !lastWasAgent) {
        cur = { agents: [], rules: [] };
        groups.push(cur);
      }
      cur.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!cur || (key !== "allow" && key !== "disallow")) continue;
    // "Disallow:" with no path allows everything: no rule.
    if (!value) continue;
    cur.rules.push({ allow: key === "allow", path: value });
  }
  const me = agent.toLowerCase();
  const mine = groups.filter((g) => g.agents.some((a) => a !== "*" && me.includes(a)));
  const chosen = mine.length ? mine : groups.filter((g) => g.agents.includes("*"));
  return chosen.flatMap((g) => g.rules);
}

function pattern(path: string): RegExp {
  const end = path.endsWith("$");
  const body = (end ? path.slice(0, -1) : path)
    .split("*")
    .map((s) => s.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${body}${end ? "$" : ""}`);
}

/** May a page at this path (with its query) be opened under these rules? */
export function robotsAllows(rules: RobotsRule[], pathAndQuery: string): boolean {
  let best: RobotsRule | null = null;
  for (const r of rules) {
    if (!pattern(r.path).test(pathAndQuery)) continue;
    if (!best || r.path.length > best.path.length || (r.path.length === best.path.length && r.allow)) best = r;
  }
  return best ? best.allow : true;
}

/** The addresses a person wrote in the task (and the start address): opening those is their instruction. */
export function urlsIn(text: string): string[] {
  return [...text.matchAll(/https?:\/\/[^\s"'<>)]+/gi)].map((m) => m[0].replace(/[.,;:!?]+$/, ""));
}
