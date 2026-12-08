-- =============================================================================
-- "Add to Instantly" step, and a withdrawal delay of its own.
--
-- 1. An 'instantly' step contacts no one on LinkedIn: it adds the lead to an
--    Instantly campaign (several campaign ids split leads A/B). Typical use:
--    "If not accepted" after a few days, email them instead. The step's body
--    holds the Instantly campaign id(s), its subject the NAME of the
--    environment variable holding the Instantly API key (never the key).
--    A prospect without an email waits on the step (paused) until one is set.
--
-- 2. withdraw_after_days: when to withdraw a pending invitation. Null keeps
--    the old behaviour (withdraw at invite_timeout_days), so a campaign can
--    start the "not accepted" steps after 3 days but leave the invitation
--    open until day 10.
-- =============================================================================

alter type public.step_action add value if not exists 'instantly';

alter table public.campaigns
  add column if not exists withdraw_after_days integer
  check (withdraw_after_days is null or withdraw_after_days between 1 and 90);

-- One row per enrollment and step: what was sent to Instantly, and its answer.
create table public.instantly_pushes (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  campaign_id uuid not null,
  campaign_prospect_id uuid not null,
  step_id uuid,
  prospect_id uuid not null,
  instantly_campaign_id text not null check (char_length(instantly_campaign_id) between 1 and 100),
  key_env text not null check (key_env ~ '^INSTANTLY[A-Z0-9_]*_API_KEY$'),
  email text not null,
  status text not null default 'pending' check (status in ('pending', 'sent', 'failed')),
  attempts integer not null default 0,
  instantly_lead_id text,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (campaign_prospect_id, step_id),
  foreign key (workspace_id, campaign_id) references public.campaigns (workspace_id, id) on delete cascade,
  foreign key (workspace_id, campaign_prospect_id) references public.campaign_prospects (workspace_id, id) on delete cascade,
  foreign key (workspace_id, prospect_id) references public.prospects (workspace_id, id) on delete cascade
);
create index instantly_pushes_campaign_idx on public.instantly_pushes (campaign_id, created_at);
create trigger instantly_pushes_updated_at before update on public.instantly_pushes
  for each row execute function public.set_updated_at();

-- Read for workspace members; written only by the engine (service role).
alter table public.instantly_pushes enable row level security;
create policy instantly_pushes_select on public.instantly_pushes for select to authenticated
  using (public.has_workspace_role(workspace_id, 'viewer'));
revoke all on public.instantly_pushes from anon;
grant select on public.instantly_pushes to authenticated;
grant all on public.instantly_pushes to service_role;

-- Finds the enrollments waiting for an email when one is added.
create index if not exists campaign_prospects_waiting_email_idx
  on public.campaign_prospects (prospect_id)
  where status = 'paused' and last_error = 'Waiting for an email address';
