-- Paste into the Supabase SQL Editor (FoxAim project) and run once.
-- Applies migration 20261204000001_network_people, records it, and ends with
-- checks that should all be true. Safe to run again.
begin;

-- Scalable team network + company matching.
--
-- 1. market_companies: a copy of the company fields FoxAim filters on, synced from the
--    Wilbur warehouse (jobo_companies, plus funding_companies for recent
--    rounds). Reference data shared by every workspace; service role only.
-- 2. network_people: one stored row per (workspace, LinkedIn member) instead of
--    the team_network view, kept current by triggers on linkedin_relations,
--    prospects, campaign_prospects and conversations. Indexed for
--    contains-searches (pg_trgm) at 100k+ people.
-- 3. Company matching: the app parses each headline into a title and company
--    (src/lib/companies/headline.ts) and network_apply_matches() matches the
--    company to `market_companies` by normalized name, breaking ties with industry
--    and location, and stores a confidence.
--
-- Idempotent: safe to run more than once. The team_network view is kept for
-- now so the previous app version keeps working until this one is deployed.

create schema if not exists extensions;
create extension if not exists pg_trgm with schema extensions;

-- Name normalization shared by both sides of the match: lowercase, "&" -> and,
-- no parentheses or punctuation, no leading "The", no trailing legal suffixes.
create or replace function public.normalize_company_name(p text) returns text
language sql immutable parallel safe set search_path = public as $$
  select nullif(btrim(
    regexp_replace(
      regexp_replace(
        regexp_replace(
          regexp_replace(
            regexp_replace(lower(coalesce(p, '')), '\([^)]*\)', ' ', 'g'),
          '&', ' and ', 'g'),
        '[^[:alnum:]]+', ' ', 'g'),
      '^\s*the\s+', ''),
    '(\s+(inc|incorporated|llc|l l c|pllc|ltd|limited|gmbh|corp|corporation|co|company|plc|sa|s a|ag|bv|b v|nv|n v|srl|sarl|sas|spa|s p a|pty|pvt|lp|llp|oy|ab))+\s*$', '')
  ), '')
$$;

-- "https://www.linkedin.com/company/acme-inc/" -> "acme-inc" (also numeric ids).
create or replace function public.linkedin_company_key(p text) returns text
language sql immutable parallel safe set search_path = public as $$
  select nullif(lower((regexp_match(coalesce(p, ''), '/(?:company|school|showcase)/([^/?#]+)', 'i'))[1]), '')
$$;

-- Companies ------------------------------------------------------------------
create table if not exists public.market_companies (
  id text primary key,                       -- 'jobo:<uuid>' or 'funding:<id>'
  source text not null check (source in ('jobo', 'funding')),
  name text not null,
  name_norm text generated always as (public.normalize_company_name(name)) stored,
  domain text,
  linkedin_url text,
  linkedin_key text generated always as (public.linkedin_company_key(linkedin_url)) stored,
  size_band text check (size_band in ('1-10', '11-50', '51-200', '201-500', '501-1000', '1001-5000', '5001-10000', '10001+')),
  employee_count integer,
  funding_stage text,
  total_funding_usd bigint,
  last_round_type text,
  last_round_amount_usd bigint,
  last_round_date date,
  industries text[] not null default '{}',
  hq_location text,
  country_code text,
  is_agency boolean not null default false,
  canonical_id text,                         -- Wilbur marks this row a duplicate of another
  merged_into text,                          -- set by market_companies_finalize_sync: matching skips merged rows
  synced_at timestamptz not null default now()
);
create index if not exists market_companies_name_norm_idx on public.market_companies (name_norm) where merged_into is null;
create index if not exists market_companies_linkedin_key_idx on public.market_companies (linkedin_key);
create index if not exists market_companies_domain_idx on public.market_companies (domain);
create index if not exists market_companies_synced_idx on public.market_companies (synced_at);
alter table public.market_companies enable row level security;  -- service role only

