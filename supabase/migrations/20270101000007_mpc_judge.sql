-- MpcBrain step 3: the AI judge's verdicts.
-- One row per candidate x job x profile version (profile_hash): per-factor ratings with quotes,
-- which code turns into a score change. A profile change gives a new hash, so the job is judged
-- again. cost_usd is this job's share of the model call, for the daily per-workspace cap.

create table public.mpc_match_judgments (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  candidate_id uuid not null,
  warehouse_job_id text not null,
  profile_hash text not null,
  model text not null default '',
  judgment jsonb not null default '{}'::jsonb,
  cost_usd numeric(10, 6) not null default 0,
  created_at timestamptz not null default now(),
  unique (candidate_id, warehouse_job_id, profile_hash),
  foreign key (workspace_id, candidate_id) references public.mpc_candidates (workspace_id, id) on delete cascade
);
create index mpc_match_judgments_spend_idx on public.mpc_match_judgments (workspace_id, created_at);

alter table public.mpc_match_judgments enable row level security;
create policy mpc_match_judgments_select on public.mpc_match_judgments for select to authenticated
  using (public.has_workspace_role(workspace_id, 'viewer'));
revoke all on public.mpc_match_judgments from anon;
grant select on public.mpc_match_judgments to authenticated;
grant all on public.mpc_match_judgments to service_role;
