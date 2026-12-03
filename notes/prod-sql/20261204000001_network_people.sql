-- Paste into the Supabase SQL Editor (FoxAim project) and run once. Safe to re-run.
-- Applies migration 20261204000001_network_people, then prints checks that should all be true.
-- Production has no supabase_migrations.schema_migrations table; the migration is
-- recorded there only if it exists.
begin;

-- Guards. Stop, changing nothing, if this is not the FoxAim database, or if
-- an object this migration creates already exists from somewhere else.
do $$
declare clash text;
begin
  if to_regclass('public.linkedin_relations') is null or to_regclass('public.workspaces') is null then
    raise exception 'Not applied: this does not look like the FoxAim database (missing linkedin_relations or workspaces). Check the project picker.';
  end if;
  -- Already applied by this script before: re-running is fine.
  if to_regclass('public.network_people') is not null
     and obj_description(to_regclass('public.network_people'), 'pg_class') = 'foxaim migration 20261204000001_network_people' then
    return;
  end if;
  select string_agg(x, ', ') into clash from (
    select 'table ' || c.relname as x from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relname in ('company_directory', 'company_sync_state', 'network_people')
    union all
    select 'function ' || p.proname from pg_proc p join pg_namespace n on n.oid = p.pronamespace
      where n.nspname = 'public' and (p.proname in (
        'network_company_name_key', 'network_size_min', 'network_size_band', 'network_linkedin_company_key',
        'network_people_refresh', 'network_people_refresh_flags', 'match_network_companies', 'network_match_stats')
        or p.proname like 'tg\_network\_people\_%')
  ) s;
  if clash is not null then
    raise exception 'Not applied: these already exist in public and would be overwritten: %', clash;
  end if;
end $$;

-- Scalable team network + company directory.
--
-- 1. company_directory: companies copied from Wilbur (jobo_companies, canonical
--    rows only) by a scheduled sync. Shared reference data, not workspace data.
--    (public.companies is already the tenant "company", hence the name.)
-- 2. network_people: one stored row per (workspace, LinkedIn person), kept
--    current by triggers on linkedin_relations, prospects, campaign_prospects
--    and conversations. Replaces the per-request grouping in team_network,
--    which is now a thin view over this table.
-- 3. Company matching: people get a current title/company (parsed from the
--    headline by the app, or read from a full profile), then match_network_companies()
--    links them to company_directory with a confidence.
--
-- Idempotent: safe to run more than once.

-- pg_trgm for contains-searches and fuzzy company names. Supabase keeps
-- extensions in the "extensions" schema; reuse wherever it is if already installed.
do $$ begin
  if not exists (select 1 from pg_extension where extname = 'pg_trgm') then
    create schema if not exists extensions;
    create extension pg_trgm with schema extensions;
  end if;
end $$;

-- Normalization ------------------------------------------------------------------

-- Company names compared on both sides: lowercase, "&" -> "and", punctuation to
-- spaces, leading "the" and trailing legal suffixes removed. Null when nothing is left.
create or replace function public.network_company_name_key(p_name text)
returns text language sql immutable parallel safe set search_path = '' as $$
  select nullif(btrim(regexp_replace(regexp_replace(regexp_replace(regexp_replace(regexp_replace(
    lower(coalesce(p_name, '')),
    '&', ' and ', 'g'),
    '[^[:alnum:]]+', ' ', 'g'),
    '^\s*the\s+', ''),
    '(\s+(inc|incorporated|llc|l l c|ltd|limited|gmbh|corp|corporation|co|plc|sa|s a|ag|bv|b v|nv|pty|pvt|llp|lp|srl|spa|sas))+\s*$', ''),
    '\s+', ' ', 'g')), '')
$$;

-- "https://www.linkedin.com/company/stripe/" -> "stripe" (also numeric ids, schools, showcases).
create or replace function public.network_linkedin_company_key(p_url text)
returns text language sql immutable parallel safe set search_path = '' as $$
  select nullif(lower(substring(p_url from '/(?:company|school|showcase)/([^/?#]+)')), '')
