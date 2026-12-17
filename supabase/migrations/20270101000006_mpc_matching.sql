-- MpcBrain step 2: matching on Wilbur jobs.
-- Candidates in a workspace who want the same role family x track x market share one search of
-- Wilbur's handy_jobs; each candidate's own filters and scores run at read time.

create table public.mpc_shared_searches (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  search_key text not null,
  role_kind text not null check (role_kind in ('family', 'title')),
  role_family text not null default '',
  role_title text not null default '',
  role_track text not null check (role_track in ('ic', 'manager', 'executive')),
  market_kind text not null check (market_kind in ('metro', 'remote')),
  market_country text not null default 'US',
  metro_id text not null default '',
  metro_label text not null default '',
  status text not null default 'active' check (status in ('active', 'paused', 'archived')),
  last_run_at timestamptz,
  last_run_status text not null default '',
  last_run_error text not null default '',
  last_run_jobs integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, search_key),
  unique (workspace_id, id)
);
create index mpc_shared_searches_due_idx on public.mpc_shared_searches (status, last_run_at nulls first);

create table public.mpc_candidate_searches (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  candidate_id uuid not null,
  search_id uuid not null,
  created_at timestamptz not null default now(),
  unique (candidate_id, search_id),
  foreign key (workspace_id, candidate_id) references public.mpc_candidates (workspace_id, id) on delete cascade,
  foreign key (workspace_id, search_id) references public.mpc_shared_searches (workspace_id, id) on delete cascade
);
create index mpc_candidate_searches_search_idx on public.mpc_candidate_searches (search_id);

create table public.mpc_search_jobs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  search_id uuid not null,
  warehouse_job_id text not null,
  title text not null default '',
  company_name text not null default '',
  company_domain text not null default '',
  company_linkedin_url text not null default '',
  company_logo_url text not null default '',
  warehouse_company_id text not null default '',
  listing_url text not null default '',
  location_label text not null default '',
  work_model text not null default '',
  experience_level text not null default '',
  industries text[] not null default '{}'::text[],
  company_size text not null default '',
  -- {"pay": {"min","max","currency","period"} | null, "flags": [...]}; empty means unknown (neutral).
  job_terms jsonb not null default '{}'::jsonb,
  date_posted timestamptz,
  first_seen_at timestamptz not null default now(),
  unique (search_id, warehouse_job_id),
  foreign key (workspace_id, search_id) references public.mpc_shared_searches (workspace_id, id) on delete cascade
);
create index mpc_search_jobs_search_posted_idx on public.mpc_search_jobs (search_id, date_posted desc nulls last);

-- Company stage is a fact about the company, not workspace data: service role only.
create table public.mpc_company_stages (
  company_key text primary key,
  stage text,
  state text not null default 'unknown' check (state in ('known', 'inferred', 'unknown')),
  source text not null default '',
  evidence text not null default '',
  as_of text not null default '',
  resolved_at timestamptz not null default now()
);

alter table public.mpc_shared_searches enable row level security;
alter table public.mpc_candidate_searches enable row level security;
alter table public.mpc_search_jobs enable row level security;
alter table public.mpc_company_stages enable row level security;
create policy mpc_shared_searches_select on public.mpc_shared_searches for select to authenticated
  using (public.has_workspace_role(workspace_id, 'viewer'));
create policy mpc_candidate_searches_select on public.mpc_candidate_searches for select to authenticated
  using (public.has_workspace_role(workspace_id, 'viewer'));
create policy mpc_search_jobs_select on public.mpc_search_jobs for select to authenticated
  using (public.has_workspace_role(workspace_id, 'viewer'));
revoke all on public.mpc_shared_searches, public.mpc_candidate_searches, public.mpc_search_jobs, public.mpc_company_stages from anon;
revoke all on public.mpc_company_stages from authenticated;
grant select on public.mpc_shared_searches, public.mpc_candidate_searches, public.mpc_search_jobs to authenticated;
grant all on public.mpc_shared_searches, public.mpc_candidate_searches, public.mpc_search_jobs, public.mpc_company_stages to service_role;

