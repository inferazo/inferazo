-- Cross-tenant entry points for the bot worker (milestone 4). Everything else runs under RLS with
-- app.tenant_id set. These functions run as their owner (the migration role, the database superuser in
-- every compose file), return only ids, and are the only way the app role sees rows of more than one
-- tenant. Applied idempotently after migrations, like rls.sql.

-- Claim the next queued job (any tenant). SKIP LOCKED lets several workers share the queue.
CREATE OR REPLACE FUNCTION claim_bot_job()
RETURNS TABLE (id text, tenant_id text, kind text, ref_id text, attempts integer)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  UPDATE bot_jobs j SET status = 'running', locked_at = now(), attempts = j.attempts + 1
  WHERE j.id = (
    SELECT q.id FROM bot_jobs q WHERE q.status = 'queued' AND q.run_at <= now()
    ORDER BY q.run_at LIMIT 1 FOR UPDATE SKIP LOCKED
  )
  RETURNING j.id, j.tenant_id, j.kind, j.ref_id, j.attempts;
$$;

-- The same, for a worker that runs only some kinds of job: it never takes a job it has no handler for. A worker that
-- took one marked it failed for good, so an app worker without the scribe handler (or an older image mid-deploy) lost
-- Scribe notes that the full worker would have drafted. claim_bot_job() stays for workers still on the old code.
CREATE OR REPLACE FUNCTION claim_bot_job(kinds text[])
RETURNS TABLE (id text, tenant_id text, kind text, ref_id text, attempts integer)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  UPDATE bot_jobs j SET status = 'running', locked_at = now(), attempts = j.attempts + 1
  WHERE j.id = (
    SELECT q.id FROM bot_jobs q WHERE q.status = 'queued' AND q.run_at <= now() AND q.kind = ANY(kinds)
    ORDER BY q.run_at LIMIT 1 FOR UPDATE SKIP LOCKED
  )
  RETURNING j.id, j.tenant_id, j.kind, j.ref_id, j.attempts;
$$;

-- Routines whose schedule is due. Each claimed routine is pushed 5 minutes ahead at once, so another
-- worker cannot claim it again; the worker then writes the real next time under the tenant's RLS.
CREATE OR REPLACE FUNCTION claim_due_routines(lim integer)
RETURNS TABLE (id text, tenant_id text)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  UPDATE routines r SET next_run_at = now() + interval '5 minutes'
  WHERE r.id IN (
    SELECT q.id FROM routines q
    WHERE q.enabled AND q.trigger IN ('schedule', 'email.new', 'watch.folder', 'watch.url') AND q.next_run_at IS NOT NULL AND q.next_run_at <= now()
      -- Pause all (Routines page): nothing of a paused workspace is claimed; next_run_at stays, so it runs when resumed.
      AND NOT EXISTS (SELECT 1 FROM tenant_settings ts WHERE ts.tenant_id = q.tenant_id AND ts.routines_paused)
    ORDER BY q.next_run_at LIMIT lim FOR UPDATE SKIP LOCKED
  )
  RETURNING r.id, r.tenant_id;
$$;

-- Approvals nobody answered in time (any tenant): marked expired; the worker closes their runs.
CREATE OR REPLACE FUNCTION expire_bot_approvals()
RETURNS TABLE (id text, tenant_id text, run_id text)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  UPDATE bot_approvals a SET status = 'expired', decided_at = now()
  WHERE a.status = 'pending' AND a.expires_at < now()
  RETURNING a.id, a.tenant_id, a.run_id;
$$;

-- Secure forms (any tenant): filled values are wiped 10 minutes after filling; a form nobody filled in time expires.
-- Returns the forms that expired unfilled, so the worker can tell their bot runs.
CREATE OR REPLACE FUNCTION expire_form_requests()
RETURNS TABLE (id text, tenant_id text, run_id text, session_id text)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  WITH wiped AS (
    UPDATE form_requests f SET values_enc = NULL, status = CASE WHEN f.status = 'filled' THEN 'expired' ELSE f.status END
    WHERE f.values_enc IS NOT NULL AND f.expires_at < now()
    RETURNING f.id
  )
  UPDATE form_requests f SET status = 'expired'
  WHERE f.status = 'pending' AND f.expires_at < now()
  RETURNING f.id, f.tenant_id, f.run_id, f.session_id;
