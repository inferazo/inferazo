import {
  botSkills,
  connectors,
  logActivity,
  packInstalls,
  packItems,
  type Tx,
  tenantSettings,
  withTenant,
} from "@inferazo/db";
import { DEFAULT_DOWNLOAD_TYPES } from "@inferazo/desk/file-types";
import { parseSkillMd } from "@inferazo/desk/playbooks";
import { and, eq, inArray } from "drizzle-orm";
import { installOrder, PACKS, type PackDef, packById, SAMPLE_INVOICE } from "../packs";
import type { TenantContext } from "./context";
import { getFeature, setFeature } from "./features";
import { HttpError } from "./http";
import { extractInvoice } from "./invoice-extract";
import { callModel } from "./invoices";
import { db } from "./services";

/**
 * Packs (S.packs): install and remove per tenant. Installing runs the pack's quick check on this server first
 * (the model answers; for invoice packs, the bundled sample invoice is read correctly), then applies settings,
 * stores prompts, templates and preset bots as pack_items, and records what it changed (with the values it
 * replaced) in pack_installs.applied, so removing the pack puts them back.
 */
export interface CheckResult {
  ok: boolean;
  check: PackDef["check"];
  detail: string;
  at: string;
}

export const PACK_CHECK_MAX_TOKENS = 32;

/** The check's verdict from the model's reply: what the model actually said, never "answered" on an empty reply. */
export function packCheckResult(check: PackDef["check"], at: string, text: string): CheckResult {
  const reply = text.trim();
  return reply
    ? { ok: true, check, at, detail: `The model replied: ${reply.slice(0, 80)}` }
    : { ok: false, check, at, detail: "The model returned an empty answer" };
}

export async function runPackCheck(ctx: TenantContext, p: PackDef): Promise<CheckResult> {
  const at = new Date().toISOString();
  try {
    if (p.check === "invoice_sample") {
      const r = await extractInvoice(
        (s, u) => callModel(ctx, "invoices", s, u, 1200, { noThinking: true }),
        SAMPLE_INVOICE.text,
      );
      const ok =
        r.x.invoiceNo === SAMPLE_INVOICE.expect.invoiceNo &&
        r.x.total === SAMPLE_INVOICE.expect.total &&
        r.x.tax === SAMPLE_INVOICE.expect.tax;
      return {
        ok,
        check: p.check,
        at,
        detail: ok
          ? "Sample invoice read correctly: number, tax and total"
          : `Sample invoice read wrong: number ${r.x.invoiceNo ?? "—"}, tax ${r.x.tax ?? "—"}, total ${r.x.total ?? "—"}`,
      };
    }
    // Thinking off and 32 tokens: with thinking on, Qwen4 35B-A3B on OpenRouter spent max_tokens 8 (and 64) entirely on
    // reasoning and returned no content (finish_reason "length"), so the check failed while saying "The model answered".
    // Tested on the live server 17 Dec 2026: reasoning off + max_tokens 16 -> "OK", finish_reason stop, 2 tokens.
    const text = await callModel(
      ctx,
      "ask",
      "You check that a server works. Reply with the single word OK.",
      "Ready?",
      PACK_CHECK_MAX_TOKENS,
      { noThinking: true },
    );
    return packCheckResult(p.check, at, text);
  } catch (e) {
    if (e instanceof HttpError && (e.status === 402 || e.code === "trial_ended")) throw e;
    if ((e as Error).name === "SpendCapReachedError") throw e;
    return { ok: false, check: p.check, at, detail: (e as Error).message.slice(0, 200) };
  }
}

