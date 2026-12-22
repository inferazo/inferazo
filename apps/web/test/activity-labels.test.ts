import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { ACTIONS, actionLabel, describeDetail, formatBytes, formatUsd, humanise } from "../lib/activity-labels";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

function sources(dir: string, out: string[] = []): string[] {
  for (const f of readdirSync(dir)) {
    if (f === "node_modules" || f === ".next" || f === "test" || f === "dist") continue;
    const p = path.join(dir, f);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (/\.(ts|tsx)$/.test(f)) out.push(p);
  }
  return out;
}

describe("activity log labels", () => {
  it("every event the app logs has a plain-language label", () => {
    const files = [...sources(path.join(root, "apps")), ...sources(path.join(root, "packages"))];
    const found = new Set<string>();
    const re =
      /(?:action:\s*|audit\([a-zA-Z]+,\s*|\?\s*|:\s*)"((?:auth|document|ask|model|tenant|member|admin|connector|bot|routine|room|scribe|voice|media|invoice|code|backup|update|report|pack|computer|memory|search|research|page|approval|skill|library|app|doc|vault|form|create|task|contact|remote|space|team|data)\.[a-z_.]+)"/g;
    for (const f of files) for (const m of readFileSync(f, "utf8").matchAll(re)) found.add(m[1]!);
    // Routine triggers, not logged events.
    for (const t of ["document.new", "email.new"]) found.delete(t);
    // The hosted service's address in visible text ("app.inferazo.com"), not an event.
    found.delete("app.inferazo.com");
    expect(found.size).toBeGreaterThan(60);
    const missing = [...found].filter((a) => !ACTIONS[a]).sort();
    expect(missing).toEqual([]);
  });

  it("details are words, with units, and never internal keys", () => {
    const s = describeDetail("admin.settings_change", { logPromptText: true, askModel: "qwen/qwen4-35b-a3b" }).join(
      " · ",
    );
    expect(s).toBe("Keep question text in the log: On · Model for Ask: qwen/qwen4-35b-a3b");
    expect(describeDetail("ask.question", { mode: "documents", answer: "general_fallback", sources_found: 4 })).toEqual(
      ["Mode: Documents", "Answer: General answer (documents didn't cover it)", "Passages found: 4"],
    );
    expect(describeDetail("document.upload", { size: 47076, filename: "scan.png" })).toEqual([
      "Size: 46 KB",
      "File: scan.png",
    ]);
    expect(describeDetail("x.y", { mode: "saas" })).toEqual(["Mode: app.inferazo.com"]);
    expect(describeDetail("media.generate", { costUsd: 0.0039, runId: "r1" })).toEqual(["Cost: $0.0039"]);
    expect(actionLabel("admin.setup", { step: 2 })).toBe("Setup wizard: went to step 2 of 4");
    expect(actionLabel("admin.setup", { completedAt: "2026-12-17" })).toBe("Finished the setup wizard");
    expect(actionLabel("widget.made_new")).toBe("Widget: made new");
    expect(humanise("sources_found")).toBe("Sources found");
    expect(formatBytes(86)).toBe("86 bytes");
    expect(formatUsd(0.004)).toBe("$0.004");
    expect(formatUsd(0.25)).toBe("$0.25");
    expect(formatUsd(1.5)).toBe("$1.50");
  });
});