$$;

-- Wilbur sizes mix LinkedIn bands ("11-50"), other ranges ("51-100", "251-500")
-- and raw counts ("44"). Map onto LinkedIn's bands by the lower bound.
create or replace function public.network_size_min(p_raw text)
returns int language sql immutable parallel safe set search_path = '' as $$
  select case when d is null or length(d) > 9 then null else d::int end
  from (select substring(replace(coalesce(p_raw, ''), ',', '') from '([0-9]+)') as d) s
$$;

create or replace function public.network_size_band(p_raw text)
returns text language sql immutable parallel safe set search_path = '' as $$
  select case
    when n is null then null
    when n <= 10 then '1-10'
    when n <= 50 then '11-50'
    when n <= 200 then '51-200'
    when n <= 500 then '201-500'
    when n <= 1000 then '501-1000'
    when n <= 5000 then '1001-5000'
    when n <= 10000 then '5001-10000'
    else '10001+'
  end
  from (select public.network_size_min(p_raw) as n) s
$$;

-- Company directory ----------------------------------------------------------------

create table if not exists public.company_directory (
  id uuid primary key,                      -- jobo_companies.id in Wilbur
  name text not null,
  name_normalized text generated always as (public.network_company_name_key(name)) stored,
  linkedin_url text,
  linkedin_key text generated always as (public.network_linkedin_company_key(linkedin_url)) stored,
  domain text,
  website text,
  logo_url text,
  size_raw text,
  size_band text generated always as (public.network_size_band(size_raw)) stored,
  size_min int generated always as (public.network_size_min(size_raw)) stored,
  funding_stage text,                       -- Wilbur funding_stage_norm: seed, series_a, growth_stage, public, ...
  total_funding_usd bigint,
  last_round_type text,
  last_round_amount_usd bigint,
  last_round_date date,
  industries text[] not null default '{}',
  hq_location text,
  hq_region text,
  country_code text,
  is_agency boolean,
  source_seen_at timestamptz,               -- Wilbur last_seen_at
  synced_at timestamptz not null default now()
);

create index if not exists company_directory_linkedin_key_idx on public.company_directory (linkedin_key) where linkedin_key is not null;
create index if not exists company_directory_domain_idx on public.company_directory (domain) where domain is not null;
create index if not exists company_directory_name_idx on public.company_directory (name_normalized);
create index if not exists company_directory_industries_idx on public.company_directory using gin (industries);
create index if not exists company_directory_size_idx on public.company_directory (size_band);
create index if not exists company_directory_funding_idx on public.company_directory (funding_stage);

alter table public.company_directory enable row level security;
drop policy if exists company_directory_select on public.company_directory;
create policy company_directory_select on public.company_directory for select to authenticated using (true);
revoke insert, update, delete on public.company_directory from authenticated, anon;
grant select on public.company_directory to authenticated;
grant all on public.company_directory to service_role;

-- Sync bookkeeping (one row per source). Service role only.
create table if not exists public.company_sync_state (
  source text primary key,
  cursor text,
  last_run_at timestamptz,
  last_full_sync_at timestamptz,
  rows_synced bigint not null default 0,
  last_error text
);
alter table public.company_sync_state enable row level security;
revoke all on public.company_sync_state from authenticated, anon;
grant all on public.company_sync_state to service_role;

-- Network people ---------------------------------------------------------------------

create table if not exists public.network_people (
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  provider_id text not null,
  public_identifier text,
  display_name text,
  first_name text,
  last_name text,
  sort_name text,
  headline text,
  profile_url text,
  avatar_url text,
  location text,
  industry text,
  first_connected_at timestamptz,
  last_connected_at timestamptz,
  account_ids uuid[] not null default '{}',
  teammate_count int not null default 0,
  is_prospect boolean not null default false,
  in_campaign boolean not null default false,
  has_conversation boolean not null default false,
  -- Current role. From the headline (app parser) or a full profile read.
  current_title text,
  current_company text,
  past_companies text[] not null default '{}',
  company_source text check (company_source in ('headline', 'profile')),
  company_linkedin_key text,                -- from a profile read: company slug or numeric id
  headline_parsed_at timestamptz,           -- null = the app still has to parse this headline
  -- Link to company_directory. company_match null = not attempted yet.
  company_id uuid references public.company_directory (id) on delete set null,
  company_match text check (company_match in ('high', 'medium', 'low', 'none')),
  company_match_method text check (company_match_method in ('linkedin', 'exact_name', 'fuzzy_name')),
  company_matched_at timestamptz,
  updated_at timestamptz not null default now(),
  primary key (workspace_id, provider_id)
);