create table if not exists public.market_company_sync_state (
  source text primary key,                   -- 'wilbur'
  phase text not null default 'idle' check (phase in ('idle', 'jobo', 'funding')),
  cursor text,
  cycle_started_at timestamptz,
  last_completed_at timestamptz,
  rows_this_cycle integer not null default 0,
  last_run_at timestamptz,
  last_error text
);
alter table public.market_company_sync_state enable row level security;  -- service role only

-- Network people -------------------------------------------------------------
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
  teammate_count integer not null default 0,
  is_prospect boolean not null default false,
  in_campaign boolean not null default false,
  has_conversation boolean not null default false,
  -- Parsed from the headline by the app.
  title text,
  company_name text,
  past_companies text[] not null default '{}',
  -- Matched company (copied from market_companies so filters need no join).
  matched_company_id text references public.market_companies (id) on delete set null,
  match_confidence text check (match_confidence in ('high', 'medium', 'low')),
  match_method text,
  company_match_name text,
  company_domain text,
  company_linkedin_url text,
  company_size_band text,
  company_funding_stage text,
  company_industries text[] not null default '{}',
  company_industries_text text,
  company_location text,
  needs_match boolean not null default true,
  matched_at timestamptz,
  search_text text generated always as (lower(
    coalesce(display_name, '') || ' ' || coalesce(first_name, '') || ' ' || coalesce(last_name, '') || ' ' ||
    coalesce(public_identifier, '') || ' ' || coalesce(headline, ''))) stored,
  updated_at timestamptz not null default now(),
  primary key (workspace_id, provider_id)
);
create index if not exists network_people_connected_idx on public.network_people (workspace_id, first_connected_at desc nulls last, provider_id);
create index if not exists network_people_sort_name_idx on public.network_people (workspace_id, sort_name, provider_id);
create index if not exists network_people_shared_idx on public.network_people (workspace_id, teammate_count desc, first_connected_at desc nulls last);
create index if not exists network_people_public_idx on public.network_people (workspace_id, public_identifier) where public_identifier is not null;
create index if not exists network_people_accounts_idx on public.network_people using gin (account_ids);
create index if not exists network_people_needs_match_idx on public.network_people (workspace_id) where needs_match;
create index if not exists network_people_size_idx on public.network_people (workspace_id, company_size_band) where company_size_band is not null;
create index if not exists network_people_funding_idx on public.network_people (workspace_id, company_funding_stage) where company_funding_stage is not null;

-- Trigram indexes, created with whichever schema holds pg_trgm.
do $$
declare
  s text;
  idx text[][] := array[
    ['market_companies_name_trgm_idx', 'market_companies', 'name_norm'],
    ['network_people_search_trgm_idx', 'network_people', 'search_text'],
    ['network_people_headline_trgm_idx', 'network_people', 'headline'],
    ['network_people_location_trgm_idx', 'network_people', 'location'],
    ['network_people_industry_trgm_idx', 'network_people', 'industry'],
    ['network_people_title_trgm_idx', 'network_people', 'title'],
    ['network_people_company_trgm_idx', 'network_people', 'company_name'],
    ['network_people_company_match_trgm_idx', 'network_people', 'company_match_name'],
    ['network_people_company_industries_trgm_idx', 'network_people', 'company_industries_text']
  ];
  i int;
begin
  select n.nspname into s from pg_extension e join pg_namespace n on n.oid = e.extnamespace where e.extname = 'pg_trgm';
  for i in 1 .. array_length(idx, 1) loop
    execute format('create index if not exists %I on public.%I using gin (%I %I.gin_trgm_ops)', idx[i][1], idx[i][2], idx[i][3], s);
  end loop;
end $$;

alter table public.network_people enable row level security;
drop policy if exists network_people_select on public.network_people;
create policy network_people_select on public.network_people for select to authenticated
  using (public.has_workspace_role(workspace_id, 'viewer'));
