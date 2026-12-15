-- MpcBrain foundation ("MPC'able Candidates"): interviews pulled from Fathom, the recruiter's
-- MPC'able yes/no on each, candidates built from the yeses, and the context each profile reads.
-- Only workspaces with mpc_enabled see any of it (today: Recruitcha).

alter table public.workspace_settings add column if not exists mpc_enabled boolean not null default false;

create table public.mpc_candidates (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  -- The company-wide person, once we know their LinkedIn (people needs an identifier).
  person_id uuid references public.people (id) on delete set null,
  recruiter_id uuid references auth.users (id) on delete set null,
  status text not null default 'active' check (status in ('active', 'off_market', 'placed', 'withdrawn', 'archived')),
  source text not null default 'fathom' check (source in ('fathom', 'atlas', 'manual', 'import')),
  atlas_person_id text,
  first_name text,
  last_name text,
  full_name text not null,
  title text,
  company_name text,
  primary_email text,
  emails text[] not null default '{}',
  linkedin_url text,
  location_text text,
  resume_text text,
  resume_filename text,
  profile jsonb,
  -- Dealbreaker guard: lines from the call the profile has nothing for (pay, work model, visa, won'ts).
  profile_flags jsonb not null default '[]',
  profile_model text,
  profile_error text,
  profile_built_at timestamptz,
  last_confirmed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, id)
);
create unique index mpc_candidates_ws_email_key on public.mpc_candidates (workspace_id, lower(primary_email)) where primary_email is not null;
create unique index mpc_candidates_ws_atlas_key on public.mpc_candidates (workspace_id, atlas_person_id) where atlas_person_id is not null;
create index mpc_candidates_ws_status_idx on public.mpc_candidates (workspace_id, status, updated_at desc);
create trigger mpc_candidates_updated_at before update on public.mpc_candidates
  for each row execute function public.set_updated_at();

-- One row per Fathom call with someone outside the team. decision: pending until the recruiter
-- answers "MPC'able?"; yes builds a candidate, no is remembered so the call never asks again.
create table public.mpc_interviews (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  fathom_recording_id bigint not null,
  title text not null default '',
  occurred_at timestamptz not null,
  duration_seconds int,
  recorded_by_email text,
  recorded_by_name text,
  interviewee_name text,
  interviewee_email text,
  invitees jsonb not null default '[]',
  share_url text,
  fathom_url text,
  summary_text text,
  transcript_text text,
  decision text not null default 'pending' check (decision in ('pending', 'mpc', 'not_mpc')),
  decided_by uuid references auth.users (id) on delete set null,
  decided_at timestamptz,
  candidate_id uuid,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, fathom_recording_id),
  foreign key (workspace_id, candidate_id) references public.mpc_candidates (workspace_id, id) on delete set null (candidate_id)
);
create index mpc_interviews_ws_pending_idx on public.mpc_interviews (workspace_id, occurred_at desc) where decision = 'pending';
create index mpc_interviews_ws_occurred_idx on public.mpc_interviews (workspace_id, occurred_at desc);
create trigger mpc_interviews_updated_at before update on public.mpc_interviews
  for each row execute function public.set_updated_at();

-- What a profile is built from: resumes, call transcripts, notes.
create table public.mpc_context_items (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  candidate_id uuid not null,
  kind text not null check (kind in ('resume', 'transcript', 'call_note', 'atlas_note', 'recruiter_note')),
  source text not null check (source in ('fathom', 'atlas', 'manual', 'import')),
  external_id text not null,
  title text not null default '',
  content_text text not null,
  occurred_at timestamptz,
  created_at timestamptz not null default now(),
  unique (candidate_id, source, external_id),
  foreign key (workspace_id, candidate_id) references public.mpc_candidates (workspace_id, id) on delete cascade
);
create index mpc_context_items_candidate_idx on public.mpc_context_items (candidate_id, occurred_at desc);

-- Fathom sync cursor per workspace.
alter table public.workspace_settings add column if not exists mpc_fathom_synced_at timestamptz;

-- Read for workspace members; every change goes through server actions (role-checked) or crons.
alter table public.mpc_candidates enable row level security;
alter table public.mpc_interviews enable row level security;
alter table public.mpc_context_items enable row level security;
create policy mpc_candidates_select on public.mpc_candidates for select to authenticated
  using (public.has_workspace_role(workspace_id, 'viewer'));
create policy mpc_interviews_select on public.mpc_interviews for select to authenticated
  using (public.has_workspace_role(workspace_id, 'viewer'));
create policy mpc_context_items_select on public.mpc_context_items for select to authenticated
  using (public.has_workspace_role(workspace_id, 'viewer'));
revoke all on public.mpc_candidates, public.mpc_interviews, public.mpc_context_items from anon;
grant select on public.mpc_candidates, public.mpc_interviews, public.mpc_context_items to authenticated;
grant all on public.mpc_candidates, public.mpc_interviews, public.mpc_context_items to service_role;