-- Marker the paste-ready script uses to recognise a re-run.
comment on table public.network_people is 'foxaim migration 20261204000001_network_people';

create index if not exists network_people_ws_recent_idx on public.network_people (workspace_id, first_connected_at desc nulls last, provider_id);
create index if not exists network_people_ws_name_idx on public.network_people (workspace_id, sort_name, provider_id);
create index if not exists network_people_ws_public_idx on public.network_people (workspace_id, public_identifier) where public_identifier is not null;
create index if not exists network_people_accounts_idx on public.network_people using gin (account_ids);
create index if not exists network_people_company_idx on public.network_people (company_id) where company_id is not null;
create index if not exists network_people_ws_match_idx on public.network_people (workspace_id, company_match);
create index if not exists network_people_to_parse_idx on public.network_people (workspace_id) where headline_parsed_at is null and headline is not null;

-- Trigram indexes for contains-searches. Built with the opclass from wherever pg_trgm lives.
do $$
declare
  s text := (select n.nspname from pg_extension e join pg_namespace n on n.oid = e.extnamespace where e.extname = 'pg_trgm');
  c text;
begin
  foreach c in array array['sort_name', 'headline', 'location', 'industry', 'current_title', 'current_company', 'public_identifier'] loop
    execute format('create index if not exists %I on public.network_people using gin (%I %I.gin_trgm_ops)', 'network_people_' || c || '_trgm', c, s);
  end loop;
  execute format('create index if not exists company_directory_name_trgm on public.company_directory using gin (name_normalized %I.gin_trgm_ops)', s);
end $$;

alter table public.network_people enable row level security;
drop policy if exists network_people_select on public.network_people;
create policy network_people_select on public.network_people for select to authenticated
  using (public.has_workspace_role(workspace_id, 'viewer'));
revoke insert, update, delete on public.network_people from authenticated, anon;
grant select on public.network_people to authenticated;
grant all on public.network_people to service_role;

-- Refresh ------------------------------------------------------------------------------

-- Prospect / campaign / conversation flags for the given people (by LinkedIn id
-- or public identifier).
create or replace function public.network_people_refresh_flags(p_workspace_id uuid, p_provider_ids text[], p_public_ids text[] default '{}')
returns void language sql security definer set search_path = public as $$
  update public.network_people n set
    is_prospect = f.is_prospect,
    in_campaign = f.in_campaign,
    has_conversation = f.has_conversation,
    updated_at = now()
  from (
    select n2.provider_id,
      exists (
        select 1 from public.prospects p
        where p.workspace_id = n2.workspace_id and p.deleted_at is null
          and (p.provider_id = n2.provider_id or (n2.public_identifier is not null and p.public_identifier = n2.public_identifier))
      ) as is_prospect,
      exists (
        select 1 from public.prospects p
        join public.campaign_prospects cp on cp.prospect_id = p.id
        where p.workspace_id = n2.workspace_id and p.deleted_at is null
          and (p.provider_id = n2.provider_id or (n2.public_identifier is not null and p.public_identifier = n2.public_identifier))
      ) as in_campaign,
      exists (
        select 1 from public.conversations c
        where c.workspace_id = n2.workspace_id and c.attendee_provider_id = n2.provider_id
      ) as has_conversation
    from public.network_people n2
    where n2.workspace_id = p_workspace_id
      and (n2.provider_id = any (coalesce(p_provider_ids, '{}'))
        or (n2.public_identifier is not null and n2.public_identifier = any (coalesce(p_public_ids, '{}'))))
  ) f
  where n.workspace_id = p_workspace_id and n.provider_id = f.provider_id
    and (n.is_prospect, n.in_campaign, n.has_conversation) is distinct from (f.is_prospect, f.in_campaign, f.has_conversation)
