-- Paste into the Supabase SQL Editor (FoxAim project) and run once.
-- Applies 20261206000001_db_hardening: set-based RLS (faster), engine-owned
-- account columns no longer writable by users, deleting a prospect stops their
-- outreach, and missing indexes. Ends with checks that should all be true.
-- Safe to run again. Deploy the matching code (mailbox pause via service role)
-- BEFORE running this, or pausing a mailbox will fail with "permission denied".
begin;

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

do $$
begin
  if to_regclass('supabase_migrations.schema_migrations') is not null then
    insert into supabase_migrations.schema_migrations (version, name, statements)
    values ('20261206000001', 'db_hardening', array[]::text[])
    on conflict (version) do nothing;
  end if;
end $$;

commit;

select
  to_regprocedure('public.workspace_ids_with_role(public.workspace_role)') is not null as set_based_rls_function,
  (select count(*) from pg_policies where schemaname = 'public'
     and (qual ~ 'has_workspace_role\(workspace_id' or with_check ~ 'has_workspace_role\(workspace_id')) = 0 as all_policies_set_based,
  not has_table_privilege('authenticated', 'public.linkedin_accounts', 'UPDATE') as linkedin_accounts_locked,
  not has_column_privilege('authenticated', 'public.email_accounts', 'is_paused', 'UPDATE') as mailbox_pause_engine_only,
  has_column_privilege('authenticated', 'public.email_accounts', 'daily_email_limit', 'UPDATE') as mailbox_limits_editable,
  exists (select 1 from pg_trigger where tgname = 'prospects_soft_deleted') as delete_trigger,
  (select count(*) from pg_indexes where schemaname = 'public' and indexname in
     ('sending_jobs_prospect_idx', 'sending_jobs_campaign_idx', 'prospect_tags_tag_idx', 'ai_drafts_cp_idx',
      'prospects_ws_created_idx', 'campaign_prospects_sender_due_idx')) = 6 as indexes_created;