$$;

-- The broker learns a run's tenant from the sandbox's run token (sha256), nothing else.
CREATE OR REPLACE FUNCTION bot_run_by_token(hash text)
RETURNS TABLE (id text, tenant_id text)
LANGUAGE sql SECURITY DEFINER SET search_path = public STABLE AS $$
  SELECT r.id, r.tenant_id FROM bot_runs r WHERE r.token_hash = hash AND r.status = 'running';
$$;

-- Scribe audio older than its delete time (any tenant), for the daily clean-up.
CREATE OR REPLACE FUNCTION due_scribe_audio()
RETURNS TABLE (id text, tenant_id text)
LANGUAGE sql SECURITY DEFINER SET search_path = public STABLE AS $$
  SELECT s.id, s.tenant_id FROM scribe_notes s
  WHERE s.audio_key IS NOT NULL AND s.audio_delete_at IS NOT NULL AND s.audio_delete_at < now();
$$;

-- Chunked uploads left unfinished past their expiry (any tenant): their parts are deleted by the sweep.
CREATE OR REPLACE FUNCTION expired_uploads()
RETURNS TABLE (id text, tenant_id text)
LANGUAGE sql SECURITY DEFINER SET search_path = public STABLE AS $$
  SELECT u.id, u.tenant_id FROM uploads u WHERE u.status = 'open' AND u.expires_at < now() LIMIT 500;
$$;

-- Scribe "Record now" sessions left open a day with nothing arriving (the tab was closed for good), any tenant.
CREATE OR REPLACE FUNCTION expired_live_sessions()
RETURNS TABLE (id text, tenant_id text)
LANGUAGE sql SECURITY DEFINER SET search_path = public STABLE AS $$
  SELECT s.id, s.tenant_id FROM scribe_live_sessions s
  WHERE s.status = 'open' AND s.updated_at < now() - interval '24 hours' LIMIT 500;
$$;

-- An incoming webhook names its trigger only by the secret token in its URL (sha256 here), nothing else.
CREATE OR REPLACE FUNCTION routine_by_hook(hash text)
RETURNS TABLE (id text, tenant_id text)
LANGUAGE sql SECURITY DEFINER SET search_path = public STABLE AS $$
  SELECT r.id, r.tenant_id FROM routines r WHERE r.hook_token_hash = hash AND r.trigger = 'webhook';
$$;

