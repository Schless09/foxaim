-- Read-only: which migrations (20261201000008 onward) are applied in this database?
-- Paste into the Supabase SQL Editor (FoxAim project). Changes nothing.
-- One row per migration: applied = true when every object it creates is present.
-- "missing" lists what is absent, so a half-applied migration is easy to spot.

with checks (migration, item, ok) as (
  values
  -- 20261201000008_email_accounts
  ('20261201000008_email_accounts', 'table email_accounts', to_regclass('public.email_accounts') is not null),
  ('20261201000008_email_accounts', 'table email_daily_usage', to_regclass('public.email_daily_usage') is not null),
  ('20261201000008_email_accounts', 'campaigns.email_account_id', exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'campaigns' and column_name = 'email_account_id')),
  ('20261201000008_email_accounts', 'sending_jobs.target_email', exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'sending_jobs' and column_name = 'target_email')),
  ('20261201000008_email_accounts', 'function engine_claim_email_job', exists (select 1 from pg_proc where proname = 'engine_claim_email_job' and pronamespace = 'public'::regnamespace)),

  -- 20261201000009_campaign_triggers
  ('20261201000009_campaign_triggers', 'campaigns.on_accept', exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'campaigns' and column_name = 'on_accept')),
  ('20261201000009_campaign_triggers', 'campaigns.invite_timeout_days', exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'campaigns' and column_name = 'invite_timeout_days')),
  ('20261201000009_campaign_triggers', 'campaign_steps.track', exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'campaign_steps' and column_name = 'track')),
  ('20261201000009_campaign_triggers', 'campaign_prospects.replied_via', exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'campaign_prospects' and column_name = 'replied_via')),

  -- 20261201000010_reply_intents
  ('20261201000010_reply_intents', 'table reply_classifications', to_regclass('public.reply_classifications') is not null),
  ('20261201000010_reply_intents', 'campaigns.reply_routes', exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'campaigns' and column_name = 'reply_routes')),
  ('20261201000010_reply_intents', 'prospects.do_not_contact', exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'prospects' and column_name = 'do_not_contact')),
  ('20261201000010_reply_intents', 'conversations.last_reply_intent', exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'conversations' and column_name = 'last_reply_intent')),

  -- 20261201000011_ai_drafts
  ('20261201000011_ai_drafts', 'table ai_drafts', to_regclass('public.ai_drafts') is not null),
  ('20261201000011_ai_drafts', 'trigger ai_drafts_updated_at', exists (select 1 from pg_trigger where tgname = 'ai_drafts_updated_at')),

  -- 20261202000001_team_connections
  ('20261202000001_team_connections', 'linkedin_accounts.relations_backfilled_at', exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'linkedin_accounts' and column_name = 'relations_backfilled_at')),
  ('20261202000001_team_connections', 'workspace_settings.primary_sender_account_id', exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'workspace_settings' and column_name = 'primary_sender_account_id')),
  ('20261202000001_team_connections', 'index linkedin_relations_ws_provider_idx', to_regclass('public.linkedin_relations_ws_provider_idx') is not null),

  -- 20261203000001_team_network
  ('20261203000001_team_network', 'linkedin_relations.headline', exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'linkedin_relations' and column_name = 'headline')),
  ('20261203000001_team_network', 'linkedin_relations.industry', exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'linkedin_relations' and column_name = 'industry')),
  ('20261203000001_team_network', 'index conversations_ws_attendee_idx', to_regclass('public.conversations_ws_attendee_idx') is not null),

  -- 20261204000001_network_people (main's version)
  ('20261204000001_network_people', 'extension pg_trgm', exists (select 1 from pg_extension where extname = 'pg_trgm')),
  ('20261204000001_network_people', 'table network_people', to_regclass('public.network_people') is not null),
  ('20261204000001_network_people', 'table market_companies', to_regclass('public.market_companies') is not null),
  ('20261204000001_network_people', 'table market_company_sync_state', to_regclass('public.market_company_sync_state') is not null),
  ('20261204000001_network_people', 'function match_company', exists (select 1 from pg_proc where proname = 'match_company' and pronamespace = 'public'::regnamespace)),
  ('20261204000001_network_people', 'function network_apply_matches', exists (select 1 from pg_proc where proname = 'network_apply_matches' and pronamespace = 'public'::regnamespace)),
  ('20261204000001_network_people', 'function market_companies_finalize_sync', exists (select 1 from pg_proc where proname = 'market_companies_finalize_sync' and pronamespace = 'public'::regnamespace)),
  ('20261204000001_network_people', '10 network_people triggers', (select count(*) from pg_trigger where tgname like 'network_people\_%' and not tgisinternal) = 10),
  ('20261204000001_network_people', 'people backfilled', to_regclass('public.network_people') is null
     or (select count(*) from public.network_people) = (select count(*) from (select distinct workspace_id, provider_id from public.linkedin_relations) r)),

  -- 20261205000001_drop_team_network
  ('20261205000001_drop_team_network', 'view team_network gone', to_regclass('public.team_network') is null),

  -- 20261206000001_db_hardening
  ('20261206000001_db_hardening', 'function workspace_ids_with_role', exists (select 1 from pg_proc where proname = 'workspace_ids_with_role' and pronamespace = 'public'::regnamespace)),
  ('20261206000001_db_hardening', 'trigger prospects_soft_deleted', exists (select 1 from pg_trigger where tgname = 'prospects_soft_deleted')),
  ('20261206000001_db_hardening', 'policy linkedin_accounts_update gone', not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'linkedin_accounts' and policyname = 'linkedin_accounts_update')),
  ('20261206000001_db_hardening', 'no policies left on has_workspace_role(workspace_id, ...)', not exists (select 1 from pg_policies where schemaname = 'public' and (qual ~ 'has_workspace_role\(workspace_id,' or with_check ~ 'has_workspace_role\(workspace_id,'))),
  ('20261206000001_db_hardening', 'index campaign_prospects_sender_due_idx', to_regclass('public.campaign_prospects_sender_due_idx') is not null),
  ('20261206000001_db_hardening', 'index prospects_ws_created_idx', to_regclass('public.prospects_ws_created_idx') is not null),

  -- 20261207000001_profile_positions
  ('20261207000001_profile_positions', 'table profile_positions', to_regclass('public.profile_positions') is not null),
  ('20261207000001_profile_positions', 'network_people.company_source', exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'network_people' and column_name = 'company_source')),
  ('20261207000001_profile_positions', 'trigger profile_positions_queue_match', exists (select 1 from pg_trigger where tgname = 'profile_positions_queue_match')),
  ('20261207000001_profile_positions', 'generic words dropped from company keys', public.normalize_company_name('Datadog Technologies') = 'datadog')
)
select
  migration,
  bool_and(ok) as applied,
  coalesce(string_agg(item, ', ') filter (where not ok), '') as missing
from checks
group by migration
order by migration;