grant select on public.network_people to authenticated;
grant all on public.network_people, public.market_companies, public.market_company_sync_state to service_role;
revoke all on public.market_companies, public.market_company_sync_state from anon, authenticated;
revoke insert, update, delete on public.network_people from anon, authenticated;

-- Maintenance ------------------------------------------------------------------

-- Whether each person is a prospect, in a campaign, or has a conversation.
create or replace function public.network_people_refresh_flags(p_ws uuid[], p_pid text[]) returns void
language sql security definer set search_path = public as $$
  with k as (
    select distinct ws, pid from unnest(p_ws, p_pid) as t (ws, pid) where ws is not null and pid is not null
  ), f as (
    select np.workspace_id, np.provider_id,
      exists (
        select 1 from public.prospects p
        where p.workspace_id = np.workspace_id and p.deleted_at is null
          and (p.provider_id = np.provider_id or (np.public_identifier is not null and p.public_identifier = np.public_identifier))
      ) as is_prospect,
      exists (
        select 1 from public.prospects p
        join public.campaign_prospects cp on cp.prospect_id = p.id
        where p.workspace_id = np.workspace_id and p.deleted_at is null
          and (p.provider_id = np.provider_id or (np.public_identifier is not null and p.public_identifier = np.public_identifier))
      ) as in_campaign,
      exists (
        select 1 from public.conversations c
        where c.workspace_id = np.workspace_id and c.attendee_provider_id = np.provider_id
      ) as has_conversation
    from public.network_people np
    join k on np.workspace_id = k.ws and np.provider_id = k.pid
  )
  update public.network_people np
    set is_prospect = f.is_prospect, in_campaign = f.in_campaign, has_conversation = f.has_conversation
  from f
  where np.workspace_id = f.workspace_id and np.provider_id = f.provider_id
    and (np.is_prospect, np.in_campaign, np.has_conversation) is distinct from (f.is_prospect, f.in_campaign, f.has_conversation);
$$;

-- Rebuild the given people from linkedin_relations (and drop people nobody on
-- the team is connected to anymore). Detail fields come from the most
-- recently updated relation that has them.
create or replace function public.network_people_refresh(p_ws uuid[], p_pid text[]) returns void
language plpgsql security definer set search_path = public as $$
begin
  delete from public.network_people np
  using (select distinct ws, pid from unnest(p_ws, p_pid) as t (ws, pid)) k
  where np.workspace_id = k.ws and np.provider_id = k.pid
    and not exists (select 1 from public.linkedin_relations r where r.workspace_id = k.ws and r.provider_id = k.pid);

  insert into public.network_people as np (
    workspace_id, provider_id, public_identifier, display_name, first_name, last_name, sort_name, headline,
    profile_url, avatar_url, location, industry, first_connected_at, last_connected_at, account_ids, teammate_count, updated_at
  )
  select x.workspace_id, x.provider_id, x.public_identifier, x.display_name, x.first_name, x.last_name,
    coalesce(x.display_name, nullif(concat_ws(' ', x.first_name, x.last_name), ''), x.public_identifier),
    x.headline, x.profile_url, x.avatar_url, x.location, x.industry, x.first_connected_at, x.last_connected_at,
    x.account_ids, x.teammate_count, now()
  from (
    select r.workspace_id, r.provider_id,
      (array_agg(r.public_identifier order by r.updated_at desc) filter (where r.public_identifier is not null))[1] as public_identifier,
      (array_agg(r.display_name order by r.updated_at desc) filter (where r.display_name is not null))[1] as display_name,
      (array_agg(r.first_name order by r.updated_at desc) filter (where r.first_name is not null))[1] as first_name,
      (array_agg(r.last_name order by r.updated_at desc) filter (where r.last_name is not null))[1] as last_name,
      (array_agg(r.headline order by r.updated_at desc) filter (where r.headline is not null))[1] as headline,
      (array_agg(r.profile_url order by r.updated_at desc) filter (where r.profile_url is not null))[1] as profile_url,
      (array_agg(r.avatar_url order by r.updated_at desc) filter (where r.avatar_url is not null))[1] as avatar_url,
      (array_agg(r.location order by r.updated_at desc) filter (where r.location is not null))[1] as location,
      (array_agg(r.industry order by r.updated_at desc) filter (where r.industry is not null))[1] as industry,
      min(coalesce(r.connected_at, r.first_seen_at)) as first_connected_at,
      max(coalesce(r.connected_at, r.first_seen_at)) as last_connected_at,
      array_agg(r.account_id order by coalesce(r.connected_at, r.first_seen_at)) as account_ids,
      count(*)::int as teammate_count
    from public.linkedin_relations r
    join (select distinct ws, pid from unnest(p_ws, p_pid) as t (ws, pid)) k on r.workspace_id = k.ws and r.provider_id = k.pid
    group by r.workspace_id, r.provider_id
  ) x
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
    needs_match = np.needs_match
      or np.headline is distinct from excluded.headline
      or np.industry is distinct from excluded.industry
      or np.location is distinct from excluded.location,
    updated_at = now()
  where (np.public_identifier, np.display_name, np.first_name, np.last_name, np.headline, np.profile_url, np.avatar_url,
         np.location, np.industry, np.first_connected_at, np.last_connected_at, np.account_ids, np.teammate_count)
    is distinct from
        (excluded.public_identifier, excluded.display_name, excluded.first_name, excluded.last_name, excluded.headline,
         excluded.profile_url, excluded.avatar_url, excluded.location, excluded.industry, excluded.first_connected_at,
         excluded.last_connected_at, excluded.account_ids, excluded.teammate_count);

  perform public.network_people_refresh_flags(p_ws, p_pid);