$$;

-- Rebuilds the given people from linkedin_relations (null = whole workspace):
-- inserts new people, updates details, removes people nobody is connected to
-- any more. A changed headline clears the parsed role and company match unless
-- they came from a full profile.
create or replace function public.network_people_refresh(p_workspace_id uuid, p_provider_ids text[] default null)
returns void language plpgsql security definer set search_path = public as $$
begin
  insert into public.network_people as n (
    workspace_id, provider_id, public_identifier, display_name, first_name, last_name, sort_name,
    headline, profile_url, avatar_url, location, industry,
    first_connected_at, last_connected_at, account_ids, teammate_count, updated_at
  )
  select
    r.workspace_id,
    r.provider_id,
    max(r.public_identifier),
    max(r.display_name),
    max(r.first_name),
    max(r.last_name),
    coalesce(max(r.display_name), nullif(concat_ws(' ', max(r.first_name), max(r.last_name)), ''), max(r.public_identifier)),
    max(r.headline),
    max(r.profile_url),
    max(r.avatar_url),
    max(r.location),
    max(r.industry),
    min(coalesce(r.connected_at, r.first_seen_at)),
    max(coalesce(r.connected_at, r.first_seen_at)),
    array_agg(r.account_id order by coalesce(r.connected_at, r.first_seen_at), r.account_id),
    count(*)::int,
    now()
  from public.linkedin_relations r
  where r.workspace_id = p_workspace_id
    and (p_provider_ids is null or r.provider_id = any (p_provider_ids))
  group by r.workspace_id, r.provider_id
  on conflict (workspace_id, provider_id) do update set
    public_identifier = excluded.public_identifier,
    display_name = excluded.display_name,
    first_name = excluded.first_name,
    last_name = excluded.last_name,
    sort_name = excluded.sort_name,
    headline = excluded.headline,
    profile_url = excluded.profile_url,
    avatar_url = excluded.avatar_url,
    location = excluded.location,
    industry = excluded.industry,
    first_connected_at = excluded.first_connected_at,
    last_connected_at = excluded.last_connected_at,
    account_ids = excluded.account_ids,
    teammate_count = excluded.teammate_count,
    headline_parsed_at = case when n.headline is distinct from excluded.headline then null else n.headline_parsed_at end,
    current_title = case when n.headline is distinct from excluded.headline and n.company_source is distinct from 'profile' then null else n.current_title end,
    current_company = case when n.headline is distinct from excluded.headline and n.company_source is distinct from 'profile' then null else n.current_company end,
    past_companies = case when n.headline is distinct from excluded.headline and n.company_source is distinct from 'profile' then '{}' else n.past_companies end,
    company_source = case when n.headline is distinct from excluded.headline and n.company_source is distinct from 'profile' then null else n.company_source end,
    company_id = case when n.headline is distinct from excluded.headline and n.company_source is distinct from 'profile' then null else n.company_id end,
    company_match = case when n.headline is distinct from excluded.headline and n.company_source is distinct from 'profile' then null else n.company_match end,
    company_match_method = case when n.headline is distinct from excluded.headline and n.company_source is distinct from 'profile' then null else n.company_match_method end,
    company_matched_at = case when n.headline is distinct from excluded.headline and n.company_source is distinct from 'profile' then null else n.company_matched_at end,
    updated_at = now()
  where (n.public_identifier, n.display_name, n.first_name, n.last_name, n.headline, n.profile_url, n.avatar_url,
         n.location, n.industry, n.first_connected_at, n.last_connected_at, n.account_ids, n.teammate_count)
    is distinct from
        (excluded.public_identifier, excluded.display_name, excluded.first_name, excluded.last_name, excluded.headline,
         excluded.profile_url, excluded.avatar_url, excluded.location, excluded.industry, excluded.first_connected_at,
         excluded.last_connected_at, excluded.account_ids, excluded.teammate_count);

  delete from public.network_people n
  where n.workspace_id = p_workspace_id
    and (p_provider_ids is null or n.provider_id = any (p_provider_ids))
    and not exists (
      select 1 from public.linkedin_relations r
      where r.workspace_id = n.workspace_id and r.provider_id = n.provider_id
    );

  if p_provider_ids is null then
    perform public.network_people_refresh_flags(p_workspace_id, (select coalesce(array_agg(provider_id), '{}') from public.network_people where workspace_id = p_workspace_id));
  else
    perform public.network_people_refresh_flags(p_workspace_id, p_provider_ids);
  end if;
