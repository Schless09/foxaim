-- Paste into the Supabase SQL Editor (FoxAim project) and run once. Safe to re-run.
-- Applies migration 20261207000001_profile_positions, then prints checks that should all be true.
-- Production has no supabase_migrations.schema_migrations table; the migration is
-- recorded there only if it exists.
begin;

-- Guards. Stop, changing nothing, if this is not the FoxAim database, an earlier
-- migration is missing, or profile_positions already exists from somewhere else.
do $$ begin
  if to_regclass('public.linkedin_relations') is null or to_regclass('public.workspaces') is null then
    raise exception 'Not applied: this does not look like the FoxAim database. Check the project picker.';
  end if;
  if to_regclass('public.network_people') is null or to_regclass('public.market_companies') is null
     or not exists (select 1 from pg_proc where proname = 'workspace_ids_with_role' and pronamespace = 'public'::regnamespace) then
    raise exception 'Not applied: earlier migrations (20261204 network_people, 20261206 db_hardening) are missing. Run supabase/manual/check_production_schema.sql.';
  end if;
  if to_regclass('public.profile_positions') is not null
     and obj_description(to_regclass('public.profile_positions'), 'pg_class') is distinct from 'foxaim migration 20261207000001_profile_positions' then
    raise exception 'Not applied: a table public.profile_positions already exists and was not created by this migration.';
  end if;
end $$;

-- Company matching from full profile reads, and looser company-name keys.
--
-- 1. profile_positions: a lead's current title and company as read from their
--    LinkedIn profile (experience section) when the engine looks them up before
--    an invitation or visit. One row per (workspace, LinkedIn member), service
--    role writes only.
-- 2. network_apply_matches() prefers that position over the parsed headline,
--    and matches by the company's LinkedIn page first (high confidence).
--    network_people.company_source says where the company came from.
-- 3. normalize_company_name() also drops trailing generic words ("Technologies",
--    "Group", "Labs", "HQ"...), so "Datadog Technologies" matches "Datadog".
--    Stored keys are recomputed and everyone with a company is re-matched.
--
-- Idempotent: safe to run more than once.

-- 1. Company-name keys -------------------------------------------------------------
-- Same as before (lowercase, "&" -> and, no parentheses or punctuation, no
-- leading "The", no trailing legal suffixes), then trailing generic words go
-- too, unless that would leave fewer than 3 characters ("AB Group" stays).
create or replace function public.normalize_company_name(p text) returns text
language sql immutable parallel safe set search_path = public as $$
  with base as (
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
    ), '') as b
  ), generic as (
    select b, btrim(regexp_replace(
      regexp_replace(b, '(\s+(technologies|technology|group|holdings|holding|labs|lab|hq|international|global|solutions|systems))+\s*$', ''),
      '(\s+(inc|incorporated|llc|ltd|limited|gmbh|corp|corporation|co|company|plc))+\s*$', '')) as g
    from base
  )
  select case when length(g) >= 3 then g else b end from generic
$$;

-- Recompute the stored keys (name_norm is generated from the function above).
update public.market_companies set name = name
where name_norm is distinct from public.normalize_company_name(name);

-- 2. Profile positions ---------------------------------------------------------------
create table if not exists public.profile_positions (
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  provider_id text not null,
  title text,
  company_name text,
  company_linkedin_key text,                -- company page slug (lowercase), as in market_companies.linkedin_key
  company_linkedin_id text,                 -- numeric company id; Wilbur sometimes stores the page under it
  company_linkedin_url text,
  past_companies text[] not null default '{}',
  read_at timestamptz not null default now(),
  primary key (workspace_id, provider_id)
);

-- Marker the paste-ready script uses to recognise a re-run.
comment on table public.profile_positions is 'foxaim migration 20261207000001_profile_positions';

alter table public.profile_positions enable row level security;
drop policy if exists profile_positions_select on public.profile_positions;
create policy profile_positions_select on public.profile_positions for select to authenticated
  using (workspace_id in (select public.workspace_ids_with_role('viewer'::public.workspace_role)));
revoke insert, update, delete on public.profile_positions from authenticated, anon;
grant select on public.profile_positions to authenticated;
grant all on public.profile_positions to service_role;

alter table public.network_people
  add column if not exists company_source text check (company_source in ('headline', 'profile')),
  add column if not exists company_linkedin_key text;  -- from a profile read: slug, else numeric id

-- A new or changed position queues that person for re-matching.
create or replace function public.profile_positions_queue_match() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  update public.network_people set needs_match = true
  where workspace_id = new.workspace_id and provider_id = new.provider_id and not needs_match;
  return null;