end $$;

-- People affected by prospect changes (matched by provider id or public identifier).
create or replace function public.network_people_refresh_for_prospects(p_ws uuid[], p_pid text[], p_pub text[]) returns void
language plpgsql security definer set search_path = public as $$
declare w uuid[]; p text[];
begin
  select array_agg(workspace_id), array_agg(provider_id) into w, p from (
    select np.workspace_id, np.provider_id
    from unnest(p_ws, p_pid) as t (ws, pid)
    join public.network_people np on np.workspace_id = t.ws and np.provider_id = t.pid
    union
    select np.workspace_id, np.provider_id
    from unnest(p_ws, p_pub) as t (ws, pub)
    join public.network_people np on np.workspace_id = t.ws and np.public_identifier = t.pub
  ) x;
  if w is not null then perform public.network_people_refresh_flags(w, p); end if;
end $$;

create or replace function public.network_people_on_relations() returns trigger
language plpgsql security definer set search_path = public as $$
declare w uuid[]; p text[];
begin
  if tg_op = 'INSERT' then
    select array_agg(workspace_id), array_agg(provider_id) into w, p from new_rows;
  elsif tg_op = 'DELETE' then
    select array_agg(workspace_id), array_agg(provider_id) into w, p from old_rows;
  else
    select array_agg(workspace_id), array_agg(provider_id) into w, p
    from (select workspace_id, provider_id from new_rows union select workspace_id, provider_id from old_rows) x;
  end if;
  if w is not null then perform public.network_people_refresh(w, p); end if;
  return null;
end $$;

