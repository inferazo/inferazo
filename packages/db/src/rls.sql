-- Row-level security on every tenant table: a row is visible and writable only when its tenant_id
-- equals the per-transaction setting app.tenant_id (set by withTenant()). With no setting, nothing
-- is visible. FORCE applies the policy to the table owner too. Applied idempotently after migrations.
DO $$
DECLARE t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['spaces','space_members','space_shares',
    'tenant_settings','documents','chats','messages','model_sources','model_usage','activity_log','activity_chain','activity_forward_state',
    'connectors','oauth_apps','oauth_states','gateway_principals','gateway_scopes','gateway_approvals','gateway_calls',
    'feature_settings','code_repos','code_tasks','code_events','computers','computer_sessions','computer_session_steps','computer_logins','bot_send_counts','library_files','media_items','voice_clips','invoices',
    'invoice_exports','pack_installs','pack_items','backup_runs','update_bundles','acceptance_runs','spend_limits','spend_counters','spend_alerts',
    'bots','bot_runs','bot_steps','bot_approvals','routines','rooms','room_messages','bot_calls','bot_jobs','scribe_notes','uploads','scribe_templates',
    'memories','memory_prefs','pages','page_versions','page_links','page_block_uses','search_providers','api_keys','trigger_events',
    'code_projects','code_project_tasks','code_project_messages','code_project_steps','code_project_approvals','push_subscriptions',
    'bot_addresses','bot_mail','approval_rules',
    'scim_tokens','scim_users','scim_groups','scim_group_members',
    'chat_connections','chat_links','chat_events','chat_identities','chat_link_codes','meeting_sessions','scribe_live_sessions','bot_skills',
    'docs','doc_versions','doc_comments','doc_suggestions','doc_files',
    'skills','bot_skill_switches','library_items','library_installs',
    'form_requests',
    'creations','creation_versions','create_assets',
    'tasks','contacts','contact_imports',
    'remote_devices','remote_sessions','user_prefs','connect_devices',
    'vault_items',
    'data_sources','data_questions',
    'team_handoffs',
    'billing_subscriptions','billing_topups',
    'cloud_desk_links','cloud_desk_pair_codes','cloud_desk_runs','cloud_desk_accounts',
    'content_keys','content_encryption']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('DROP POLICY IF EXISTS tenant_isolation ON %I', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I USING (tenant_id = current_setting(''app.tenant_id'', true)) '
      'WITH CHECK (tenant_id = current_setting(''app.tenant_id'', true))', t);
  END LOOP;
END $$;

-- Spaces (spaces-schema.ts): restrictive policies on top of the tenant one. A space-owned row is readable when its space
-- is one of this transaction's spaces (app.space_ids) or it was shared into one of them; it is written only in its own
-- space. Rows that hang off a space-owned row (a chat's messages, a run's steps) follow their parent, whose own policies
-- apply inside the EXISTS. With app.space_ids empty (a system task) nothing is limited by space.
DO $$
DECLARE t text; st text;
BEGIN
  FOREACH t IN ARRAY ARRAY['bots','bot_runs','rooms','chats','documents','memories','routines','pages','docs','computers',
    'tasks','contacts','contact_imports','vault_items','data_sources']
  LOOP
    st := CASE t WHEN 'bots' THEN 'bot' WHEN 'documents' THEN 'document' WHEN 'docs' THEN 'doc' WHEN 'pages' THEN 'page'
      WHEN 'routines' THEN 'routine' WHEN 'computers' THEN 'computer' ELSE NULL END;
    EXECUTE format('DROP POLICY IF EXISTS space_read ON %I', t);
    EXECUTE format('DROP POLICY IF EXISTS space_insert ON %I', t);
    EXECUTE format('DROP POLICY IF EXISTS space_update ON %I', t);
    EXECUTE format('DROP POLICY IF EXISTS space_delete ON %I', t);
    IF st IS NULL THEN
      EXECUTE format('CREATE POLICY space_read ON %I AS RESTRICTIVE FOR SELECT USING (space_ok(space_id))', t);
    ELSE
      EXECUTE format('CREATE POLICY space_read ON %I AS RESTRICTIVE FOR SELECT USING (space_ok(space_id) OR space_shared(%L, id))', t, st);
    END IF;
    EXECUTE format('CREATE POLICY space_insert ON %I AS RESTRICTIVE FOR INSERT WITH CHECK (space_ok(space_id))', t);
    EXECUTE format('CREATE POLICY space_update ON %I AS RESTRICTIVE FOR UPDATE USING (space_ok(space_id)) WITH CHECK (space_ok(space_id))', t);
    EXECUTE format('CREATE POLICY space_delete ON %I AS RESTRICTIVE FOR DELETE USING (space_ok(space_id))', t);
  END LOOP;
END $$;

DO $$
DECLARE r record;
BEGIN
  FOR r IN SELECT * FROM (VALUES
    ('messages', 'chats', 'chat_id'), ('room_messages', 'rooms', 'room_id'), ('bot_calls', 'rooms', 'room_id'),
    ('bot_steps', 'bot_runs', 'run_id'), ('bot_approvals', 'bot_runs', 'run_id'), ('trigger_events', 'routines', 'routine_id'),
    ('page_versions', 'pages', 'page_id'), ('page_links', 'pages', 'page_id'), ('page_block_uses', 'pages', 'page_id'), ('doc_versions', 'docs', 'doc_id'),
    ('doc_comments', 'docs', 'doc_id'), ('doc_suggestions', 'docs', 'doc_id'), ('computer_sessions', 'computers', 'computer_id'),
    ('computer_session_steps', 'computer_sessions', 'session_id'),
    ('team_handoffs', 'bot_runs', 'parent_run_id'), ('data_questions', 'data_sources', 'source_id')) AS v(child, parent, fk)
  LOOP
    EXECUTE format('DROP POLICY IF EXISTS space_parent ON %I', r.child);
    EXECUTE format(
      'CREATE POLICY space_parent ON %1$I AS RESTRICTIVE USING (space_unscoped() OR EXISTS (SELECT 1 FROM %2$I p '
      'WHERE p.tenant_id = %1$I.tenant_id AND p.id = %1$I.%3$I)) WITH CHECK (space_unscoped() OR EXISTS (SELECT 1 FROM %2$I p '
      'WHERE p.tenant_id = %1$I.tenant_id AND p.id = %1$I.%3$I))', r.child, r.parent, r.fk);
  END LOOP;
END $$;
