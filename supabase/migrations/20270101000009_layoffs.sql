-- Layoff tracker: layoffs at tech employers, with the Bay Area flagged, to feed
-- sourcing (people the team knows at those companies) and RecruiterBrain (a
-- layoff at a waiting lead's employer wakes them). See notes/layoffs.md.
--
-- Sources (src/lib/layoffs, filled daily by /api/cron/layoffs):
--   ca_warn      California EDD WARN report: official notices, site address,
--                headcount, effective date. Sites with 75+ employees.
--   layoffs_fyi  Layoffs.fyi: crowdsourced tech layoffs, startups included.
-- Public facts about companies, shared by every workspace.

create table if not exists public.layoff_events (
  id uuid primary key default gen_random_uuid(),
  source text not null check (source in ('ca_warn', 'layoffs_fyi')),
  source_key text not null,                    -- stable per source (WARN: hash of company, address and notice date; layoffs.fyi: slug|date)
  company text not null,                       -- cleaned: the dba name, without site or legal suffixes
  company_raw text not null,
  company_key text not null,                   -- lib/layoffs/normalize companyKey: matches LinkedIn employers
  company_norm text generated always as (public.normalize_company_name(company)) stored,
  matched_company_id text references public.market_companies (id) on delete set null,
  announced_on date not null,                  -- WARN notice date, or the layoffs.fyi date
  effective_on date,
  employees integer,
  percent numeric(5, 4) check (percent is null or (percent > 0 and percent <= 1)),
  kind text check (kind in ('layoff', 'closure', 'relocation')),
  county text,
  address text,
  industry text,
  country text,
  bay_area boolean,                            -- null while unknown
  tech boolean not null default false,
  source_url text,
  about text,
  enriched_at timestamptz,                     -- layoffs.fyi: company page read (industry, country, description)
  first_seen_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (source, source_key)
);
create index if not exists layoff_events_recent_idx on public.layoff_events (announced_on desc) where tech;
create index if not exists layoff_events_company_key_idx on public.layoff_events (company_key, announced_on desc);
create index if not exists layoff_events_matched_idx on public.layoff_events (matched_company_id, announced_on desc) where matched_company_id is not null;
create index if not exists layoff_events_enrich_idx on public.layoff_events (first_seen_at) where source = 'layoffs_fyi' and enriched_at is null;

alter table public.layoff_events enable row level security;
drop policy if exists layoff_events_select on public.layoff_events;
create policy layoff_events_select on public.layoff_events for select to authenticated using (true);
grant select on public.layoff_events to authenticated;
revoke insert, update, delete on public.layoff_events from anon, authenticated;
grant all on public.layoff_events to service_role;

-- Bay Area places in an HQ location (kept in step with lib/layoffs/normalize BAY_PLACES).
create or replace function public.is_bay_area_place(p text) returns boolean
language sql immutable parallel safe set search_path = public as $$
  select coalesce(p, '') ~* '\m(bay area|silicon valley|san francisco|oakland|berkeley|emeryville|alameda|contra costa|marin|sonoma|solano|fremont|hayward|pleasanton|san ramon|walnut creek|san jose|santa clara|sunnyvale|mountain view|palo alto|menlo park|redwood city|redwood shores|san mateo|foster city|burlingame|san bruno|south san francisco|cupertino|los altos|los gatos|milpitas|san carlos|millbrae|half moon bay|sausalito|mill valley|san rafael|novato|petaluma|santa rosa|napa|vallejo|benicia|santa cruz|scotts valley)\M'
$$;

-- Matches unmatched layoff events to market_companies by normalized name (the
-- cleaned name or the filer's name). A name with several companies is matched
-- only when exactly one of them is headquartered in the Bay Area. Then marks
-- layoffs.fyi events Bay Area when their company's HQ is there. Returns how
-- many events were matched.
create or replace function public.match_layoff_events() returns integer
language plpgsql security definer set search_path = public as $$
declare matched integer;
begin
  with cand as (
    select distinct e.id as event_id, c.id as company_id, public.is_bay_area_place(c.hq_location) as bay
    from public.layoff_events e
    join public.market_companies c on c.name_norm = e.company_norm and c.merged_into is null
    where e.matched_company_id is null
    union
    select distinct e.id, c.id, public.is_bay_area_place(c.hq_location)
    from public.layoff_events e
    join public.market_companies c on c.name_norm = public.normalize_company_name(e.company_raw) and c.merged_into is null
    where e.matched_company_id is null
  ), ranked as (
    select event_id, company_id,
      count(*) over (partition by event_id) as n,
      count(*) filter (where bay) over (partition by event_id) as n_bay,
      bay
    from cand
  ), pick as (
    select distinct on (event_id) event_id, company_id
    from ranked
    where n = 1 or (n_bay = 1 and bay)
    order by event_id
  )
  update public.layoff_events e set matched_company_id = pick.company_id, updated_at = now()
  from pick where pick.event_id = e.id;
  get diagnostics matched = row_count;

  update public.layoff_events e set bay_area = true, updated_at = now()
  from public.market_companies c
  where e.matched_company_id = c.id and e.source = 'layoffs_fyi' and e.bay_area is null and public.is_bay_area_place(c.hq_location);
  return matched;
end $$;
revoke all on function public.match_layoff_events() from public, anon, authenticated;
grant execute on function public.match_layoff_events() to service_role;

-- A layoff at a waiting lead's employer wakes them (lib/layoffs/wakes).
alter table public.prospect_signals drop constraint if exists prospect_signals_kind_check;
alter table public.prospect_signals
  add constraint prospect_signals_kind_check
  check (kind in ('job_change', 'work_anniversary', 'company_news', 'they_wrote', 'matching_role', 'layoff'));
