-- =============================================================================
-- 1. Names from the LinkedIn profile.
--    Prospects imported as bare profile URLs have no names, so a note that
--    says {{first_name}} can't be rendered when the job is created. Such jobs
--    are created with render_pending: the executor renders them right after
--    the profile read it already makes, so filling the names costs no extra
--    LinkedIn profile view.
--
-- 2. Hand-off to Aimfox, with approval.
--    A "handoff" step (typically "When they accept", wait 30 minutes) queues
--    the lead for a person to approve. A reply before then stops the steps
--    (the LinkedIn reply trigger), so only leads who stayed silent are queued.
--    Approving adds the lead to an Aimfox campaign through Aimfox's API.
--    The step's body holds the Aimfox campaign id and its subject the name of
--    the environment variable holding the Aimfox API key (never the key).
-- =============================================================================

alter type public.step_action add value if not exists 'handoff';

alter table public.sending_jobs
  add column if not exists render_pending boolean not null default false;

create table public.handoffs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  campaign_id uuid not null,
  campaign_prospect_id uuid not null,
  step_id uuid,
  prospect_id uuid not null,
  account_id uuid,                                   -- the sender they connected with
  provider text not null default 'aimfox' check (provider in ('aimfox')),
  target_campaign_id text not null check (char_length(target_campaign_id) between 1 and 100),
  key_env text not null check (key_env ~ '^[A-Z0-9_]*AIMFOX_API_KEY$'),
  profile_url text not null,
  status text not null default 'pending' check (status in ('pending', 'sent', 'dismissed', 'failed')),
  decided_by uuid references auth.users (id) on delete set null,
  decided_at timestamptz,
  error text,
  response jsonb,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, id),
  unique (campaign_prospect_id, step_id),
  foreign key (workspace_id, campaign_id) references public.campaigns (workspace_id, id) on delete cascade,
  foreign key (workspace_id, campaign_prospect_id) references public.campaign_prospects (workspace_id, id) on delete cascade,
  foreign key (workspace_id, prospect_id) references public.prospects (workspace_id, id) on delete cascade,
  foreign key (workspace_id, account_id) references public.linkedin_accounts (workspace_id, id) on delete set null (account_id)
);
create index handoffs_ws_pending_idx on public.handoffs (workspace_id, created_at) where status = 'pending';
create trigger handoffs_updated_at before update on public.handoffs
  for each row execute function public.set_updated_at();

-- Read for workspace members; every change goes through server actions (role-checked) or the engine.
alter table public.handoffs enable row level security;
create policy handoffs_select on public.handoffs for select to authenticated
  using (public.has_workspace_role(workspace_id, 'viewer'));
revoke all on public.handoffs from anon;
grant select on public.handoffs to authenticated;
grant all on public.handoffs to service_role;