export async function listPacks(ctx: TenantContext) {
  const [installs, items] = await withTenant(db(), ctx.tenantId, async (tx) => [
    await tx.select().from(packInstalls).where(eq(packInstalls.tenantId, ctx.tenantId)),
    await tx.select().from(packItems).where(eq(packItems.tenantId, ctx.tenantId)),
  ]);
  return PACKS.map((p) => {
    const i = installs.find((x) => x.packId === p.id);
    return {
      id: p.id,
      name: p.name,
      kind: p.kind,
      version: p.version,
      description: p.description,
      offLine: p.offLine,
      includes: p.includes,
      available: !p.unavailable,
      unavailable: p.unavailable ?? null,
      builtIn: p.builtIn ?? null,
      installed: !!i,
      installedAt: i?.installedAt ?? null,
      installedVersion: i?.version ?? null,
      check: (i?.applied?.check as CheckResult | undefined) ?? null,
      includedBy: (i?.applied?.includedBy as string | undefined) ?? null,
      adds: {
        bots: p.bots,
        prompts: p.prompts,
        templates: p.templates,
        settings: p.settings,
        createTemplates: (p.createTemplates ?? []).map((t) => ({ name: t.name, description: t.description })),
      },
      items: items.filter((x) => x.packId === p.id).map((x) => ({ id: x.id, kind: x.kind, name: x.name })),
    };
  });
}

/**
 * A pack's site playbooks, for every bot of the workspace (bot_skills, source "pack"). A playbook another pack
 * already added (the same name) is not added twice. Real third-party sites ship as drafts; our demo portal's are
 * drafts too until the first check passes (right away: next_check_at is now).
 */
async function addPackPlaybooks(tx: Tx, tenantId: string, p: PackDef, userId: string | null): Promise<number> {
  if (!p.playbooks?.length) return 0;
  const have = new Set(
    (
      await tx
        .select({ name: botSkills.name })
        .from(botSkills)
        .where(and(eq(botSkills.tenantId, tenantId), eq(botSkills.source, "pack")))
    ).map((r) => r.name),
  );
  let n = 0;
  for (const md of p.playbooks) {
    const d = parseSkillMd(md);
    if (have.has(d.name)) continue;
    have.add(d.name);
    await tx.insert(botSkills).values({
      id: crypto.randomUUID(),
      tenantId,
      botId: null,
      name: d.name,
      title: d.title,
      description: d.description,
      kind: d.kind,
      domains: d.domains,
      startUrl: d.startUrl,
      skillMd: md,
      allowed: d.allowed,
      status: "draft",
      source: "pack",
      packId: p.id,
      nextCheckAt: d.check.length ? new Date() : null,
      createdBy: userId,
    });
    n++;
  }
  return n;
}

