-- MpcBrain step 4: hiring managers.
--
-- mpc_company_people: people at a company (LinkedIn slug + domain), with any email or phone
-- found for them. A fact about the company, shared like Wilbur: service role only. Filled from
-- the old RecruitchaGTM hiring_manager_cache (one-time import), Crustdata and Harvest searches.
--
-- mpc_hiring_managers: who hires for a desk (role family : track) at a company, picked from
-- those people, per workspace. Reused for 30 days.
--
-- mpc_hm_searches: every paid people search (provider, cost), for the daily cap and so a
-- company is not searched again too soon.
--
-- mpc_import_cursors: progress of one-time imports, so each sync run picks up where it stopped.

create table public.mpc_company_people (
  id uuid primary key default gen_random_uuid(),
  company_domain text not null,
  linkedin_slug text not null,
  linkedin_url text not null default '',
  full_name text not null default '',
  title text not null default '',
  email text not null default '',
  phone text not null default '',
  location text not null default '',
  source text not null default '',
  seen_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (company_domain, linkedin_slug)
);
create index mpc_company_people_slug_idx on public.mpc_company_people (linkedin_slug);

create table public.mpc_hiring_managers (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  company_domain text not null,
  desk text not null,
  company_name text not null default '',
  -- [{slug, full_name, title, linkedin_url, email, phone, source, why}]
  people jsonb not null default '[]'::jsonb,
  source text not null default '',
  searched_at timestamptz not null default now(),
  unique (workspace_id, company_domain, desk)
);

create table public.mpc_hm_searches (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  company_domain text not null,
  desk text not null,
  provider text not null,
  found integer not null default 0,
  cost_usd numeric(10, 6) not null default 0,
  error text not null default '',
  created_at timestamptz not null default now()
);
create index mpc_hm_searches_spend_idx on public.mpc_hm_searches (workspace_id, created_at);
create index mpc_hm_searches_company_idx on public.mpc_hm_searches (company_domain, desk, created_at desc);

create table public.mpc_import_cursors (
  name text primary key,
  cursor text not null default '',
  rows integer not null default 0,
  done boolean not null default false,
  error text not null default '',
  updated_at timestamptz not null default now()
);

-- Merge people in: a blank email, phone or title never wipes a known one.
create or replace function public.mpc_merge_company_people(rows jsonb)
returns integer
language sql
security invoker
set search_path = public
as $$
  with incoming as (
    select distinct on (lower(r->>'company_domain'), lower(r->>'linkedin_slug'))
      lower(r->>'company_domain') as company_domain,
      lower(r->>'linkedin_slug') as linkedin_slug,
      coalesce(r->>'linkedin_url', '') as linkedin_url,
      coalesce(r->>'full_name', '') as full_name,
      coalesce(r->>'title', '') as title,
      coalesce(r->>'email', '') as email,
      coalesce(r->>'phone', '') as phone,
      coalesce(r->>'location', '') as location,
      coalesce(r->>'source', '') as source,
      coalesce((r->>'seen_at')::timestamptz, now()) as seen_at
    from jsonb_array_elements(rows) r
    where coalesce(r->>'company_domain', '') <> '' and coalesce(r->>'linkedin_slug', '') <> ''
    order by lower(r->>'company_domain'), lower(r->>'linkedin_slug'),
      (coalesce(r->>'email', '') <> '') desc, (coalesce(r->>'phone', '') <> '') desc
  ), merged as (
    insert into public.mpc_company_people as p
      (company_domain, linkedin_slug, linkedin_url, full_name, title, email, phone, location, source, seen_at)
    select company_domain, linkedin_slug, linkedin_url, full_name, title, email, phone, location, source, seen_at from incoming
    on conflict (company_domain, linkedin_slug) do update set
      linkedin_url = coalesce(nullif(excluded.linkedin_url, ''), p.linkedin_url),
      full_name = coalesce(nullif(excluded.full_name, ''), p.full_name),
      title = coalesce(nullif(excluded.title, ''), p.title),
      email = coalesce(nullif(excluded.email, ''), p.email),
      phone = coalesce(nullif(excluded.phone, ''), p.phone),
      location = coalesce(nullif(excluded.location, ''), p.location),
      source = case when excluded.seen_at >= p.seen_at then excluded.source else p.source end,
      seen_at = greatest(excluded.seen_at, p.seen_at),
      updated_at = now()
    returning 1
  )
  select count(*)::integer from merged;
$$;

alter table public.mpc_company_people enable row level security;
alter table public.mpc_hiring_managers enable row level security;
alter table public.mpc_hm_searches enable row level security;
alter table public.mpc_import_cursors enable row level security;
create policy mpc_hiring_managers_select on public.mpc_hiring_managers for select to authenticated
  using (public.has_workspace_role(workspace_id, 'viewer'));
create policy mpc_hm_searches_select on public.mpc_hm_searches for select to authenticated
  using (public.has_workspace_role(workspace_id, 'viewer'));
revoke all on public.mpc_company_people, public.mpc_hiring_managers, public.mpc_hm_searches, public.mpc_import_cursors from anon;
revoke all on public.mpc_company_people, public.mpc_import_cursors from authenticated;
grant select on public.mpc_hiring_managers, public.mpc_hm_searches to authenticated;
grant all on public.mpc_company_people, public.mpc_hiring_managers, public.mpc_hm_searches, public.mpc_import_cursors to service_role;
revoke all on function public.mpc_merge_company_people(jsonb) from public, anon, authenticated;
grant execute on function public.mpc_merge_company_people(jsonb) to service_role;