create or replace function public.network_people_on_prospects() returns trigger
language plpgsql security definer set search_path = public as $$
declare w uuid[]; p text[]; u text[];
begin
  if tg_op = 'INSERT' then
    select array_agg(workspace_id), array_agg(provider_id), array_agg(public_identifier) into w, p, u from new_rows;
  elsif tg_op = 'DELETE' then
    select array_agg(workspace_id), array_agg(provider_id), array_agg(public_identifier) into w, p, u from old_rows;
  else
    select array_agg(workspace_id), array_agg(provider_id), array_agg(public_identifier) into w, p, u from (
      select n.workspace_id, n.provider_id, n.public_identifier from new_rows n join old_rows o on o.id = n.id
      where (n.provider_id, n.public_identifier, n.deleted_at is null) is distinct from (o.provider_id, o.public_identifier, o.deleted_at is null)
      union all
      select o.workspace_id, o.provider_id, o.public_identifier from new_rows n join old_rows o on o.id = n.id
      where (n.provider_id, n.public_identifier, n.deleted_at is null) is distinct from (o.provider_id, o.public_identifier, o.deleted_at is null)
    ) x;
  end if;
  if w is not null then perform public.network_people_refresh_for_prospects(w, p, u); end if;
  return null;
end $$;

create or replace function public.network_people_on_campaign_prospects() returns trigger
language plpgsql security definer set search_path = public as $$
declare w uuid[]; p text[]; u text[];
begin
  if tg_op = 'INSERT' then
    select array_agg(pr.workspace_id), array_agg(pr.provider_id), array_agg(pr.public_identifier) into w, p, u
    from (select distinct prospect_id from new_rows) x join public.prospects pr on pr.id = x.prospect_id;
  else
    select array_agg(pr.workspace_id), array_agg(pr.provider_id), array_agg(pr.public_identifier) into w, p, u
    from (select distinct prospect_id from old_rows) x join public.prospects pr on pr.id = x.prospect_id;
  end if;
  if w is not null then perform public.network_people_refresh_for_prospects(w, p, u); end if;
  return null;
end $$;

create or replace function public.network_people_on_conversations() returns trigger
language plpgsql security definer set search_path = public as $$
declare w uuid[]; p text[];
begin
  if tg_op = 'INSERT' then
    select array_agg(workspace_id), array_agg(attendee_provider_id) into w, p from new_rows;
  else
    select array_agg(workspace_id), array_agg(attendee_provider_id) into w, p from old_rows;
  end if;
  if w is not null then perform public.network_people_refresh_flags(w, p); end if;
  return null;
end $$;

drop trigger if exists network_people_relations_ins on public.linkedin_relations;
drop trigger if exists network_people_relations_upd on public.linkedin_relations;
drop trigger if exists network_people_relations_del on public.linkedin_relations;
create trigger network_people_relations_ins after insert on public.linkedin_relations
  referencing new table as new_rows for each statement execute function public.network_people_on_relations();
create trigger network_people_relations_upd after update on public.linkedin_relations
  referencing old table as old_rows new table as new_rows for each statement execute function public.network_people_on_relations();
create trigger network_people_relations_del after delete on public.linkedin_relations
  referencing old table as old_rows for each statement execute function public.network_people_on_relations();

drop trigger if exists network_people_prospects_ins on public.prospects;
drop trigger if exists network_people_prospects_upd on public.prospects;
drop trigger if exists network_people_prospects_del on public.prospects;
create trigger network_people_prospects_ins after insert on public.prospects
  referencing new table as new_rows for each statement execute function public.network_people_on_prospects();
create trigger network_people_prospects_upd after update on public.prospects
  referencing old table as old_rows new table as new_rows for each statement execute function public.network_people_on_prospects();
create trigger network_people_prospects_del after delete on public.prospects
  referencing old table as old_rows for each statement execute function public.network_people_on_prospects();

drop trigger if exists network_people_cp_ins on public.campaign_prospects;
drop trigger if exists network_people_cp_del on public.campaign_prospects;
create trigger network_people_cp_ins after insert on public.campaign_prospects
  referencing new table as new_rows for each statement execute function public.network_people_on_campaign_prospects();
create trigger network_people_cp_del after delete on public.campaign_prospects
  referencing old table as old_rows for each statement execute function public.network_people_on_campaign_prospects();

drop trigger if exists network_people_conversations_ins on public.conversations;
drop trigger if exists network_people_conversations_del on public.conversations;
create trigger network_people_conversations_ins after insert on public.conversations
  referencing new table as new_rows for each statement execute function public.network_people_on_conversations();
