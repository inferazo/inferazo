/**
 * Structured JSON logs. Every line carries tenant_id ("-" for system lines that belong to no tenant),
 * so logs can be filtered or purged per tenant. No log line is ever sent anywhere but stdout.
 */
type Level = "debug" | "info" | "warn" | "error";
const order: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export const SYSTEM_TENANT = "-";

export interface LogFields {
  tenant_id: string;
  [k: string]: unknown;
}

function minLevel(): Level {
  const v = (process.env.LOG_LEVEL ?? "info") as Level;
  return v in order ? v : "info";
}

function write(level: Level, msg: string, fields: LogFields): void {
  if (order[level] < order[minLevel()]) return;
  const line = JSON.stringify({ time: new Date().toISOString(), level, msg, ...fields });
  if (level === "error" || level === "warn") process.stderr.write(`${line}\n`);
  else process.stdout.write(`${line}\n`);
}

export const log = {
  debug: (msg: string, f: LogFields) => write("debug", msg, f),
  info: (msg: string, f: LogFields) => write("info", msg, f),
  warn: (msg: string, f: LogFields) => write("warn", msg, f),
  error: (msg: string, f: LogFields) => write("error", msg, f),
};

export function tenantLogger(tenantId: string) {
  return {
    debug: (msg: string, f: Record<string, unknown> = {}) => write("debug", msg, { ...f, tenant_id: tenantId }),
    info: (msg: string, f: Record<string, unknown> = {}) => write("info", msg, { ...f, tenant_id: tenantId }),
    warn: (msg: string, f: Record<string, unknown> = {}) => write("warn", msg, { ...f, tenant_id: tenantId }),
    error: (msg: string, f: Record<string, unknown> = {}) => write("error", msg, { ...f, tenant_id: tenantId }),
  };
}