end $$;

revoke execute on function public.network_people_refresh(uuid, text[]) from public, anon, authenticated;
revoke execute on function public.network_people_refresh_flags(uuid, text[], text[]) from public, anon, authenticated;
grant execute on function public.network_people_refresh(uuid, text[]) to service_role;
grant execute on function public.network_people_refresh_flags(uuid, text[], text[]) to service_role;

-- Triggers (statement level, so a page of 50 relations is one refresh) ------------
-- Transition tables are named per event, so insert, update and delete each get a function.

create or replace function public.tg_network_people_relations()
returns trigger language plpgsql security definer set search_path = public as $$
declare rec record;
begin
  for rec in
    select workspace_id, array_agg(distinct provider_id) as ids
    from (
      select workspace_id, provider_id from changed_new
      union all
      select workspace_id, provider_id from changed_old
    ) c
    group by workspace_id
  loop
    perform public.network_people_refresh(rec.workspace_id, rec.ids);
  end loop;
  return null;
end $$;

create or replace function public.tg_network_people_relations_ins()
returns trigger language plpgsql security definer set search_path = public as $$
declare rec record;
begin
  for rec in select workspace_id, array_agg(distinct provider_id) as ids from changed_new group by workspace_id loop
    perform public.network_people_refresh(rec.workspace_id, rec.ids);
  end loop;
  return null;
end $$;

create or replace function public.tg_network_people_relations_del()
returns trigger language plpgsql security definer set search_path = public as $$
declare rec record;
begin
  for rec in select workspace_id, array_agg(distinct provider_id) as ids from changed_old group by workspace_id loop
    perform public.network_people_refresh(rec.workspace_id, rec.ids);
  end loop;
  return null;
end $$;

drop trigger if exists network_people_relations_ins on public.linkedin_relations;
drop trigger if exists network_people_relations_upd on public.linkedin_relations;
drop trigger if exists network_people_relations_del on public.linkedin_relations;
create trigger network_people_relations_ins after insert on public.linkedin_relations
  referencing new table as changed_new for each statement execute function public.tg_network_people_relations_ins();
create trigger network_people_relations_upd after update on public.linkedin_relations
  referencing old table as changed_old new table as changed_new for each statement execute function public.tg_network_people_relations();
create trigger network_people_relations_del after delete on public.linkedin_relations
  referencing old table as changed_old for each statement execute function public.tg_network_people_relations_del();

-- Prospects: added, deleted (soft or hard), or their LinkedIn ids resolved.
create or replace function public.tg_network_people_prospects_ins()
returns trigger language plpgsql security definer set search_path = public as $$
declare rec record;
begin
  for rec in
    select workspace_id,
      coalesce(array_agg(distinct provider_id) filter (where provider_id is not null), '{}') as ids,
      coalesce(array_agg(distinct public_identifier) filter (where public_identifier is not null), '{}') as pubs
    from changed_new group by workspace_id
  loop
    perform public.network_people_refresh_flags(rec.workspace_id, rec.ids, rec.pubs);
  end loop;
  return null;
end $$;