create trigger network_people_conversations_del after delete on public.conversations
  referencing old table as old_rows for each statement execute function public.network_people_on_conversations();

-- Company matching ---------------------------------------------------------------

-- Best company for a parsed company name. Exact normalized name first (ties
-- broken by industry, then location), then trigram similarity for names of 4+
-- characters. Returns no row when nothing is close enough.
create or replace function public.match_company(p_name text, p_industry text default null, p_location text default null)
returns table (company_id text, confidence text, method text)
language plpgsql volatile set search_path = public, extensions as $$
declare
  q text := public.normalize_company_name(p_name);
  -- "Greater Dallas-Fort Worth Metroplex" -> "dallas", "New York City Metropolitan Area" -> "new york".
  city text := nullif(btrim(split_part(regexp_replace(regexp_replace(lower(split_part(coalesce(p_location, ''), ',', 1)),
    '^greater\s+', ''), '(\s+(bay area|metropolitan area|metro area|metroplex|area|region|city))+$', ''), '-', 1)), '');
  ind text := nullif(lower(btrim(coalesce(p_industry, ''))), '');
  best record;
  second record;
begin
  if q is null or length(q) < 2 then return; end if;

  -- Several companies can share a name: prefer the one whose industry or
  -- city fits the person, then the bigger company (usually the one meant).
  select c.id,
      (case when ind is not null and exists (select 1 from unnest(c.industries) i where lower(i) = ind) then 2 else 0 end
       + case when city is not null and length(city) >= 3 and lower(coalesce(c.hq_location, '')) like '%' || city || '%' then 1 else 0 end) as score,
      coalesce(array_position(array['1-10','11-50','51-200','201-500','501-1000','1001-5000','5001-10000','10001+'], c.size_band), 0) as size_rank
    into best
  from public.market_companies c
  where c.name_norm = q and c.merged_into is null
  order by 2 desc, (c.linkedin_key is not null) desc, 3 desc, c.employee_count desc nulls last, c.id
  limit 1;

  if best.id is not null then
    select c.id,
        (case when ind is not null and exists (select 1 from unnest(c.industries) i where lower(i) = ind) then 2 else 0 end
         + case when city is not null and length(city) >= 3 and lower(coalesce(c.hq_location, '')) like '%' || city || '%' then 1 else 0 end) as score,
        coalesce(array_position(array['1-10','11-50','51-200','201-500','501-1000','1001-5000','5001-10000','10001+'], c.size_band), 0) as size_rank
      into second
    from public.market_companies c
    where c.name_norm = q and c.merged_into is null and c.id <> best.id
    order by 2 desc, 3 desc
    limit 1;
    company_id := best.id;
    method := 'exact_name';
    -- high: the only company with that name. medium: industry/city picked
    -- one, or it is at least two size bands bigger than the next. low: a tie.
    confidence := case
      when second.id is null then 'high'
      when best.score > second.score then 'medium'
      when best.size_rank >= second.size_rank + 2 then 'medium'
      else 'low' end;
    return next;
    return;
  end if;

  if length(q) < 4 then return; end if;
  perform set_config('pg_trgm.similarity_threshold', '0.6', true);
  select c.id, similarity(c.name_norm, q) as sim,
      (case when ind is not null and exists (select 1 from unnest(c.industries) i where lower(i) = ind) then 2 else 0 end
       + case when city is not null and length(city) >= 3 and lower(coalesce(c.hq_location, '')) like '%' || city || '%' then 1 else 0 end) as score
    into best
  from public.market_companies c
  where c.name_norm % q and c.merged_into is null
  order by 2 desc, 3 desc, c.employee_count desc nulls last, c.id
  limit 1;
  if best.id is null then return; end if;
  if best.sim >= 0.8 then
    company_id := best.id; method := 'similar_name';
    confidence := case when best.score > 0 then 'medium' else 'low' end;
    return next;
  elsif best.score >= 2 then
    company_id := best.id; method := 'similar_name'; confidence := 'low';
    return next;
  end if;
