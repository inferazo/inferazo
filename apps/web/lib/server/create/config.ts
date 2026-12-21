import { tmpdir } from "node:os";
import path from "node:path";
import { dockerSocket } from "@inferazo/bots/docker";
import { loadConfig } from "@inferazo/core";
import {
  type Brand,
  createEnabled,
  createPerDay,
  createRenderMode,
  DEFAULT_BRAND,
  DockerRenderExecutor,
  FakeRenderExecutor,
  FONTS,
  LocalRenderExecutor,
  type RenderExecutor,
} from "@inferazo/create";
import { type Tx, tenantSettings } from "@inferazo/db";
import { eq } from "drizzle-orm";
import { getFeature } from "../features";

/**
 * Where Create runs and with what limits (docs/create.md).
 *
 * CREATE=0 turns it off. Inferazo Cloud runs it only with CREATE_IN_SAAS=1 (one render at a time per workspace).
 * Renders: CREATE_RENDER=docker (default when CREATE_RENDER_IMAGE is set; a container per render through the Docker
 * socket proxy), local (developers: the same code in a child process; needs Chromium and ffmpeg) or fake (tests).
 * CREATE_RENDER_DIR is the render scratch folder in this process (and CREATE_RENDER_VOLUME the named volume it is,
 * so render containers mount sub-folders of it).
 */
export function renderMode(env: Record<string, string | undefined> = process.env): "docker" | "local" | "fake" | null {
  return createRenderMode(env);
}

export function createRunsHere(env: Record<string, string | undefined> = process.env): boolean {
  return createEnabled(loadConfig().mode, env);
}

export function renderDir(env: Record<string, string | undefined> = process.env): string {
  return env.CREATE_RENDER_DIR || path.join(tmpdir(), "inferazo-render");
}

const g = globalThis as unknown as { __izRenderExecutor?: RenderExecutor };

export function executor(env: Record<string, string | undefined> = process.env): RenderExecutor {
  if (!g.__izRenderExecutor) {
    const m = renderMode(env);
    g.__izRenderExecutor =
      m === "fake"
        ? new FakeRenderExecutor()
        : m === "local"
          ? new LocalRenderExecutor()
          : new DockerRenderExecutor({
              image: env.CREATE_RENDER_IMAGE ?? "inferazo/media-render:latest",
              socketPath: dockerSocket(),
              memoryMb: Number(env.CREATE_RENDER_MEMORY_MB ?? 4096),
              cpus: Number(env.CREATE_RENDER_CPUS ?? 2),
              volume: env.CREATE_RENDER_VOLUME || undefined,
              volumeDir: env.CREATE_RENDER_VOLUME ? renderDir(env) : undefined,
            });
  }
  return g.__izRenderExecutor;
}

/** For tests: swap the executor. */
export function setExecutor(e: RenderExecutor | undefined): void {
  g.__izRenderExecutor = e;
}

export const renderTimeoutMs = () => Number(process.env.CREATE_RENDER_MINUTES ?? 10) * 60_000;

export interface CreateLimits {
  /** Renders at once per workspace (admin-set on an install; Inferazo Cloud is fixed at 1). */
  concurrency: number;
  maxConcurrency: number;
  /** New creations and changes a day per workspace on Inferazo Cloud (0 = no limit on an install). */
  perDay: number;
  /** Narration and made pictures allowed. */
  narration: boolean;
  pictures: boolean;
  uploadMb: number;
}

export interface CreateFeatureConfig extends Record<string, unknown> {
  concurrency?: number;
  narration?: boolean;
  pictures?: boolean;
}

export function defaultConcurrency(): number {
  return loadConfig().mode === "saas" ? 1 : Math.max(1, Number(process.env.CREATE_RENDER_DEFAULT ?? 2));
}

export function maxConcurrency(): number {
  return loadConfig().mode === "saas" ? 1 : Math.max(1, Number(process.env.CREATE_RENDER_MAX ?? 4));
}

export async function limitsFor(tx: Tx, tenantId: string): Promise<CreateLimits> {
  const c = (await getFeature<CreateFeatureConfig>(tx, tenantId, "create")).config;
  const saas = loadConfig().mode === "saas";
  const max = maxConcurrency();
  return {
    concurrency: saas ? 1 : Math.min(max, Math.max(1, Math.floor(Number(c.concurrency ?? defaultConcurrency())))),
    maxConcurrency: max,
    perDay: createPerDay(loadConfig().mode, process.env),
    narration: c.narration !== false,
    pictures: c.pictures !== false,
    uploadMb: saas ? 200 : 500,
  };
}

export interface BrandConfig extends Record<string, unknown> {
  colors?: [string, string];
  font?: string;
  /** A Create upload (picture) used as the logo. */
  logoAssetId?: string | null;
}

const HEX = /^#[0-9a-fA-F]{6}$/;

/** The workspace's brand, cleaned (anything odd falls back to the defaults). */
export function cleanBrand(c: Partial<BrandConfig>): {
  colors: [string, string];
  font: Brand["font"];
  logoAssetId: string | null;
} {
  const colors: [string, string] =
    Array.isArray(c.colors) && HEX.test(String(c.colors[0])) && HEX.test(String(c.colors[1]))
      ? [String(c.colors[0]).toLowerCase(), String(c.colors[1]).toLowerCase()]
      : DEFAULT_BRAND.colors;
  const font = (FONTS as readonly string[]).includes(String(c.font)) ? (c.font as Brand["font"]) : DEFAULT_BRAND.font;
  const logoAssetId =
    typeof c.logoAssetId === "string" && /^[A-Za-z0-9-]{8,64}$/.test(c.logoAssetId) ? c.logoAssetId : null;
  return { colors, font, logoAssetId };
}

/**
 * Create's brand. Until an admin sets one under Ask → Create → Brand, the colours come from the workspace's look for
 * files (Docs, tenant_settings.doc_brand), so carousels match the workspace's Word and PDF files. The fonts differ on
 * purpose: files use office fonts, Create only open fonts it can embed.
 */
export async function brandFor(tx: Tx, tenantId: string) {
  const own = (await getFeature<BrandConfig>(tx, tenantId, "brand")).config;
  if (Array.isArray(own.colors)) return cleanBrand(own);
  const [t] = await tx
    .select({ b: tenantSettings.docBrand })
    .from(tenantSettings)
    .where(eq(tenantSettings.tenantId, tenantId));
  return cleanBrand(t?.b ? { ...own, colors: [t.b.color, t.b.accent] } : own);
}
