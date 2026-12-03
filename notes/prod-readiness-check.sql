-- Paste into the Supabase SQL Editor (FoxAim project). Read-only: changes nothing.
-- Lists every table, function and trigger the app expects (all migrations up to
-- 20261206000001) that is missing in this database, plus a few launch settings.
-- Every row should say ok = true. A false row names what to apply.

with
expected_tables(name) as (values
  ('account_daily_usage'),('account_settings'),('activities'),('ai_drafts'),('api_keys'),('audit_logs'),
  ('campaign_prospects'),('campaign_senders'),('campaign_steps'),('campaigns'),('companies'),('company_members'),
  ('connection_events'),('conversations'),('email_accounts'),('email_daily_usage'),('inbox_events'),('internal_notes'),
  ('invitations'),('linkedin_accounts'),('linkedin_relations'),('market_companies'),('market_company_sync_state'),
  ('messages'),('network_people'),('notifications'),('oauth_access_tokens'),('oauth_auth_codes'),('oauth_clients'),
  ('oauth_grants'),('profiles'),('prospect_custom_fields'),('prospect_tags'),('prospects'),('rate_limits'),
  ('reply_classifications'),('sending_jobs'),('sending_logs'),('tags'),('template_folders'),('templates'),
  ('unipile_auth_sessions'),('webhook_events'),('workspace_members'),('workspace_settings'),('workspaces')),
expected_functions(name) as (values
  ('accept_invitation'),('check_rate_limit'),('company_role_of'),('create_account_settings'),('create_api_key'),
  ('create_company'),('create_workspace'),('engine_cancel_account_jobs'),('engine_cancel_jobs'),('engine_claim_email_job'),
  ('engine_claim_job'),('engine_mark_stale_jobs'),('engine_next_window'),('handle_new_user'),('has_company_role'),
  ('has_workspace_role'),('linkedin_company_key'),('market_companies_finalize_sync'),('match_company'),
  ('network_apply_matches'),('network_match_stats'),('network_people_refresh'),('network_people_refresh_flags'),
  ('network_people_refresh_for_prospects'),('normalize_company_name'),('oauth_create_auth_code'),('oauth_exchange_code'),
  ('oauth_issue_tokens'),('oauth_refresh'),('oauth_revoke_token'),('on_prospect_soft_deleted'),('revoke_api_key'),
  ('revoke_oauth_grant'),('shares_company_with'),('verify_api_key'),('verify_oauth_token'),('workspace_ids_with_role'),
  ('workspace_role_for'),('workspace_role_of')),
expected_triggers(name) as (values
  ('on_auth_user_created'),('linkedin_accounts_settings'),('prospects_soft_deleted'),
  ('network_people_relations_ins'),('network_people_prospects_ins'),('network_people_cp_ins'),('network_people_conversations_ins'))
select 'table missing: ' || name as check, false as ok from expected_tables where to_regclass('public.' || name) is null
union all
select 'function missing: ' || name, false from expected_functions
  where not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = name)
union all
select 'trigger missing: ' || name, false from expected_triggers where not exists (select 1 from pg_trigger where tgname = name)
union all
select 'leftover team_network view (20261205)', to_regclass('public.team_network') is null
union all
select 'RLS enabled on every app table', not exists (
  select 1 from pg_class c join pg_namespace n on n.oid = c.relnamespace
  where n.nspname = 'public' and c.relkind = 'r' and not c.relrowsecurity)
union all
select 'all objects present', not exists (
  select 1 from expected_tables where to_regclass('public.' || name) is null
  union all select 1 from expected_functions where not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace where n.nspname = 'public' and p.proname = name)
  union all select 1 from expected_triggers where not exists (select 1 from pg_trigger where tgname = name))
union all
select 'hardening applied (20261206)', to_regprocedure('public.workspace_ids_with_role(public.workspace_role)') is not null
union all
select 'workspaces still in test mode: ' || count(*) filter (where test_mode) || ' of ' || count(*), true from public.workspace_settings
union all
select 'emergency stop on in ' || count(*) filter (where emergency_stop) || ' workspace(s)', true from public.workspace_settings;
