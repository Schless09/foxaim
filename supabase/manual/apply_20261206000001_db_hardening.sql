-- Paste into the Supabase SQL Editor (FoxAim project) and run once. Safe to re-run.
-- Applies migration 20261206000001_db_hardening, then prints checks that should all be true.
-- Production has no supabase_migrations.schema_migrations table; the migration is
-- recorded there only if it exists.
begin;

-- Guard: stop, changing nothing, if this is not the FoxAim database or an
-- earlier migration this one builds on is missing.
do $$ begin
  if to_regclass('public.linkedin_relations') is null or to_regclass('public.workspaces') is null then
    raise exception 'Not applied: this does not look like the FoxAim database. Check the project picker.';
  end if;
  if to_regclass('public.email_accounts') is null or to_regclass('public.ai_drafts') is null or to_regclass('public.network_people') is null then
    raise exception 'Not applied: earlier migrations (email_accounts, ai_drafts, network_people) are missing. Run supabase/manual/check_production_schema.sql.';
  end if;
end $$;

-- =============================================================================
-- Database hardening from the Dec 2026 audit.
--   1. Set-based RLS: evaluate workspace membership once per query, not per row.
--   2. Engine-owned columns on linkedin_accounts / email_accounts are no longer
--      writable by clients (the app already writes them only via service role).
--   3. Soft-deleting a prospect stops its outreach (cancel jobs, skip enrollments).
--   4. Missing indexes on FK / filter columns used by cascades and the engine.
-- Idempotent: safe to run more than once. Rollback SQL is at the bottom.
-- =============================================================================

-- 1. Set-based RLS ------------------------------------------------------------
-- Same semantics as has_workspace_role(): explicit membership, or company
-- owner/admin implied; soft-deleted workspaces/companies excluded.
create or replace function public.workspace_ids_with_role(p_min public.workspace_role)
returns setof uuid language sql stable security definer set search_path = public as $$
  select w.id from workspaces w
  join companies c on c.id = w.company_id and c.deleted_at is null
  left join workspace_members wm on wm.workspace_id = w.id and wm.user_id = auth.uid()
  left join company_members cm on cm.company_id = w.company_id and cm.user_id = auth.uid()
  where w.deleted_at is null
    and greatest(wm.role, case cm.role when 'owner' then 'owner'::workspace_role
                                       when 'admin' then 'admin'::workspace_role end) >= p_min
$$;
revoke execute on function public.workspace_ids_with_role(public.workspace_role) from public, anon;
grant execute on function public.workspace_ids_with_role(public.workspace_role) to authenticated, service_role;

-- Rewrite every policy whose expression is exactly has_workspace_role(workspace_id, '<role>')
-- (optionally AND-ed with other terms) into the set-based form. Policies with other
-- shapes are left untouched.
do $$
declare
  p record;
  q text;
  c text;
  re constant text := 'has_workspace_role\(workspace_id, ''(\w+)''::workspace_role\)';
  rep constant text := '(workspace_id IN (SELECT workspace_ids_with_role(''\1''::workspace_role)))';
begin
  for p in
    select schemaname, tablename, policyname, cmd, roles, qual, with_check
      from pg_policies
     where schemaname = 'public'
       and (qual ~ re or with_check ~ re)
  loop
    q := case when p.qual is not null then regexp_replace(p.qual, re, rep, 'g') end;
    c := case when p.with_check is not null then regexp_replace(p.with_check, re, rep, 'g') end;
    execute format('drop policy %I on %I.%I', p.policyname, p.schemaname, p.tablename);
    execute format('create policy %I on %I.%I for %s to %s%s%s',
      p.policyname, p.schemaname, p.tablename, p.cmd, array_to_string(p.roles, ', '),
      case when q is not null then format(' using (%s)', q) else '' end,
      case when c is not null then format(' with check (%s)', c) else '' end);
  end loop;
end $$;

-- 2. Engine-owned columns ------------------------------------------------------
-- linkedin_accounts: no client code updates this table (pause, limits, removal
-- all go through server actions using the service role). Remove the write path.
drop policy if exists linkedin_accounts_update on public.linkedin_accounts;
revoke insert, update, delete on public.linkedin_accounts from authenticated;

-- email_accounts: clients may only edit the mailbox's own safeguards.
revoke insert, update, delete on public.email_accounts from authenticated;
grant update (daily_email_limit, min_interval_seconds, max_interval_seconds, timezone)
  on public.email_accounts to authenticated;