end $$;

-- Apply parsed headlines and company matches. p_rows: [{workspace_id,
-- provider_id, headline, title, company, past_companies}]. A row whose
-- headline changed since it was parsed is skipped (it stays queued).
create or replace function public.network_apply_matches(p_rows jsonb) returns integer
language plpgsql security definer set search_path = public, extensions as $$
declare r record; mid text; mconf text; mmethod text; n int := 0;
begin
  for r in
    select x.*, np.industry, np.location
    from jsonb_to_recordset(p_rows) as x (workspace_id uuid, provider_id text, headline text, title text, company text, past_companies text[])
    join public.network_people np on np.workspace_id = x.workspace_id and np.provider_id = x.provider_id
      and np.needs_match and np.headline is not distinct from x.headline
  loop
    mid := null; mconf := null; mmethod := null;
    if r.company is not null then
      select m.company_id, m.confidence, m.method into mid, mconf, mmethod
      from public.match_company(r.company, r.industry, r.location) m limit 1;
    end if;
    update public.network_people np set
      title = r.title,
      company_name = r.company,
      past_companies = coalesce(r.past_companies, '{}'),
      matched_company_id = c.id,
      match_confidence = mconf,
      match_method = mmethod,
      company_match_name = c.name,
      company_domain = c.domain,
      company_linkedin_url = c.linkedin_url,
      company_size_band = c.size_band,
      company_funding_stage = c.funding_stage,
      company_industries = coalesce(c.industries, '{}'),
      company_industries_text = nullif(array_to_string(c.industries, ' · '), ''),
      company_location = c.hq_location,
      needs_match = false,
      matched_at = now()
    from (select 1) one
    left join public.market_companies c on c.id = mid
    where np.workspace_id = r.workspace_id and np.provider_id = r.provider_id;
    n := n + 1;
  end loop;
  return n;
end $$;

-- After a full company sync: drop companies no longer in Wilbur, fold
-- duplicates (Wilbur's canonical links, then same LinkedIn page, then same
-- domain) into one row, copy recent funding rounds onto the surviving row,
-- and queue everyone with a parsed company for re-matching.
create or replace function public.market_companies_finalize_sync(p_cycle_started timestamptz) returns jsonb
language plpgsql security definer set search_path = public as $$
declare removed int; merged int;
begin
  delete from public.market_companies where synced_at < p_cycle_started;
  get diagnostics removed = row_count;

  update public.market_companies set merged_into = null where merged_into is not null;

  update public.market_companies c set merged_into = c.canonical_id
  where c.canonical_id is not null and c.canonical_id <> c.id
    and exists (select 1 from public.market_companies t where t.id = c.canonical_id and t.canonical_id is null);

  -- Same LinkedIn page, then same domain: keep the jobo row with the most data.
  with ranked as (
    select id, linkedin_key,
      first_value(id) over w as keep,
      row_number() over w as rn
    from public.market_companies
    where merged_into is null and linkedin_key is not null
    window w as (partition by linkedin_key order by (source = 'jobo') desc, (size_band is not null) desc, (funding_stage is not null) desc, id)
  )
  update public.market_companies c set merged_into = r.keep from ranked r where c.id = r.id and r.rn > 1;

  with ranked as (
    select id,
      first_value(id) over w as keep,
      row_number() over w as rn
    from public.market_companies
    where merged_into is null and domain is not null and domain <> ''
    window w as (partition by lower(domain) order by (source = 'jobo') desc, (linkedin_key is not null) desc, (size_band is not null) desc, id)
  )
  update public.market_companies c set merged_into = r.keep from ranked r where c.id = r.id and r.rn > 1;

  -- Funding rows folded into a jobo row lend it their (usually fresher) round.
  update public.market_companies k set
    last_round_type = coalesce(f.last_round_type, k.last_round_type),
    last_round_amount_usd = coalesce(f.last_round_amount_usd, k.last_round_amount_usd),
    last_round_date = f.last_round_date,
    funding_stage = coalesce(f.funding_stage, k.funding_stage),
    employee_count = coalesce(k.employee_count, f.employee_count),
    size_band = coalesce(k.size_band, f.size_band)
  from (
    select distinct on (merged_into) merged_into, last_round_type, last_round_amount_usd, last_round_date, funding_stage, employee_count, size_band
    from public.market_companies
    where source = 'funding' and merged_into is not null
    order by merged_into, last_round_date desc nulls last
  ) f
  where k.id = f.merged_into
    and (k.last_round_date is null or (f.last_round_date is not null and f.last_round_date >= k.last_round_date));

  select count(*) into merged from public.market_companies where merged_into is not null;

  update public.network_people set needs_match = true where company_name is not null and not needs_match;
  return jsonb_build_object('removed', removed, 'merged', merged);
