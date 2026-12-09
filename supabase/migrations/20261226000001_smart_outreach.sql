-- =============================================================================
-- Smart outreach: full profile context, AI-picked plays, outcomes, signals.
--
-- 1. prospect_profiles: the whole LinkedIn profile read (raw JSON) and its work
--    history normalized with dates. Written whenever the engine reads a profile
--    (before an invitation, visit or message: no extra LinkedIn request), or by a
--    refresh before the AI picks a play (Unipile within the account's daily
--    limit, else HarvestAPI). One row per prospect.
--
-- 2. outreach_decisions: for steps with ai_mode = 'smart', the AI first picks a
--    play (pitch, check_in, referral_ask, wait, skip) with a reason, from the
--    prospect's full context and what has worked before. Message plays become a
--    draft a person reviews; wait sets a revisit date; skip ends the lead in
--    this campaign. Each row keeps the segment it was made for (time in role,
--    seniority), so outcomes can be compared per play and segment.
--
-- 3. outreach_play_outcomes (view): each message play, when it was sent, and the
--    first reply within 30 days with its intent.
--
-- 4. prospect_signals: timing events that wake a waiting lead early: a job
--    change seen on a profile read, an upcoming work anniversary.
--
-- Idempotent: safe to run more than once.
-- =============================================================================

-- 1. Profiles -----------------------------------------------------------------------
create table if not exists public.prospect_profiles (
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  prospect_id uuid not null,
  provider_id text,
  source text not null check (source in ('unipile', 'harvest')),
  headline text,
  location text,
  about text,
  positions jsonb not null default '[]'::jsonb,   -- [{title, company, companyKey, start, end, current, location, description}], current first
  raw jsonb,                                       -- the provider's profile JSON, as read
  read_at timestamptz not null default now(),
  primary key (prospect_id),
  foreign key (workspace_id, prospect_id) references public.prospects (workspace_id, id) on delete cascade
);
create index if not exists prospect_profiles_ws_idx on public.prospect_profiles (workspace_id, read_at);

alter table public.prospect_profiles enable row level security;
drop policy if exists prospect_profiles_select on public.prospect_profiles;
create policy prospect_profiles_select on public.prospect_profiles for select to authenticated
  using (public.has_workspace_role(workspace_id, 'viewer'));
revoke all on public.prospect_profiles from anon;
revoke insert, update, delete on public.prospect_profiles from authenticated;
grant select on public.prospect_profiles to authenticated;
grant all on public.prospect_profiles to service_role;

-- 2. Decisions ----------------------------------------------------------------------
alter table public.campaign_steps drop constraint if exists campaign_steps_ai_mode_check;
alter table public.campaign_steps add constraint campaign_steps_ai_mode_check check (ai_mode in ('review', 'smart'));

create table if not exists public.outreach_decisions (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  campaign_id uuid not null,
  campaign_prospect_id uuid not null,
  step_id uuid not null,
  prospect_id uuid not null,
  account_id uuid,
  play text not null check (play in ('pitch', 'check_in', 'referral_ask', 'wait', 'skip')),
  reason text,
  revisit_at timestamptz,                          -- wait: when the AI looks again
  -- drafted: a draft waits for review. waiting / skipped: no message. woken: a signal or the
  -- revisit date brought them back. replaced: a person picked another play or discarded the draft.
  status text not null default 'drafted' check (status in ('drafted', 'waiting', 'skipped', 'woken', 'replaced')),
  segment jsonb not null default '{}'::jsonb,      -- {tenure, seniority, months_in_role}
  forced boolean not null default false,           -- a person chose the play
  draft_id uuid references public.ai_drafts (id) on delete set null,
  model text,
  woken_at timestamptz,
  woken_by text,                                   -- revisit | job_change | work_anniversary
  created_at timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, campaign_id) references public.campaigns (workspace_id, id) on delete cascade,
  foreign key (workspace_id, campaign_prospect_id) references public.campaign_prospects (workspace_id, id) on delete cascade,
  foreign key (workspace_id, prospect_id) references public.prospects (workspace_id, id) on delete cascade
);
create index if not exists outreach_decisions_prospect_idx on public.outreach_decisions (prospect_id, created_at desc);
create index if not exists outreach_decisions_ws_idx on public.outreach_decisions (workspace_id, created_at desc);
create index if not exists outreach_decisions_waiting_idx on public.outreach_decisions (workspace_id, revisit_at) where status = 'waiting';