-- 3. Deleting a prospect stops outreach ----------------------------------------
create index if not exists sending_jobs_prospect_idx on public.sending_jobs (prospect_id) where prospect_id is not null;

create or replace function public.on_prospect_soft_deleted()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  update sending_jobs
     set status = 'cancelled', last_error = 'prospect_deleted', completed_at = now()
   where prospect_id = new.id and workspace_id = new.workspace_id
     and status = 'scheduled' and action <> 'manual_message';
  update campaign_prospects
     set status = 'skipped', last_error = 'Prospect deleted', next_action_at = null
   where prospect_id = new.id and workspace_id = new.workspace_id
     and status in ('pending', 'in_progress', 'waiting_connection', 'unassigned', 'paused');
  update ai_drafts
     set status = 'discarded', error = 'prospect_deleted'
   where prospect_id = new.id and workspace_id = new.workspace_id and status = 'pending';
  return new;
end $$;
revoke execute on function public.on_prospect_soft_deleted() from public, anon, authenticated;

drop trigger if exists prospects_soft_deleted on public.prospects;
create trigger prospects_soft_deleted
  after update of deleted_at on public.prospects
  for each row when (old.deleted_at is null and new.deleted_at is not null)
  execute function public.on_prospect_soft_deleted();

-- 4. Missing indexes -----------------------------------------------------------
-- (On a large production table use CREATE INDEX CONCURRENTLY outside a transaction.)
create index if not exists sending_jobs_campaign_idx on public.sending_jobs (campaign_id, status) where campaign_id is not null;
create index if not exists prospect_tags_tag_idx on public.prospect_tags (tag_id);
create index if not exists ai_drafts_cp_idx on public.ai_drafts (campaign_prospect_id) where campaign_prospect_id is not null;
create index if not exists prospects_ws_created_idx on public.prospects (workspace_id, created_at desc) where deleted_at is null;
create index if not exists campaign_prospects_sender_due_idx
  on public.campaign_prospects (campaign_id, assigned_account_id, next_action_at)
  where status in ('pending', 'in_progress');

-- =============================================================================
-- ROLLBACK (run manually if needed):
--   drop trigger prospects_soft_deleted on public.prospects;
--   drop function public.on_prospect_soft_deleted();
--   grant insert, update, delete on public.linkedin_accounts, public.email_accounts to authenticated;
--   create policy linkedin_accounts_update on public.linkedin_accounts for update to authenticated
--     using (public.has_workspace_role(workspace_id, 'manager')) with check (public.has_workspace_role(workspace_id, 'manager'));
--   -- policies: re-run the DO block with re/rep swapped (set form -> has_workspace_role form)
--   drop index if exists sending_jobs_prospect_idx, sending_jobs_campaign_idx, prospect_tags_tag_idx,
--     ai_drafts_cp_idx, prospects_ws_created_idx, campaign_prospects_sender_due_idx;
-- =============================================================================

do $$ begin
  if to_regclass('supabase_migrations.schema_migrations') is not null then
    execute $q$insert into supabase_migrations.schema_migrations (version, name, statements)
      values ('20261206000001', 'db_hardening', array[]::text[]) on conflict (version) do nothing$q$;
  end if;
end $$;

commit;

select
  exists (select 1 from pg_proc where proname = 'workspace_ids_with_role' and pronamespace = 'public'::regnamespace) as set_based_rls_function,
  not exists (select 1 from pg_policies where schemaname = 'public'
    and (qual ~ 'has_workspace_role\(workspace_id,' or with_check ~ 'has_workspace_role\(workspace_id,')) as policies_rewritten,
  exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'network_people'
    and qual ~ 'workspace_ids_with_role') as network_people_policy_rewritten,
  not exists (select 1 from pg_policies where schemaname = 'public' and tablename = 'linkedin_accounts' and policyname = 'linkedin_accounts_update') as account_update_policy_gone,
  not has_table_privilege('authenticated', 'public.linkedin_accounts', 'UPDATE') as accounts_readonly_for_users,
  has_column_privilege('authenticated', 'public.email_accounts', 'daily_email_limit', 'UPDATE') as mailbox_limits_editable,
  exists (select 1 from pg_trigger where tgname = 'prospects_soft_deleted') as soft_delete_trigger,
  (select count(*) from pg_class where relnamespace = 'public'::regnamespace and relname in (
    'sending_jobs_prospect_idx', 'sending_jobs_campaign_idx', 'prospect_tags_tag_idx', 'ai_drafts_cp_idx',
    'prospects_ws_created_idx', 'campaign_prospects_sender_due_idx')) = 6 as indexes_created;
