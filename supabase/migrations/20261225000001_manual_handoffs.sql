-- =============================================================================
-- Moving leads between campaigns (manual hand-offs), and a 15 day cooldown.
--
-- 1. Contact cooldown: the default drops from 45 to 15 days. Workspaces still
--    on the old default move to 15; a workspace that chose another value keeps it.
--
-- 2. Manual hand-offs. A person can move a lead from one campaign to one or
--    more FoxAim campaigns in any workspace of the same company (e.g. a
--    client's hiring manager campaign and a recruiter's own campaign). Each
--    target is one hand-off row with source 'manual', queued for approval like
--    the hand-offs a campaign step queues. `note` is an optional line for the
--    new campaign's copy ({{redirect_note}}); `requested_by` is who moved them.
--
-- 3. An enrollment created by an approved hand-off records it (handoff_id) and
--    is exempt from the contact cooldown: a person approved that this lead is
--    worked by the target campaign's sender, after the sender who handed off.
--
-- Idempotent: safe to run more than once.
-- =============================================================================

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