end $$;
revoke all on function public.profile_positions_queue_match() from public, anon, authenticated;

drop trigger if exists profile_positions_queue_match on public.profile_positions;
create trigger profile_positions_queue_match after insert or update on public.profile_positions
  for each row execute function public.profile_positions_queue_match();

-- 3. Matching ---------------------------------------------------------------------------
-- p_rows as before: [{workspace_id, provider_id, headline, title, company, past_companies}]
-- from the headline parser. When a profile position exists for the person it
-- wins: its company's LinkedIn page is matched first (high), then its name.
-- A row whose headline changed since it was parsed is skipped (it stays queued).
create or replace function public.network_apply_matches(p_rows jsonb) returns integer
language plpgsql security definer set search_path = public, extensions as $$
declare
  r record;
  mid text; mconf text; mmethod text;
  v_title text; v_company text; v_past text[]; v_source text; v_key text; v_keys text[];
  n int := 0;
begin
  for r in
    select x.*, np.industry, np.location,
      pp.provider_id is not null and (pp.company_name is not null or pp.company_linkedin_key is not null or pp.company_linkedin_id is not null) as has_profile,
      pp.title as pp_title, pp.company_name as pp_company, pp.company_linkedin_key as pp_key, pp.company_linkedin_id as pp_id, pp.past_companies as pp_past
    from jsonb_to_recordset(p_rows) as x (workspace_id uuid, provider_id text, headline text, title text, company text, past_companies text[])
    join public.network_people np on np.workspace_id = x.workspace_id and np.provider_id = x.provider_id
      and np.needs_match and np.headline is not distinct from x.headline
    left join public.profile_positions pp on pp.workspace_id = x.workspace_id and pp.provider_id = x.provider_id
  loop
    mid := null; mconf := null; mmethod := null;
    if r.has_profile then
      v_title := coalesce(r.pp_title, r.title);
      v_company := r.pp_company;
      v_past := coalesce(r.pp_past, '{}');
      v_source := 'profile';
      v_key := coalesce(r.pp_key, r.pp_id);
      v_keys := array_remove(array[r.pp_key, r.pp_id], null);
    else
      v_title := r.title;
      v_company := r.company;
      v_past := coalesce(r.past_companies, '{}');
      v_source := case when r.company is not null then 'headline' end;
      v_key := null;
      v_keys := '{}';
    end if;

    if cardinality(v_keys) > 0 then
      select coalesce(c.merged_into, c.id) into mid
      from public.market_companies c
      where c.linkedin_key = any (v_keys)
      order by (c.merged_into is null) desc, (c.linkedin_key = v_keys[1]) desc, (c.source = 'jobo') desc, c.id
      limit 1;
      if mid is not null then mconf := 'high'; mmethod := 'linkedin'; end if;
    end if;
    if mid is null and v_company is not null then
      select m.company_id, m.confidence, m.method into mid, mconf, mmethod
      from public.match_company(v_company, r.industry, r.location) m limit 1;
    end if;

    update public.network_people np set
      title = v_title,
      company_name = v_company,
      past_companies = v_past,
      company_source = v_source,
      company_linkedin_key = v_key,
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

revoke all on function public.network_apply_matches(jsonb) from public, anon, authenticated;
grant execute on function public.network_apply_matches(jsonb) to service_role;

-- Re-match everyone with a company now that the keys changed.
update public.network_people set needs_match = true
where not needs_match and (company_name is not null or company_source is not null);

do $$ begin
  if to_regclass('supabase_migrations.schema_migrations') is not null then
    execute $q$insert into supabase_migrations.schema_migrations (version, name, statements)
      values ('20261207000001', 'profile_positions', array[]::text[]) on conflict (version) do nothing$q$;
  end if;
end $$;

commit;

select
  to_regclass('public.profile_positions') is not null as profile_positions_exists,
  exists (select 1 from pg_policies where tablename = 'profile_positions' and qual ~ 'workspace_ids_with_role') as profile_positions_rls,
  not has_table_privilege('authenticated', 'public.profile_positions', 'INSERT') as users_cannot_write,
  exists (select 1 from pg_trigger where tgname = 'profile_positions_queue_match') as requeue_trigger,
  exists (select 1 from information_schema.columns where table_name = 'network_people' and column_name = 'company_source') as network_people_company_source,
  public.normalize_company_name('Datadog Technologies, Inc.') = 'datadog' as generic_words_dropped,
  public.normalize_company_name('AB Group') = 'ab group' as short_names_kept,
  not exists (select 1 from public.market_companies where name_norm is distinct from public.normalize_company_name(name)) as company_keys_recomputed;