end $$;

-- Match coverage per teammate account, so gaps are visible. Runs with the
-- caller's row-level security.
create or replace function public.network_match_stats(p_workspace uuid)
returns table (account_id uuid, people integer, with_company integer, matched integer, high integer, pending integer)
language sql stable security invoker set search_path = public as $$
  select a, count(*)::int,
    count(*) filter (where np.company_name is not null)::int,
    count(*) filter (where np.matched_company_id is not null)::int,
    count(*) filter (where np.match_confidence = 'high')::int,
    count(*) filter (where np.needs_match)::int
  from public.network_people np, unnest(np.account_ids) as a
  where np.workspace_id = p_workspace
  group by a
$$;

revoke all on function public.network_people_refresh(uuid[], text[]) from public, anon, authenticated;
revoke all on function public.network_people_refresh_flags(uuid[], text[]) from public, anon, authenticated;
revoke all on function public.network_people_refresh_for_prospects(uuid[], text[], text[]) from public, anon, authenticated;
revoke all on function public.match_company(text, text, text) from public, anon, authenticated;
revoke all on function public.network_apply_matches(jsonb) from public, anon, authenticated;
revoke all on function public.market_companies_finalize_sync(timestamptz) from public, anon, authenticated;
grant execute on function public.match_company(text, text, text) to service_role;
grant execute on function public.network_apply_matches(jsonb) to service_role;
grant execute on function public.market_companies_finalize_sync(timestamptz) to service_role;
grant execute on function public.network_match_stats(uuid) to authenticated, service_role;

-- Fill network_people from the connections imported so far.
do $$
declare w uuid[]; p text[];
begin
  select array_agg(workspace_id), array_agg(provider_id) into w, p
  from (select distinct workspace_id, provider_id from public.linkedin_relations) x;
  if w is not null then perform public.network_people_refresh(w, p); end if;
end $$;

-- Record the migration only if this project keeps a migrations table
-- (it is created by the Supabase CLI; projects managed in the dashboard may not have one).
do $$
begin
  if to_regclass('supabase_migrations.schema_migrations') is not null then
    insert into supabase_migrations.schema_migrations (version, name, statements)
    values ('20261204000001', 'network_people', array[]::text[])
    on conflict (version) do nothing;
  end if;
end $$;

commit;

select
  exists (select 1 from pg_extension where extname = 'pg_trgm') as trgm_installed,
  to_regclass('public.market_companies') is not null as market_companies_exists,
  to_regclass('public.network_people') is not null as network_people_exists,
  (select count(*) from pg_trigger where tgname like 'network_people_%' and not tgisinternal) = 10 as triggers_installed,
  (select count(*) from public.network_people) = (select count(*) from (select distinct workspace_id, provider_id from public.linkedin_relations) x) as network_people_filled,
  (select count(*) from pg_policies where tablename = 'network_people') = 1 as rls_policy,
  to_regclass('supabase_migrations.schema_migrations') is null as no_migrations_table_so_nothing_to_record;