/** Install a pack and the packs it includes (those not already on). Admins only (checked by the route). */
export async function installPack(ctx: TenantContext, id: string) {
  const root = packById(id);
  if (!root) throw new HttpError(404, "Not found");
  if (root.unavailable) throw new HttpError(409, root.unavailable, "pack_unavailable");
  const have = new Set(
    (
      await withTenant(db(), ctx.tenantId, (tx) =>
        tx.select({ id: packInstalls.packId }).from(packInstalls).where(eq(packInstalls.tenantId, ctx.tenantId)),
      )
    ).map((r) => r.id),
  );
  const todo = installOrder(id).filter((p) => !have.has(p.id) && !p.unavailable);
  if (!todo.length) return { installed: [], checks: [] };

  // Quick checks first: nothing is switched on unless every one passes.
  const checks: { pack: string; result: CheckResult }[] = [];
  const done = new Map<string, CheckResult>();
  for (const p of todo) {
    const key = p.check;
    const r = done.get(key) ?? (await runPackCheck(ctx, p));
    done.set(key, r);
    checks.push({ pack: p.id, result: r });
    if (!r.ok) {
      throw new HttpError(
        422,
        `${p.name} did not pass its test: ${r.detail}. Check Model sources and try again.`,
        "pack_check_failed",
      );
    }
  }

  await withTenant(db(), ctx.tenantId, async (tx) => {
    for (const p of todo) {
      const applied: Record<string, unknown> = {
        check: checks.find((c) => c.pack === p.id)?.result,
        ...(p.id !== id ? { includedBy: id } : {}),
      };
      const s = p.settings;
      if (s.emailCategories) {
        const rows = await tx.select().from(connectors).where(eq(connectors.tenantId, ctx.tenantId));
        const triage = rows.find((r) => r.usedBy.includes("email_triage"));
        if (triage) {
          applied.emailCategories = {
            connectorId: triage.id,
            previous: triage.config.triageCategories ?? null,
            set: s.emailCategories,
          };
          await tx
            .update(connectors)
            .set({ config: { ...triage.config, triageCategories: s.emailCategories }, updatedAt: new Date() })
            .where(and(eq(connectors.tenantId, ctx.tenantId), eq(connectors.id, triage.id)));
        } else {
          applied.emailCategories = { connectorId: null, pending: s.emailCategories };
        }
      }
      if (s.invoiceCategories || s.invoiceAccounts) {
        const cur = await getFeature(tx, ctx.tenantId, "invoices");
        applied.invoices = {
          previous: { categories: cur.config.categories ?? null, accounts: cur.config.accounts ?? null },
        };
        await setFeature(
          tx,
          ctx.tenantId,
          "invoices",
          {
            ...(s.invoiceCategories ? { categories: s.invoiceCategories } : {}),
            ...(s.invoiceAccounts ? { accounts: s.invoiceAccounts } : {}),
          },
          ctx.userId,
        );
      }
      if (s.computerDownloadTypes?.length) {
        // Agent computers may download these types too (the Clinic pack: DICOM). Uninstalling takes off only what
        // this pack added.
        const cur = await getFeature<{ types?: string[] }>(tx, ctx.tenantId, "computers");
        const before = Array.isArray(cur.config.types) ? cur.config.types : [...DEFAULT_DOWNLOAD_TYPES];
        const added = s.computerDownloadTypes.filter((t) => !before.includes(t));
        applied.computerDownloadTypes = { added };
        if (added.length) await setFeature(tx, ctx.tenantId, "computers", { types: [...before, ...added] }, ctx.userId);
      }
      if (s.logPromptText !== undefined) {
        const [t] = await tx.select().from(tenantSettings).where(eq(tenantSettings.tenantId, ctx.tenantId));
        applied.logPromptText = { previous: t?.logPromptText ?? false, set: s.logPromptText };
        await tx
          .update(tenantSettings)
          .set({ logPromptText: s.logPromptText, updatedAt: new Date() })
          .where(eq(tenantSettings.tenantId, ctx.tenantId));
      }
      const items = [
        ...p.prompts.map((x) => ({ kind: "prompt", name: x.name, content: x.text, meta: {} })),
        ...p.templates.map((x) => ({ kind: "template", name: x.name, content: x.body, meta: {} })),
        ...p.bots.map((b) => ({
          kind: "bot",
          name: b.name,
          content: b.job,
          // Added to Bots when Bots (M4) are available; the preset is kept ready here.
          meta: {
            schedule: b.schedule,
            canReach: b.canReach,
            needsApproval: b.needsApproval,
            status: "waiting_for_bots",
          },
        })),
      ];
      if (items.length) {
        await tx
          .insert(packItems)
          .values(items.map((x) => ({ id: crypto.randomUUID(), tenantId: ctx.tenantId, packId: p.id, ...x })));
      }
      applied.items = items.length;
      const playbooks = await addPackPlaybooks(tx, ctx.tenantId, p, ctx.userId);
      if (playbooks) applied.playbooks = playbooks;
      await tx.insert(packInstalls).values({
        tenantId: ctx.tenantId,
        packId: p.id,
        version: p.version,
        applied,
        installedBy: ctx.userId,
      });
      await logActivity(tx, {
        tenantId: ctx.tenantId,
        actorId: ctx.userId,
        actorEmail: ctx.email,
        action: "pack.install",
        targetType: "pack",
        targetId: p.id,
        detail: { version: p.version, items: items.length, ...(p.id !== id ? { includedBy: id } : {}) },
      });
    }
  });
  return { installed: todo.map((p) => p.id), checks };
}