create or replace function public.tg_network_people_prospects_del()
returns trigger language plpgsql security definer set search_path = public as $$
declare rec record;
begin
  for rec in
    select workspace_id,
      coalesce(array_agg(distinct provider_id) filter (where provider_id is not null), '{}') as ids,
      coalesce(array_agg(distinct public_identifier) filter (where public_identifier is not null), '{}') as pubs
    from changed_old group by workspace_id
  loop
    perform public.network_people_refresh_flags(rec.workspace_id, rec.ids, rec.pubs);
  end loop;
  return null;
end $$;

-- Only the columns that affect the flags; prospect edits (names, tags) skip this.
create or replace function public.tg_network_people_prospects_upd()
returns trigger language plpgsql security definer set search_path = public as $$
declare rec record;
begin
  for rec in
    select workspace_id,
      coalesce(array_agg(distinct provider_id) filter (where provider_id is not null), '{}') as ids,
      coalesce(array_agg(distinct public_identifier) filter (where public_identifier is not null), '{}') as pubs
    from (
      select o.workspace_id, o.provider_id, o.public_identifier from changed_old o join changed_new n on n.id = o.id
      where (o.provider_id, o.public_identifier, o.deleted_at is null) is distinct from (n.provider_id, n.public_identifier, n.deleted_at is null)
      union all
      select n.workspace_id, n.provider_id, n.public_identifier from changed_old o join changed_new n on n.id = o.id
      where (o.provider_id, o.public_identifier, o.deleted_at is null) is distinct from (n.provider_id, n.public_identifier, n.deleted_at is null)
    ) c
    group by workspace_id
  loop
    perform public.network_people_refresh_flags(rec.workspace_id, rec.ids, rec.pubs);
  end loop;
  return null;
end $$;

drop trigger if exists network_people_prospects_ins on public.prospects;
drop trigger if exists network_people_prospects_upd on public.prospects;
drop trigger if exists network_people_prospects_del on public.prospects;
create trigger network_people_prospects_ins after insert on public.prospects
  referencing new table as changed_new for each statement execute function public.tg_network_people_prospects_ins();
create trigger network_people_prospects_upd after update on public.prospects
  referencing old table as changed_old new table as changed_new for each statement execute function public.tg_network_people_prospects_upd();
create trigger network_people_prospects_del after delete on public.prospects
  referencing old table as changed_old for each statement execute function public.tg_network_people_prospects_del();

-- Campaign enrollments (only adds and removals change in_campaign).
create or replace function public.tg_network_people_enrollments_ins()
returns trigger language plpgsql security definer set search_path = public as $$
declare rec record;
begin
  for rec in
    select p.workspace_id,
      coalesce(array_agg(distinct p.provider_id) filter (where p.provider_id is not null), '{}') as ids,
      coalesce(array_agg(distinct p.public_identifier) filter (where p.public_identifier is not null), '{}') as pubs
    from changed_new c join public.prospects p on p.id = c.prospect_id
    group by p.workspace_id
  loop
    perform public.network_people_refresh_flags(rec.workspace_id, rec.ids, rec.pubs);
  end loop;
  return null;
end $$;

create or replace function public.tg_network_people_enrollments_del()
returns trigger language plpgsql security definer set search_path = public as $$
declare rec record;
begin
  for rec in
    select p.workspace_id,
      coalesce(array_agg(distinct p.provider_id) filter (where p.provider_id is not null), '{}') as ids,
      coalesce(array_agg(distinct p.public_identifier) filter (where p.public_identifier is not null), '{}') as pubs
    from changed_old c join public.prospects p on p.id = c.prospect_id
    group by p.workspace_id
  loop
    perform public.network_people_refresh_flags(rec.workspace_id, rec.ids, rec.pubs);
  end loop;
  return null;
end $$;

drop trigger if exists network_people_enrollments_ins on public.campaign_prospects;
drop trigger if exists network_people_enrollments_del on public.campaign_prospects;
create trigger network_people_enrollments_ins after insert on public.campaign_prospects
  referencing new table as changed_new for each statement execute function public.tg_network_people_enrollments_ins();
create trigger network_people_enrollments_del after delete on public.campaign_prospects
  referencing old table as changed_old for each statement execute function public.tg_network_people_enrollments_del();

