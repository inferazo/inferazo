import { log } from "@inferazo/core";
import {
  authenticate,
  createGroup,
  createUser,
  deleteGroup,
  deleteUser,
  getGroup,
  getUser,
  listGroups,
  listUsers,
  patchGroup,
  patchUser,
  replaceGroup,
  replaceUser,
  resourceTypes,
  SCHEMA,
  ScimError,
  schemas,
  scimBase,
  scimErrorResponse,
  scimJson,
  serviceProviderConfig,
} from "@/lib/server/scim";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ path: string[] }> };

async function body(req: Request): Promise<Record<string, unknown>> {
  try {
    const b = await req.json();
    if (!b || typeof b !== "object" || Array.isArray(b)) throw new Error("not an object");
    return b as Record<string, unknown>;
  } catch {
    throw new ScimError(400, "The body must be a JSON object", "invalidSyntax");
  }
}

function list(resources: unknown[]) {
  return {
    schemas: [SCHEMA.list],
    totalResults: resources.length,
    startIndex: 1,
    itemsPerPage: resources.length,
    Resources: resources,
  };
}

/** SCIM 2.0 endpoint of the workspace that owns the bearer token: /scim/v2/{Users,Groups,...}. */
async function route(req: Request, ctx: Ctx): Promise<Response> {
  try {
    const tenantId = await authenticate(req);
    const [kind, id, ...rest] = (await ctx.params).path;
    if (rest.length) throw new ScimError(404, "Not found");
    const q = new URL(req.url).searchParams;
    const m = req.method;
    if (kind === "ServiceProviderConfig" && m === "GET") return scimJson(serviceProviderConfig());
    if (kind === "ResourceTypes" && m === "GET") {
      const all = resourceTypes();
      if (!id) return scimJson(list(all));
      const one = all.find((r) => r.id === id);
      if (!one) throw new ScimError(404, "Not found");
      return scimJson(one);
    }
    if (kind === "Schemas" && m === "GET") {
      const all = schemas();
      if (!id) return scimJson(list(all));
      const one = all.find((r) => r.id === id);
      if (!one) throw new ScimError(404, "Not found");
      return scimJson(one);
    }
    if (kind === "Users") {
      if (!id && m === "GET") return scimJson(await listUsers(tenantId, q));
      if (!id && m === "POST") {
        const r = await createUser(tenantId, await body(req));
        return scimJson(r, 201, { location: `${scimBase()}/Users/${r.id}` });
      }
      if (id && m === "GET") return scimJson(await getUser(tenantId, id));
      if (id && m === "PUT") return scimJson(await replaceUser(tenantId, id, await body(req)));
      if (id && m === "PATCH") return scimJson(await patchUser(tenantId, id, await body(req)));
      if (id && m === "DELETE") {
        await deleteUser(tenantId, id);
        return scimJson(null, 204);
      }
    }
    if (kind === "Groups") {
      if (!id && m === "GET") return scimJson(await listGroups(tenantId, q));
      if (!id && m === "POST") {
        const r = await createGroup(tenantId, await body(req));
        return scimJson(r, 201, { location: `${scimBase()}/Groups/${r.id}` });
      }
      if (id && m === "GET") return scimJson(await getGroup(tenantId, id, q));
      if (id && m === "PUT") return scimJson(await replaceGroup(tenantId, id, await body(req)));
      if (id && m === "PATCH") {
        const r = await patchGroup(tenantId, id, await body(req));
        return scimJson(r);
      }
      if (id && m === "DELETE") {
        await deleteGroup(tenantId, id);
        return scimJson(null, 204);
      }
    }
    if (["Users", "Groups", "ServiceProviderConfig", "ResourceTypes", "Schemas"].includes(kind ?? ""))
      throw new ScimError(405, `${m} is not supported here`);
    throw new ScimError(404, "Not found");
  } catch (e) {
    if (e instanceof ScimError) return scimErrorResponse(e);
    log.error("scim request failed", { tenant_id: "-", error: (e as Error).message, stack: (e as Error).stack });
    return scimErrorResponse(new ScimError(500, "Internal error"));
  }
}

export const GET = route;
export const POST = route;
export const PUT = route;
export const PATCH = route;
export const DELETE = route;