/**
 * Remove a pack: its prompts, templates and bot presets go; settings it changed go back to what they were,
 * unless someone changed them since. Invoices already read stay (they are the office's records).
 */
export async function uninstallPack(ctx: TenantContext, id: string) {
  if (!packById(id)) throw new HttpError(404, "Not found");
  await withTenant(db(), ctx.tenantId, async (tx) => {
    const [i] = await tx
      .select()
      .from(packInstalls)
      .where(and(eq(packInstalls.tenantId, ctx.tenantId), eq(packInstalls.packId, id)));
    if (!i) throw new HttpError(404, "This pack is not installed");
    const a = i.applied as Record<string, any>;
    if (a.emailCategories?.connectorId) {
      const [c] = await tx
        .select()
        .from(connectors)
        .where(and(eq(connectors.tenantId, ctx.tenantId), eq(connectors.id, a.emailCategories.connectorId)));
      if (c && JSON.stringify(c.config.triageCategories) === JSON.stringify(a.emailCategories.set)) {
        const { triageCategories: _t, ...rest } = c.config;
        const config = a.emailCategories.previous ? { ...rest, triageCategories: a.emailCategories.previous } : rest;
        await tx
          .update(connectors)
          .set({ config, updatedAt: new Date() })
          .where(and(eq(connectors.tenantId, ctx.tenantId), eq(connectors.id, c.id)));
      }
    }
    if (a.invoices?.previous) {
      const prev = a.invoices.previous;
      await setFeature(
        tx,
        ctx.tenantId,
        "invoices",
        { categories: prev.categories ?? undefined, accounts: prev.accounts ?? undefined },
        ctx.userId,
      );
    }
    if (a.computerDownloadTypes?.added?.length) {
      const cur = await getFeature<{ types?: string[] }>(tx, ctx.tenantId, "computers");
      const types = (Array.isArray(cur.config.types) ? cur.config.types : []).filter(
        (t) => !a.computerDownloadTypes.added.includes(t),
      );
      await setFeature(tx, ctx.tenantId, "computers", { types }, ctx.userId);
    }
    if (a.logPromptText) {
      const [t] = await tx.select().from(tenantSettings).where(eq(tenantSettings.tenantId, ctx.tenantId));
      if (t && t.logPromptText === a.logPromptText.set) {
        await tx
          .update(tenantSettings)
          .set({ logPromptText: a.logPromptText.previous, updatedAt: new Date() })
          .where(eq(tenantSettings.tenantId, ctx.tenantId));
      }
    }
    await tx.delete(packItems).where(and(eq(packItems.tenantId, ctx.tenantId), eq(packItems.packId, id)));
    await tx.delete(packInstalls).where(and(eq(packInstalls.tenantId, ctx.tenantId), eq(packInstalls.packId, id)));
    // Its playbooks go; one that another installed pack also lists comes back for that pack (as a draft).
    await tx
      .delete(botSkills)
      .where(and(eq(botSkills.tenantId, ctx.tenantId), eq(botSkills.source, "pack"), eq(botSkills.packId, id)));
    const others = await tx
      .select({ id: packInstalls.packId })
      .from(packInstalls)
      .where(eq(packInstalls.tenantId, ctx.tenantId));
    for (const o of others) {
      const def = packById(o.id);
      if (def) await addPackPlaybooks(tx, ctx.tenantId, def, ctx.userId);
    }
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "pack.uninstall",
      targetType: "pack",
      targetId: id,
      detail: {},
    });
  });
  return { removed: id };
}

/** A pack's stored prompts, templates and bot presets, with their text. */
export async function packItemsOf(ctx: TenantContext, id: string) {
  if (!packById(id)) throw new HttpError(404, "Not found");
  return withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(packItems)
      .where(and(eq(packItems.tenantId, ctx.tenantId), inArray(packItems.packId, [id]))),
  );
}