-- Workspaces with phone push subscriptions (the web app's push loop then works inside each one under RLS).
CREATE OR REPLACE FUNCTION push_tenants()
RETURNS TABLE (tenant_id text)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT DISTINCT s.tenant_id FROM push_subscriptions s;
$$;

-- Incoming mail names its bot only by the address it was sent to (any tenant), nothing else.
CREATE OR REPLACE FUNCTION bot_address_lookup(addr text)
RETURNS TABLE (id text, tenant_id text, bot_id text)
LANGUAGE sql SECURITY DEFINER SET search_path = public STABLE AS $$
  SELECT a.id, a.tenant_id, a.bot_id FROM bot_addresses a WHERE a.address = lower(addr) AND a.enabled;
$$;

-- A Teams/Slack messaging endpoint names its connection by id only (the URL); which workspace it is comes from here.
CREATE OR REPLACE FUNCTION chat_connection_tenant(cid text)
RETURNS TABLE (tenant_id text, provider text)
LANGUAGE sql SECURITY DEFINER SET search_path = public STABLE AS $$
  SELECT c.tenant_id, c.provider FROM chat_connections c WHERE c.id = cid AND c.enabled;
$$;

-- Slack apps in Socket Mode (on-prem behind a firewall), for the worker's socket clients: ids only.
CREATE OR REPLACE FUNCTION chat_socket_connections()
RETURNS TABLE (id text, tenant_id text)
LANGUAGE sql SECURITY DEFINER SET search_path = public STABLE AS $$
  SELECT c.id, c.tenant_id FROM chat_connections c
  WHERE c.provider = 'slack' AND c.enabled AND coalesce((c.config->>'socketMode')::boolean, false);
$$;

-- Telegram bots that long-poll getUpdates (on-prem: nothing has to be reachable), for the worker: ids only.
CREATE OR REPLACE FUNCTION chat_poll_connections()
RETURNS TABLE (id text, tenant_id text)
LANGUAGE sql SECURITY DEFINER SET search_path = public STABLE AS $$
  SELECT c.id, c.tenant_id FROM chat_connections c
  WHERE c.provider = 'telegram' AND c.enabled AND coalesce((c.config->>'polling')::boolean, false);
$$;

-- Workspaces whose bots' mail arrives in an IMAP mailbox (on-prem), for the worker's reader: ids only.
CREATE OR REPLACE FUNCTION botmail_imap_tenants()
RETURNS TABLE (tenant_id text, connector_id text)
LANGUAGE sql SECURITY DEFINER SET search_path = public STABLE AS $$
  SELECT f.tenant_id, f.config->>'connectorId' FROM feature_settings f
  WHERE f.feature = 'botmail' AND coalesce((f.config->>'enabled')::boolean, false)
    AND f.config->>'inbound' = 'imap' AND f.config->>'connectorId' IS NOT NULL;
$$;

-- Site playbooks whose weekly check is due (any tenant): the web app's check loop runs them one at a time.
CREATE OR REPLACE FUNCTION due_playbook_checks()
RETURNS TABLE (id text, tenant_id text)
LANGUAGE sql SECURITY DEFINER SET search_path = public STABLE AS $$
  SELECT s.id, s.tenant_id FROM bot_skills s
  WHERE s.kind = 'playbook' AND s.next_check_at IS NOT NULL AND s.next_check_at < now()
  ORDER BY s.next_check_at LIMIT 20;
$$;

-- Agent computers across tenants (apps/web/lib/server/computer-runtime.ts): the server-wide cap counts every desktop
-- that is up, whatever its workspace; queued tasks start oldest first; bot computers unused for a while are removed
-- (the hosted trial: 14 days). Only ids, states and times leave these functions, never a task's text.
CREATE OR REPLACE FUNCTION live_desk_computers()
RETURNS TABLE (tenant_id text, id text, bot_id text, container_id text, status text, updated_at timestamptz)
LANGUAGE sql SECURITY DEFINER SET search_path = public STABLE AS $$
  SELECT c.tenant_id, c.id, c.bot_id, c.container_id, c.status, c.updated_at FROM computers c
  WHERE c.container_id IS NOT NULL;
$$;

CREATE OR REPLACE FUNCTION queued_computer_sessions(lim integer)
RETURNS TABLE (tenant_id text, id text, computer_id text, bot_id text, created_at timestamptz)
LANGUAGE sql SECURITY DEFINER SET search_path = public STABLE AS $$
  SELECT s.tenant_id, s.id, s.computer_id, s.bot_id, s.created_at FROM computer_sessions s
  WHERE s.status = 'queued' ORDER BY s.created_at LIMIT lim;
$$;

CREATE OR REPLACE FUNCTION stale_bot_computers(days integer)
RETURNS TABLE (tenant_id text, id text)
LANGUAGE sql SECURITY DEFINER SET search_path = public STABLE AS $$
  SELECT c.tenant_id, c.id FROM computers c
  WHERE c.bot_id IS NOT NULL AND c.container_id IS NULL
    AND coalesce(c.last_used_at, c.created_at) < now() - make_interval(days => days)
  LIMIT 50;
$$;
REVOKE ALL ON FUNCTION live_desk_computers(), queued_computer_sessions(integer), stale_bot_computers(integer) FROM PUBLIC;

-- Computer tasks started from a chat whose result is not in the chat yet (any tenant, last two days): after a
-- restart the web app watches them again (apps/web/lib/server/computer-chat.ts resumeChatWatchers).
CREATE OR REPLACE FUNCTION chat_sessions_to_resume()
RETURNS TABLE (id text, tenant_id text)
LANGUAGE sql SECURITY DEFINER SET search_path = public STABLE AS $$
  SELECT s.id, s.tenant_id FROM computer_sessions s
  WHERE s.mode = 'chat' AND s.created_at > now() - interval '2 days'
    AND coalesce(s.teach #>> '{fallback,chat,posted}', '') = ''
  ORDER BY s.created_at LIMIT 50;
$$;

-- Saved data questions (Ask → Data) whose routine report is due, any tenant. As with routines, each claimed row is
-- pushed 5 minutes ahead at once so a second worker cannot take it; the worker writes the real next time afterwards.
CREATE OR REPLACE FUNCTION claim_due_data_questions(lim integer)
RETURNS TABLE (id text, tenant_id text)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  UPDATE data_questions d SET next_run_at = now() + interval '5 minutes'
  WHERE (d.tenant_id, d.id) IN (
    SELECT q.tenant_id, q.id FROM data_questions q
    WHERE q.cron IS NOT NULL AND q.next_run_at IS NOT NULL AND q.next_run_at <= now()
    ORDER BY q.next_run_at LIMIT lim FOR UPDATE SKIP LOCKED
  )
  RETURNING d.id, d.tenant_id;
$$;
REVOKE ALL ON FUNCTION claim_due_data_questions(integer) FROM PUBLIC;

REVOKE ALL ON FUNCTION claim_bot_job(), claim_bot_job(text[]), claim_due_routines(integer), expire_bot_approvals(), expire_form_requests(),
  bot_run_by_token(text), due_scribe_audio(), expired_uploads(), expired_live_sessions(), routine_by_hook(text), bot_address_lookup(text), botmail_imap_tenants(),
  chat_connection_tenant(text), chat_socket_connections(), chat_poll_connections(), due_playbook_checks(),
  chat_sessions_to_resume() FROM PUBLIC;

-- Activity log retention (the worker calls it nightly). Each workspace keeps its rows for its retention: the hosted
-- trial always 14 days; otherwise tenant_settings.activity_retention_days clamped to 90..2555 (7 years), default 365.
-- Rows are removed oldest first by sequence number, the chain head remembers where the removed part ended (so the
-- first kept row still verifies), and the purge writes its own activity row saying what it removed. This function is
-- the only way rows leave activity_log (apart from deleting the whole workspace).
CREATE OR REPLACE FUNCTION purge_activity_log()
RETURNS TABLE (purged_tenant text, rows_purged bigint, through_seq bigint, keep_days integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE s record; keep integer; cutoff timestamptz; maxseq bigint; h text; n bigint;
BEGIN
  PERFORM set_config('inferazo.activity_purge', 'on', true);
  FOR s IN SELECT ts.tenant_id AS tid, ts.plan AS plan, ts.activity_retention_days AS days FROM tenant_settings ts LOOP
    keep := CASE WHEN s.plan = 'trial' THEN 14 ELSE least(greatest(coalesce(s.days, 365), 90), 2555) END;
    cutoff := now() - make_interval(days => keep);
    SELECT max(a.seq) INTO maxseq FROM activity_log a WHERE a.tenant_id = s.tid AND a.created_at < cutoff;
    CONTINUE WHEN maxseq IS NULL;
    SELECT a.hash INTO h FROM activity_log a WHERE a.tenant_id = s.tid AND a.seq = maxseq;
    DELETE FROM activity_log a WHERE a.tenant_id = s.tid AND a.seq <= maxseq;
    GET DIAGNOSTICS n = ROW_COUNT;
    UPDATE activity_chain c SET purged_through_seq = maxseq, purged_through_hash = h WHERE c.tenant_id = s.tid;
    INSERT INTO activity_log (id, tenant_id, action, detail) VALUES (
      gen_random_uuid()::text, s.tid, 'activity.purged',
      jsonb_build_object('rows', n, 'olderThan', cutoff, 'retentionDays', keep, 'throughSeq', maxseq));
    purged_tenant := s.tid; rows_purged := n; through_seq := maxseq; keep_days := keep;
    RETURN NEXT;
  END LOOP;
  PERFORM set_config('inferazo.activity_purge', '', true);
END $$;

-- "Verify log integrity" for the workspace in app.tenant_id: walks its rows in sequence order and checks that none is
-- missing (gap-free numbers, from just after the purged part to the chain head), every row links to the one before
-- (prev_hash) and every row still hashes to its stored hash (nothing changed).
CREATE OR REPLACE FUNCTION verify_activity_log()
RETURNS TABLE (ok boolean, checked bigint, first_seq bigint, last_seq bigint, bad_seq bigint, problem text)
LANGUAGE plpgsql SECURITY DEFINER STABLE SET search_path = public AS $$
DECLARE t text := current_setting('app.tenant_id', true); c activity_chain; r record;
  want_seq bigint; want_prev text; n bigint := 0; first_s bigint;
BEGIN
  IF t IS NULL OR t = '' THEN RAISE EXCEPTION 'app.tenant_id is not set'; END IF;
  SELECT * INTO c FROM activity_chain ch WHERE ch.tenant_id = t;
  IF NOT FOUND THEN
    ok := true; checked := 0; RETURN NEXT; RETURN;
  END IF;
  want_seq := c.purged_through_seq + 1; want_prev := c.purged_through_hash;
  FOR r IN SELECT a.seq AS s, a.prev_hash AS ph, a.hash AS h, activity_hash(a) AS calc
           FROM activity_log a WHERE a.tenant_id = t ORDER BY a.seq LOOP
    first_s := coalesce(first_s, r.s);
    IF r.s <> want_seq THEN
      ok := false; checked := n; first_seq := first_s; bad_seq := want_seq; problem := 'missing'; RETURN NEXT; RETURN;
    END IF;
    IF r.ph <> want_prev THEN
      ok := false; checked := n; first_seq := first_s; bad_seq := r.s; problem := 'unlinked'; RETURN NEXT; RETURN;
    END IF;
    IF r.calc <> r.h THEN
      ok := false; checked := n; first_seq := first_s; bad_seq := r.s; problem := 'changed'; RETURN NEXT; RETURN;
    END IF;
    n := n + 1; want_seq := r.s + 1; want_prev := r.h;
  END LOOP;
  IF want_seq - 1 <> c.last_seq OR want_prev <> c.last_hash THEN
    ok := false; checked := n; first_seq := first_s; bad_seq := want_seq; problem := 'missing_end'; RETURN NEXT; RETURN;
  END IF;
  ok := true; checked := n; first_seq := first_s; last_seq := c.last_seq; RETURN NEXT;
END $$;

-- Workspaces whose activity forwarding is on, has rows not yet sent, and is not waiting out a retry back-off.
CREATE OR REPLACE FUNCTION due_activity_forwards()
RETURNS TABLE (tenant_id text)
LANGUAGE sql SECURITY DEFINER SET search_path = public STABLE AS $$
  SELECT s.tenant_id FROM activity_forward_state s
  JOIN activity_chain c ON c.tenant_id = s.tenant_id
  JOIN feature_settings f ON f.tenant_id = s.tenant_id AND f.feature = 'activity'
  WHERE coalesce((f.config->>'forwardEnabled')::boolean, false) AND c.last_seq > s.cursor_seq
    AND (s.next_attempt_at IS NULL OR s.next_attempt_at <= now())
  LIMIT 200;
$$;

REVOKE ALL ON FUNCTION purge_activity_log(), verify_activity_log(), due_activity_forwards() FROM PUBLIC;
REVOKE ALL ON FUNCTION push_tenants() FROM PUBLIC;

-- Sign-in check (any tenant): true when a workspace's identity provider deactivated this person through SCIM and they
-- belong to no workspace any more, so they may not sign in at all. Someone still in another workspace may sign in;
-- the deactivating workspace has already removed their membership there.
CREATE OR REPLACE FUNCTION scim_user_blocked(uid text)
RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = public STABLE AS $$
  SELECT EXISTS (SELECT 1 FROM scim_users s WHERE s.user_id = uid AND NOT s.active)
     AND NOT EXISTS (SELECT 1 FROM member m WHERE m.user_id = uid);
$$;

REVOKE ALL ON FUNCTION scim_user_blocked(text) FROM PUBLIC;

-- Workspaces whose meeting bot reads a calendar, and the admin who chose it (the web app then works under RLS).
CREATE OR REPLACE FUNCTION meeting_calendar_tenants()
RETURNS TABLE (tenant_id text, user_id text)
LANGUAGE sql SECURITY DEFINER SET search_path = public STABLE AS $$
  SELECT f.tenant_id, f.config->>'calendarBy' FROM feature_settings f
  WHERE f.feature = 'meetings' AND (f.config->>'enabled')::boolean IS TRUE
    AND coalesce(f.config->>'calendarConnectorId', '') <> '' AND coalesce(f.config->>'calendarBy', '') <> '';
$$;
REVOKE ALL ON FUNCTION meeting_calendar_tenants() FROM PUBLIC;

-- A shared page's link, by the sha256 of its token (pages-schema.ts). The only cross-tenant read for pages: it returns
-- ids and the link's state, so the web app can then read the page under that tenant's RLS.
CREATE OR REPLACE FUNCTION page_link_by_token(h text)
RETURNS TABLE (id text, tenant_id text, page_id text, expires_at timestamptz, revoked_at timestamptz, has_password boolean)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT l.id, l.tenant_id, l.page_id, l.expires_at, l.revoked_at, l.password_hash IS NOT NULL
  FROM page_links l WHERE l.token_hash = h LIMIT 1;
$$;

-- Workspaces with spending-limit alerts still to email (apps/web/lib/server/spend-limits.ts, every 30 s).
CREATE OR REPLACE FUNCTION spend_alert_tenants()
RETURNS TABLE (tenant_id text)
LANGUAGE sql SECURITY DEFINER SET search_path = public STABLE AS $$
  SELECT DISTINCT a.tenant_id FROM spend_alerts a WHERE a.email AND a.emailed_at IS NULL;
$$;
REVOKE ALL ON FUNCTION spend_alert_tenants() FROM PUBLIC;

-- Install-wide: which hosted search providers are switched on in any workspace (kinds only, no keys or tenants), so
-- the web app can keep the provider egress proxy's allow-list to exactly those providers' API hosts.
CREATE OR REPLACE FUNCTION enabled_search_provider_kinds()
RETURNS TABLE (kind text)
LANGUAGE sql SECURITY DEFINER SET search_path = public STABLE AS $$
  SELECT DISTINCT p.kind FROM search_providers p WHERE p.enabled;
$$;
REVOKE ALL ON FUNCTION enabled_search_provider_kinds() FROM PUBLIC;
-- Bot sharing (who may use a bot): every run a person starts is checked here too, so no route can forget it. Runs as
-- the caller (RLS applies to every table it reads). Owners and admins always may; routines, triggers and chat apps
-- (no person, or not a person trigger) are not checked here.
CREATE OR REPLACE FUNCTION check_bot_run_access()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE a jsonb; r text;
BEGIN
  IF NEW.created_by IS NULL OR NEW.trigger NOT IN ('manual', 'mention', 'dm', 'call', 'call_summary', 'api', 'task', 'delegate') THEN
    RETURN NEW;
  END IF;
  SELECT b.access INTO a FROM bots b WHERE b.tenant_id = NEW.tenant_id AND b.id = NEW.bot_id;
  IF a IS NULL OR coalesce(a->>'mode', 'everyone') <> 'selected' THEN RETURN NEW; END IF;
  SELECT m.role INTO r FROM member m WHERE m.organization_id = NEW.tenant_id AND m.user_id = NEW.created_by;
  IF r IN ('owner', 'admin') THEN RETURN NEW; END IF;
  IF coalesce(a->'userIds', '[]'::jsonb) ? NEW.created_by THEN RETURN NEW; END IF;
  IF EXISTS (
    SELECT 1 FROM scim_group_members gm
    JOIN scim_users su ON su.tenant_id = gm.tenant_id AND su.id = gm.scim_user_id
    WHERE gm.tenant_id = NEW.tenant_id AND su.user_id = NEW.created_by
      AND coalesce(a->'groupIds', '[]'::jsonb) ? gm.group_id
  ) THEN RETURN NEW; END IF;
  RAISE EXCEPTION 'bot_access_denied: this person may not use this bot' USING ERRCODE = '42501';
END $$;
DROP TRIGGER IF EXISTS bot_run_access ON bot_runs;
CREATE TRIGGER bot_run_access BEFORE INSERT ON bot_runs FOR EACH ROW EXECUTE FUNCTION check_bot_run_access();

-- Ask → Create: the next queued version of any tenant whose running renders are under its limit (the admin's
-- "renders at once" in feature_settings 'create', else def). Versions left working for 20 minutes (the web process
-- restarted mid-render) are marked failed first, so they don't hold a tenant's slot.
CREATE OR REPLACE FUNCTION claim_create_job(def integer)
RETURNS TABLE (id text, tenant_id text, creation_id text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  UPDATE creation_versions v SET status = 'failed', error = 'Stopped when the server restarted. Try again.', finished_at = now()
  WHERE v.status IN ('drafting', 'rendering') AND v.locked_at < now() - interval '20 minutes';
  RETURN QUERY
  UPDATE creation_versions j SET status = 'drafting', locked_at = now(), stage = 'Starting'
  WHERE j.id = (
    SELECT q.id FROM creation_versions q
    WHERE q.status = 'queued'
      AND (SELECT count(*) FROM creation_versions r WHERE r.tenant_id = q.tenant_id AND r.status IN ('drafting', 'rendering'))
        < GREATEST(1, COALESCE((SELECT (f.config->>'concurrency')::int FROM feature_settings f
                                WHERE f.tenant_id = q.tenant_id AND f.feature = 'create'), def))
    ORDER BY q.created_at LIMIT 1 FOR UPDATE SKIP LOCKED
  )
  RETURNING j.id, j.tenant_id, j.creation_id;
END $$;

-- A creation's share link: the tenant and id behind a token (the public page then reads under that tenant's RLS).
CREATE OR REPLACE FUNCTION creation_by_share(tok text)
RETURNS TABLE (tenant_id text, id text)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT c.tenant_id, c.id FROM creations c WHERE tok IS NOT NULL AND length(tok) >= 24 AND c.share_token = tok;
$$;

REVOKE ALL ON FUNCTION claim_create_job(integer), creation_by_share(text) FROM PUBLIC;

-- Inferazo Cloud billing (apps/web/lib/server/billing). A payment webhook names a subscription, not a workspace.
CREATE OR REPLACE FUNCTION billing_tenant_by_subscription(sub text)
RETURNS TABLE (tenant_id text)
LANGUAGE sql SECURITY DEFINER SET search_path = public STABLE AS $$
  SELECT b.tenant_id FROM billing_subscriptions b WHERE sub IS NOT NULL AND b.subscription_id = sub;
$$;

-- Trials ending within 3 days (any tenant), for the reminder emails; each workspace then works under RLS.
CREATE OR REPLACE FUNCTION trial_reminder_tenants()
RETURNS TABLE (tenant_id text)
LANGUAGE sql SECURITY DEFINER SET search_path = public STABLE AS $$
  SELECT s.tenant_id FROM tenant_settings s
  WHERE s.plan = 'trial' AND s.trial_ends_at > now() AND s.trial_ends_at <= now() + interval '3 days 1 hour'
    AND jsonb_array_length(s.trial_reminders) < 2;
$$;

-- Workspaces whose owner asked for deletion more than 30 days ago (delete_after passed).
CREATE OR REPLACE FUNCTION due_account_deletions()
RETURNS TABLE (tenant_id text)
LANGUAGE sql SECURITY DEFINER SET search_path = public STABLE AS $$
  SELECT s.tenant_id FROM tenant_settings s WHERE s.delete_after IS NOT NULL AND s.delete_after < now() LIMIT 50;
$$;

-- Delete one workspace whose deletion is due (organization rows cascade to every tenant table). Checks the date
-- again here, so the app role cannot delete a workspace early.
CREATE OR REPLACE FUNCTION delete_due_workspace(tid text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM tenant_settings s WHERE s.tenant_id = tid AND s.delete_after IS NOT NULL AND s.delete_after < now()) THEN
    RETURN false;
  END IF;
  DELETE FROM organization WHERE id = tid;
  RETURN true;
END $$;

REVOKE ALL ON FUNCTION billing_tenant_by_subscription(text), trial_reminder_tenants(), due_account_deletions(),
  delete_due_workspace(text) FROM PUBLIC;

-- Cloud desktops (docs/cloud-desktops.md), Inferazo Cloud side. A linked install presents a pair code or its token,
-- never a workspace id: these find the workspace from the hash (only hashes are stored), and nothing else.
CREATE OR REPLACE FUNCTION cloud_desk_pair_code_tenant(code_hash text)
RETURNS TABLE (tenant_id text)
LANGUAGE sql SECURITY DEFINER SET search_path = public STABLE AS $$
  SELECT c.tenant_id FROM cloud_desk_pair_codes c
  WHERE c.code_hash = $1 AND c.used_at IS NULL AND c.expires_at > now() LIMIT 1;
$$;

CREATE OR REPLACE FUNCTION cloud_desk_link_by_token(token_hash text)
RETURNS TABLE (tenant_id text, id text, name text)
LANGUAGE sql SECURITY DEFINER SET search_path = public STABLE AS $$
  SELECT l.tenant_id, l.id, l.name FROM cloud_desk_links l
  WHERE l.token_hash = $1 AND l.revoked_at IS NULL LIMIT 1;
$$;

-- Open cloud desktop runs of every workspace (the sweep ends lost or overdue ones).
CREATE OR REPLACE FUNCTION cloud_desk_open_runs()
RETURNS TABLE (tenant_id text, id text)
LANGUAGE sql SECURITY DEFINER SET search_path = public STABLE AS $$
  SELECT r.tenant_id, r.id FROM cloud_desk_runs r WHERE r.ended_at IS NULL LIMIT 500;
$$;

REVOKE ALL ON FUNCTION cloud_desk_pair_code_tenant(text), cloud_desk_link_by_token(text), cloud_desk_open_runs() FROM PUBLIC;

-- Content encryption (encryption/jobs.ts): workspaces whose key job stopped beating (the worker restarted mid-job)
-- and has nothing queued, so the worker queues it again. Only ids leave this function.
CREATE OR REPLACE FUNCTION encryption_jobs_to_resume()
RETURNS TABLE (tenant_id text, job_id text)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT c.tenant_id, c.job->>'id' FROM content_encryption c
  WHERE c.job->>'status' IN ('queued', 'running')
    AND coalesce((c.job->>'heartbeatAt')::timestamptz, (c.job->>'startedAt')::timestamptz) < now() - interval '3 minutes'
    AND NOT EXISTS (SELECT 1 FROM bot_jobs j WHERE j.tenant_id = c.tenant_id AND j.kind = 'encryption'
                    AND (j.status = 'queued' OR (j.status = 'running' AND j.locked_at > now() - interval '3 minutes')));
$$;
REVOKE ALL ON FUNCTION encryption_jobs_to_resume() FROM PUBLIC;

-- Workspaces from before content encryption whose existing data is still unencrypted (the hosted service migrates them
-- on its own with CONTENT_ENCRYPTION_AUTO_MIGRATE=1).
CREATE OR REPLACE FUNCTION encryption_pending_tenants(lim integer)
RETURNS TABLE (tenant_id text)
LANGUAGE sql SECURITY DEFINER SET search_path = public AS $$
  SELECT c.tenant_id FROM content_encryption c
  WHERE c.migrate_pending AND (c.job IS NULL OR c.job->>'status' NOT IN ('queued', 'running'))
  ORDER BY c.tenant_id LIMIT lim;
$$;
REVOKE ALL ON FUNCTION encryption_pending_tenants(integer) FROM PUBLIC;