-- Conversations (attendee never changes on a row).
create or replace function public.tg_network_people_conversations_ins()
returns trigger language plpgsql security definer set search_path = public as $$
declare rec record;
begin
  for rec in select workspace_id, array_agg(distinct attendee_provider_id) as ids from changed_new group by workspace_id loop
    perform public.network_people_refresh_flags(rec.workspace_id, rec.ids);
  end loop;
  return null;
end $$;

create or replace function public.tg_network_people_conversations_del()
returns trigger language plpgsql security definer set search_path = public as $$
declare rec record;
begin
  for rec in select workspace_id, array_agg(distinct attendee_provider_id) as ids from changed_old group by workspace_id loop
    perform public.network_people_refresh_flags(rec.workspace_id, rec.ids);
  end loop;
  return null;
end $$;

drop trigger if exists network_people_conversations_ins on public.conversations;
drop trigger if exists network_people_conversations_del on public.conversations;
create trigger network_people_conversations_ins after insert on public.conversations
  referencing new table as changed_new for each statement execute function public.tg_network_people_conversations_ins();
create trigger network_people_conversations_del after delete on public.conversations
  referencing old table as changed_old for each statement execute function public.tg_network_people_conversations_del();

-- Company matching -------------------------------------------------------------------

-- Links up to p_limit not-yet-matched people in a workspace to company_directory:
--   high   LinkedIn company key from a profile read, or a unique exact name match
--   medium exact name shared by several companies, broken by industry/location;
--          or a close fuzzy match (similarity >= 0.8) agreeing on industry or location
--   low    other fuzzy matches (similarity >= 0.6)
--   none   no company known, or nothing close enough
-- Only people whose headline the app has parsed (or with a profile company) are tried.
-- Returns how many people were processed.
create or replace function public.match_network_companies(p_workspace_id uuid, p_limit int default 2000)
returns int language plpgsql security definer set search_path = public, extensions as $$
declare
  n int;
begin
  perform set_config('pg_trgm.similarity_threshold', '0.6', true);

  with todo as (
    select p.workspace_id, p.provider_id, p.company_linkedin_key, p.industry, p.location,
      public.network_company_name_key(p.current_company) as norm
    from public.network_people p
    where p.workspace_id = p_workspace_id
      and p.company_match is null
      and (p.headline_parsed_at is not null or p.company_linkedin_key is not null)
    order by p.provider_id
    limit greatest(p_limit, 1)
  ),
  picked as (
    select t.provider_id, m.company_id, m.confidence, m.method
    from todo t
    left join lateral (
      select * from (
        -- 1. LinkedIn company key (slug or numeric id) from a profile read.
        (select c.id as company_id, 'high'::text as confidence, 'linkedin'::text as method, 1 as rank_group, 1.0::real as score
         from public.company_directory c
         where t.company_linkedin_key is not null and c.linkedin_key = t.company_linkedin_key
         order by c.size_min desc nulls last
         limit 1)
        union all
        -- 2. Exact normalized name. Unique -> high; several -> best by industry/location.
        (select e.id, case when e.cnt = 1 then 'high' when e.signal > 0 then 'medium' else 'low' end, 'exact_name', 2, 1.0::real
         from (
           select c.id, count(*) over () as cnt,
             (case when t.industry is not null and t.industry = any (c.industries) then 1 else 0 end
              + case when t.location is not null and c.hq_location is not null
                      and (c.hq_location ilike '%' || split_part(t.location, ',', 1) || '%') then 1 else 0 end) as signal,
             c.size_min, c.is_agency
           from public.company_directory c
           where t.norm is not null and c.name_normalized = t.norm
         ) e
         order by e.signal desc, e.is_agency nulls first, e.size_min desc nulls last
         limit 1)
        union all
        -- 3. Fuzzy name (trigram).
        (select f.id, case when f.sim >= 0.8 and f.signal > 0 then 'medium' else 'low' end, 'fuzzy_name', 3, f.sim
         from (
           select c.id, similarity(c.name_normalized, t.norm) as sim,
             (case when t.industry is not null and t.industry = any (c.industries) then 1 else 0 end
              + case when t.location is not null and c.hq_location is not null
                      and (c.hq_location ilike '%' || split_part(t.location, ',', 1) || '%') then 1 else 0 end) as signal,
             c.size_min
           from public.company_directory c
           where t.norm is not null and length(t.norm) >= 3 and c.name_normalized % t.norm
           order by c.name_normalized <-> t.norm
           limit 20
         ) f
         order by f.sim + 0.05 * f.signal desc, f.size_min desc nulls last
         limit 1)
      ) cands
      order by rank_group, score desc
      limit 1
    ) m on true
  )
  update public.network_people p set
    company_id = picked.company_id,
    company_match = coalesce(picked.confidence, 'none'),
    company_match_method = picked.method,
    company_matched_at = now(),
    updated_at = now()
  from picked
  where p.workspace_id = p_workspace_id and p.provider_id = picked.provider_id;

  get diagnostics n = row_count;
  return n;
