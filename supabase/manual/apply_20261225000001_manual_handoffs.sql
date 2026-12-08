-- Paste into the Supabase SQL Editor (Recruitcha GTM project) and run once. Safe to re-run.
-- Applies migration 20261225000001_manual_handoffs (moving leads between campaigns,
-- 15 day contact cooldown), then prints checks that should all be true.
begin;

do $$ begin
  if to_regclass('public.handoffs') is null or to_regclass('public.workspace_settings') is null
     or to_regprocedure('public.engine_claim_job_gate(uuid, timestamptz)') is null then
    raise exception 'Not applied: this does not look like the Recruitcha GTM database (or the contact cooldown migration is missing). Check the project picker.';
  end if;
end $$;

-- 1. Cooldown default
alter table public.workspace_settings alter column contact_cooldown_days set default 15;
update public.workspace_settings set contact_cooldown_days = 15 where contact_cooldown_days = 45;

-- 2. Manual hand-offs
alter table public.handoffs add column if not exists source text not null default 'step';
alter table public.handoffs add column if not exists note text;
alter table public.handoffs add column if not exists requested_by uuid references auth.users (id) on delete set null;
alter table public.handoffs drop constraint if exists handoffs_source_check;
alter table public.handoffs add constraint handoffs_source_check check (source in ('step', 'manual'));
alter table public.handoffs drop constraint if exists handoffs_note_check;
alter table public.handoffs add constraint handoffs_note_check check (note is null or char_length(note) <= 500);
-- Manual hand-offs only go to FoxAim campaigns.
alter table public.handoffs drop constraint if exists handoffs_manual_foxaim_check;
alter table public.handoffs add constraint handoffs_manual_foxaim_check check (source = 'step' or provider = 'foxaim');
-- One open move per enrollment and target.
create unique index if not exists handoffs_manual_open_idx
  on public.handoffs (campaign_prospect_id, target_campaign_id)
  where source = 'manual' and status in ('pending', 'failed');

-- 3. Enrollments created by a hand-off
alter table public.campaign_prospects add column if not exists handoff_id uuid references public.handoffs (id) on delete set null;
create index if not exists campaign_prospects_handoff_idx on public.campaign_prospects (handoff_id) where handoff_id is not null;

create or replace function public.engine_claim_job(p_job_id uuid, p_now timestamptz default now())
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  j sending_jobs%rowtype;
  cooldown int;
  other text;
begin
  select * into j from sending_jobs where id = p_job_id for update skip locked;
  if found
     and j.status = 'scheduled'
     and j.prospect_id is not null
     and not j.is_owner_request
     and j.action in ('connection_request', 'message', 'inmail')
     -- A lead handed off to this campaign was approved for its sender.
     and not exists (select 1 from campaign_prospects cp where cp.id = j.campaign_prospect_id and cp.handoff_id is not null) then
    perform pg_advisory_xact_lock(hashtextextended('foxaim.contact:' || j.prospect_id::text, 0));
    select contact_cooldown_days into cooldown from workspace_settings where workspace_id = j.workspace_id;
    if coalesce(cooldown, 0) > 0 then
      other := engine_recent_contact(j.workspace_id, j.prospect_id, j.account_id, p_now - make_interval(days => cooldown));
      if other is not null then
        update sending_jobs set status = 'cancelled', last_error = 'recently_contacted', completed_at = p_now where id = j.id;
        update campaign_prospects
           set status = 'skipped', next_action_at = null,
               last_error = format('Already contacted by %s in the last %s days', other, cooldown)
         where id = j.campaign_prospect_id
           and status in ('unassigned', 'pending', 'in_progress', 'waiting_connection', 'paused');
        return jsonb_build_object('ok', false, 'reason', 'recently_contacted', 'final', true, 'contacted_by', other);
      end if;
    end if;
  end if;
  return engine_claim_job_gate(p_job_id, p_now);
end $$;

revoke execute on function public.engine_claim_job(uuid, timestamptz) from public, anon, authenticated;
grant execute on function public.engine_claim_job(uuid, timestamptz) to service_role;

do $$ begin
  if to_regclass('supabase_migrations.schema_migrations') is not null then
    execute $q$insert into supabase_migrations.schema_migrations (version, name, statements)
      values ('20261225000001', 'manual_handoffs', array[]::text[]) on conflict (version) do nothing$q$;
  end if;
end $$;

commit;

select
  (select column_default from information_schema.columns where table_name = 'workspace_settings' and column_name = 'contact_cooldown_days') = '15' as cooldown_default_15,
  not exists (select 1 from public.workspace_settings where contact_cooldown_days = 45) as no_workspace_left_at_45,
  exists (select 1 from information_schema.columns where table_name = 'handoffs' and column_name = 'source') as handoffs_source_column,
  exists (select 1 from information_schema.columns where table_name = 'handoffs' and column_name = 'note') as handoffs_note_column,
  exists (select 1 from information_schema.columns where table_name = 'campaign_prospects' and column_name = 'handoff_id') as enrollment_handoff_column,
  to_regclass('public.handoffs_manual_open_idx') is not null as one_open_move_index,
  position('handoff_id is not null' in pg_get_functiondef('public.engine_claim_job(uuid, timestamptz)'::regprocedure)) > 0 as cooldown_lets_handoffs_through,
  not has_function_privilege('authenticated', 'public.engine_claim_job(uuid, timestamptz)', 'EXECUTE') as users_cannot_claim_jobs;