alter table public.outreach_decisions enable row level security;
drop policy if exists outreach_decisions_select on public.outreach_decisions;
create policy outreach_decisions_select on public.outreach_decisions for select to authenticated
  using (public.has_workspace_role(workspace_id, 'viewer'));
revoke all on public.outreach_decisions from anon;
revoke insert, update, delete on public.outreach_decisions from authenticated;
grant select on public.outreach_decisions to authenticated;
grant all on public.outreach_decisions to service_role;

alter table public.ai_drafts add column if not exists decision_id uuid references public.outreach_decisions (id) on delete set null;
alter table public.ai_drafts add column if not exists play text check (play in ('pitch', 'check_in', 'referral_ask'));

-- 3. Outcomes -----------------------------------------------------------------------
-- A reply counts when it comes within 30 days of the send. Auto-replies don't count.
-- Without a classification (classifier off) the enrollment's replied_at still counts, intent unknown.
create or replace view public.outreach_play_outcomes with (security_invoker = true) as
select
  d.id as decision_id,
  d.workspace_id,
  d.campaign_id,
  d.prospect_id,
  d.play,
  d.forced,
  d.segment,
  d.created_at as decided_at,
  a.status as draft_status,
  a.body as message,
  j.completed_at as sent_at,
  coalesce(r.created_at, case when cp.replied_at > j.completed_at and cp.replied_at < j.completed_at + interval '30 days' then cp.replied_at end) as replied_at,
  r.intent as reply_intent
from public.outreach_decisions d
left join public.ai_drafts a on a.id = d.draft_id
left join public.sending_jobs j on j.id = a.job_id and j.status = 'succeeded'
left join public.campaign_prospects cp on cp.id = d.campaign_prospect_id
left join lateral (
  select rc.intent, rc.created_at
  from public.reply_classifications rc
  where rc.workspace_id = d.workspace_id and rc.prospect_id = d.prospect_id
    and j.completed_at is not null
    and rc.created_at > j.completed_at and rc.created_at < j.completed_at + interval '30 days'
    and rc.intent <> 'out_of_office'
  order by rc.created_at
  limit 1
) r on true
where d.play in ('pitch', 'check_in', 'referral_ask');

revoke all on public.outreach_play_outcomes from anon;
grant select on public.outreach_play_outcomes to authenticated, service_role;

-- 4. Signals ------------------------------------------------------------------------
create table if not exists public.prospect_signals (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  prospect_id uuid not null,
  kind text not null check (kind in ('job_change', 'work_anniversary')),
  dedupe_key text not null,                        -- e.g. the new employer, or the anniversary date
  detail jsonb not null default '{}'::jsonb,
  occurred_at timestamptz not null default now(),
  unique (prospect_id, kind, dedupe_key),
  foreign key (workspace_id, prospect_id) references public.prospects (workspace_id, id) on delete cascade
);
create index if not exists prospect_signals_prospect_idx on public.prospect_signals (prospect_id, occurred_at desc);

alter table public.prospect_signals enable row level security;
drop policy if exists prospect_signals_select on public.prospect_signals;
create policy prospect_signals_select on public.prospect_signals for select to authenticated
  using (public.has_workspace_role(workspace_id, 'viewer'));
revoke all on public.prospect_signals from anon;
revoke insert, update, delete on public.prospect_signals from authenticated;
grant select on public.prospect_signals to authenticated;
grant all on public.prospect_signals to service_role;
