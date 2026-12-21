import { EventEmitter } from "node:events";
import { ROOM_CHANNEL } from "@inferazo/bots/web";
import { loadConfig, log, SYSTEM_TENANT } from "@inferazo/core";
import { systemScope } from "@inferazo/db";
import pg from "pg";

/**
 * One LISTEN connection per web process for the bot rooms. Writers (web and worker) call pg_notify
 * with ids only ({t: tenant, r: room}); each SSE stream subscribes to "<tenant>:<room>" here and
 * re-reads new messages under its own tenant with RLS, so nothing crosses tenants through this bus.
 */
const g = globalThis as unknown as { __izRoomBus?: EventEmitter; __izRoomListen?: Promise<void> };

export function roomBus(): EventEmitter {
  if (!g.__izRoomBus) {
    g.__izRoomBus = new EventEmitter();
    g.__izRoomBus.setMaxListeners(0);
  }
  // Outside any request's space scope: the connection outlives the request that happened to open it.
  g.__izRoomListen ??= systemScope(() => listen(g.__izRoomBus!));
  return g.__izRoomBus;
}

async function listen(bus: EventEmitter): Promise<void> {
  const connect = async (): Promise<void> => {
    const c = new pg.Client({ connectionString: loadConfig().databaseUrl });
    const retry = () => {
      c.removeAllListeners();
      c.end().catch(() => {});
      setTimeout(() => connect().catch(() => {}), 2000).unref();
    };
    c.on("error", retry);
    c.on("notification", (n) => {
      try {
        const p = JSON.parse(n.payload ?? "{}") as { t?: string; r?: string };
        if (p.t && p.r) bus.emit(`${p.t}:${p.r}`);
      } catch {}
    });
    try {
      await c.connect();
      await c.query(`LISTEN ${ROOM_CHANNEL}`);
    } catch (e) {
      log.warn("room listener could not connect", { tenant_id: SYSTEM_TENANT, error: (e as Error).message });
      retry();
    }
  };
  await connect();
}
