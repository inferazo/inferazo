/**
 * Migrations run as the owner role (DATABASE_OWNER_URL). They also create the app role the web app
 * connects as (DATABASE_URL): a login role without BYPASSRLS and without table ownership, so RLS applies.
 */
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import pg from "pg";

const here = path.dirname(fileURLToPath(import.meta.url));

export async function runMigrations(opts: { ownerUrl: string; appUser: string; appPassword: string }): Promise<void> {
  if (!/^[a-z_][a-z0-9_]*$/.test(opts.appUser)) throw new Error("APP_DB_USER must be a plain identifier");
  const pool = new pg.Pool({ connectionString: opts.ownerUrl, max: 1 });
  const client = await pool.connect();
  try {
    const pw = opts.appPassword.replace(/'/g, "''");
    await client.query(`DO $$ BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = '${opts.appUser}') THEN
        CREATE ROLE ${opts.appUser} LOGIN PASSWORD '${pw}';
      END IF;
    END $$;`);
    await client.query(
      `ALTER ROLE ${opts.appUser} WITH LOGIN PASSWORD '${pw}' NOSUPERUSER NOBYPASSRLS NOCREATEROLE NOCREATEDB`,
    );
  } finally {
    client.release();
  }
  await migrate(drizzle(pool), { migrationsFolder: path.join(here, "..", "migrations") });
  const c2 = await pool.connect();
  try {
    await c2.query(readFileSync(path.join(here, "rls.sql"), "utf8"));
    await c2.query(readFileSync(path.join(here, "functions.sql"), "utf8"));
    await c2.query(
      `GRANT EXECUTE ON FUNCTION claim_bot_job(), claim_bot_job(text[]), claim_due_routines(integer), expire_bot_approvals(), expire_form_requests(),
        bot_run_by_token(text), due_scribe_audio(), expired_uploads(), expired_live_sessions(), purge_activity_log(), verify_activity_log(),
        due_activity_forwards(), routine_by_hook(text), push_tenants(), bot_address_lookup(text),
        botmail_imap_tenants(), scim_user_blocked(text), chat_connection_tenant(text),
        chat_socket_connections(), chat_poll_connections(), meeting_calendar_tenants(), page_link_by_token(text),
        due_playbook_checks(), chat_sessions_to_resume(), spend_alert_tenants(), enabled_search_provider_kinds(),
        claim_create_job(integer), creation_by_share(text), claim_due_data_questions(integer),
        live_desk_computers(), queued_computer_sessions(integer), stale_bot_computers(integer),
        billing_tenant_by_subscription(text), trial_reminder_tenants(), due_account_deletions(), delete_due_workspace(text),
        cloud_desk_pair_code_tenant(text), cloud_desk_link_by_token(text), cloud_desk_open_runs(),
        encryption_jobs_to_resume(), encryption_pending_tenants(integer) TO ${opts.appUser}`,
    );
    await c2.query(`GRANT USAGE ON SCHEMA public TO ${opts.appUser}`);
    await c2.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${opts.appUser}`);
    await c2.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${opts.appUser}`);
    // The activity log is append-only for the app: it may add and read rows, never change or remove them (only
    // purge_activity_log() removes, by retention). The chain head is written only by the definer functions; the app
    // may read it (backups copy every tenant table).
    await c2.query(`REVOKE UPDATE, DELETE, TRUNCATE ON activity_log FROM ${opts.appUser}`);
    await c2.query(`REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON activity_chain FROM ${opts.appUser}`);
  } finally {
    c2.release();
    await pool.end();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const ownerUrl = process.env.DATABASE_OWNER_URL;
  if (!ownerUrl) {
    console.error("DATABASE_OWNER_URL is not set");
    process.exit(1);
  }
  runMigrations({
    ownerUrl,
    appUser: process.env.APP_DB_USER ?? "inferazo_app",
    appPassword: process.env.APP_DB_PASSWORD ?? "inferazo_app",
  })
    .then(() => console.log(JSON.stringify({ tenant_id: "-", level: "info", msg: "migrations applied" })))
    .catch((e) => {
      console.error(e);
      process.exit(1);
    });
}
