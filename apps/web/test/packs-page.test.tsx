import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { type Pack, PackCard } from "../app/(app)/packs/pack-card";
import { confirmSwitchOff, PACKS, packById, removeWarning, whatYouGet } from "../lib/packs";

vi.mock("next/link", () => ({ default: (p: any) => <a href={p.href}>{p.children}</a> }));

function pack(id: string, over: Partial<Pack> = {}): Pack {
  const d = packById(id)!;
  return {
    id,
    name: d.name,
    kind: d.kind,
    version: d.version,
    description: d.description,
    offLine: d.offLine,
    includes: d.includes,
    available: !d.unavailable,
    unavailable: d.unavailable ?? null,
    builtIn: d.builtIn ?? null,
    installed: false,
    installedAt: null,
    installedVersion: null,
    check: null,
    includedBy: null,
    adds: { bots: d.bots, prompts: d.prompts, templates: d.templates, settings: d.settings },
    items: [],
    ...over,
  };
}

const card = (p: Pack, o: { canManage?: boolean; busy?: "on" | "off" | null; open?: boolean } = {}) =>
  renderToStaticMarkup(
    <PackCard
      pack={p}
      all={PACKS.map((x) => pack(x.id))}
      canManage={o.canManage ?? true}
      busy={o.busy ?? null}
      anyBusy={!!o.busy}
      result={null}
      open={o.open ?? false}
      onToggle={() => {}}
      onSwitch={() => {}}
    />,
  );

describe("Packs page cards", () => {
  it("an off pack has one Switch on control and says where it appears; no Add pill", () => {
    const html = card(pack("scribe"));
    expect(html).toContain('data-action="switch-on"');
    expect(html).toContain("Adds the Scribe tab in Ask");
    expect(html).not.toMatch(/>Add</);
    expect(html).not.toContain('data-action="switch-off"');
  });
  it("an on pack shows On, Switch off and a Go to link", () => {
    const html = card(pack("invoices", { installed: true }));
    expect(html).toContain("On ✓");
    expect(html).toContain('data-action="switch-off"');
    expect(html).toContain('href="/packs/invoices"');
  });
  it("Document Q&A is always on, with no switch", () => {
    const html = card(pack("docqa"));
    expect(html).toContain("Always on");
    expect(html).not.toContain("data-action");
    expect(html).not.toContain("Available");
  });
  it("members see no switch", () => {
    expect(card(pack("email"), { canManage: false })).not.toContain("data-action");
  });
  it("switching on shows progress on the card", () => {
    expect(card(pack("email"), { busy: "on" })).toContain("Testing, then switching on");
  });
  it("industry packs have one set-up action and a what-you-get list; details open inside the card", () => {
    const html = card(pack("clinic"), { open: true });
    expect(html).toContain("Set up for a clinic");
    expect(html).toContain("Turns on Clinical notes and Email triage");
    expect(html).toContain('id="pack-clinic-details"');
    expect(html).toContain("pack-card open");
    expect(whatYouGet(packById("accounting")!).join(" ")).toMatch(/Turns on Invoice extraction/);
  });
});

describe("switching a pack off asks first", () => {
  it("does nothing when the person cancels, and says what is kept", () => {
    const asked: string[] = [];
    expect(
      confirmSwitchOff("invoices", (t) => {
        asked.push(t);
        return false;
      }),
    ).toBe(false);
    expect(asked[0]).toMatch(/^Switch off Invoice extraction\?/);
    expect(asked[0]).toMatch(/Invoices already read, their files and past exports are kept/);
    expect(confirmSwitchOff("invoices", () => true)).toBe(true);
    expect(confirmSwitchOff("nope", () => true)).toBe(false);
    expect(removeWarning("scribe")).toMatch(/Notes already written are kept/);
  });
});
