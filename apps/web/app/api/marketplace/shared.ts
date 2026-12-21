import { libraryItems, type Tx } from "@inferazo/db";
import { and, eq } from "drizzle-orm";
import { HttpError, notFound } from "@/lib/server/http";
import { type ItemRow, inferazoItem, itemTemplate, libraryVerdict, type Template } from "@/lib/server/library-catalog";

export interface Resolved {
  key: string;
  source: "inferazo" | "workspace" | "community";
  verified: boolean;
  template: Template;
  row?: ItemRow;
}

/**
 * "inferazo:<kind>:<slug>" (the signed catalog) or "workspace:<id>" (a shared or community item). Only approved
 * workspace items install; an Inferazo item installs only while its signature checks out.
 */
export async function resolveItem(tx: Tx, tenantId: string, key: string, forInstall: boolean): Promise<Resolved> {
  if (key.startsWith("inferazo:")) {
    const item = inferazoItem(key);
    if (!item) throw notFound();
    const v = libraryVerdict();
    const verified = v.ok && v.verified.has(item.id);
    if (forInstall && !verified)
      throw new HttpError(
        409,
        "This item failed its signature check, so it can't be installed as an Inferazo item",
        "unverified",
      );
    return { key, source: "inferazo", verified, template: item };
  }
  const m = /^workspace:([0-9a-f-]{36})$/i.exec(key);
  if (!m) throw notFound();
  const [row] = await tx
    .select()
    .from(libraryItems)
    .where(and(eq(libraryItems.tenantId, tenantId), eq(libraryItems.id, m[1]!)));
  if (!row) throw notFound();
  if (forInstall && row.status !== "approved")
    throw new HttpError(409, "An admin must approve this item before it can be installed", "not_approved");
  let template: Template;
  try {
    template = itemTemplate(row);
  } catch (e) {
    throw new HttpError(422, `This item is not valid: ${(e as Error).message}`);
  }
  return { key, source: row.source === "community" ? "community" : "workspace", verified: false, template, row };
}