end $$;

revoke execute on function public.match_network_companies(uuid, int) from public, anon, authenticated;
grant execute on function public.match_network_companies(uuid, int) to service_role;

-- Match rate per teammate account, so gaps are visible. RLS of the caller applies.
create or replace function public.network_match_stats(p_workspace_id uuid)
returns table (account_id uuid, people bigint, parsed bigint, with_company bigint, high bigint, medium bigint, low bigint, unmatched bigint, pending bigint)
language sql stable security invoker set search_path = public as $$
  select a.account_id,
    count(*),
    count(*) filter (where p.headline_parsed_at is not null or p.company_source = 'profile'),
    count(*) filter (where p.current_company is not null or p.company_linkedin_key is not null),
    count(*) filter (where p.company_match = 'high'),
    count(*) filter (where p.company_match = 'medium'),
    count(*) filter (where p.company_match = 'low'),
    count(*) filter (where p.company_match = 'none'),
    count(*) filter (where p.company_match is null)
  from public.network_people p
  cross join lateral unnest(p.account_ids) as a(account_id)
  where p.workspace_id = p_workspace_id
  group by a.account_id
$$;
grant execute on function public.network_match_stats(uuid) to authenticated, service_role;

-- team_network: same columns as before, now read from the stored table.
drop view if exists public.team_network;
create view public.team_network with (security_invoker = true) as
select
  workspace_id, provider_id, public_identifier, display_name, first_name, last_name, headline,
  profile_url, avatar_url, location, industry, first_connected_at, last_connected_at,
  account_ids, teammate_count, sort_name, is_prospect, in_campaign, has_conversation
from public.network_people;
grant select on public.team_network to authenticated;
grant select on public.team_network to service_role;

-- Backfill every workspace that has connections.
do $$
declare w uuid;
begin
  for w in select distinct workspace_id from public.linkedin_relations loop
    perform public.network_people_refresh(w, null);
  end loop;
end $$;

-- Record the migration where the Supabase CLI looks, if that table exists.
do $$ begin
  if to_regclass('supabase_migrations.schema_migrations') is not null then
    execute $q$insert into supabase_migrations.schema_migrations (version, name, statements)
      values ('20261204000001', 'network_people', array[]::text[]) on conflict (version) do nothing$q$;
  end if;
end $$;

commit;

select
  (select count(*) from pg_extension where extname = 'pg_trgm') = 1 as pg_trgm_installed,
  to_regclass('public.company_directory') is not null as company_directory_exists,
  to_regclass('public.network_people') is not null as network_people_exists,
  (select count(*) from pg_trigger where tgname like 'network_people_%' and not tgisinternal) = 10 as triggers_exist,
  (select count(*) from public.network_people)
    = (select count(*) from (select distinct workspace_id, provider_id from public.linkedin_relations) r) as people_backfilled,
  (select count(*) from public.team_network) = (select count(*) from public.network_people) as view_reads_table,
  public.network_company_name_key('The Acme Co., Inc.') = 'acme' as normalize_works;
