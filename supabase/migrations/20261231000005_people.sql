-- One person record across all of a company's workspaces (RecruiterBrain step 1),
-- and global suppression (step 2).
--
-- Each client is its own workspace, and the same LinkedIn member can be a
-- prospect in several of them. `people` is the company-wide record of that
-- member: every prospect row links to it (prospects.person_id), matched on the
-- LinkedIn member id (provider_id) first, then the public identifier (the
-- /in/<slug>, which every prospect has).
--
-- Suppression: someone who asked not to be contacted, in any workspace, is
-- suppressed everywhere. The person row records it, and every linked prospect
-- gets do_not_contact, so every existing send-time and scheduling check
-- applies unchanged. A prospect added later for a suppressed person starts out
-- do_not_contact. (`skip` stays campaign-only and never suppresses.)
--
-- Service role only: client-workspace users don't read company-wide
-- relationship data; the app reads it in server code, scoped explicitly.

create table if not exists public.people (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies (id) on delete cascade,
  provider_id text,
  public_identifier text,
  first_name text,
  last_name text,
  suppressed boolean not null default false,
  suppressed_at timestamptz,
  suppressed_reason text,
  suppressed_workspace_id uuid references public.workspaces (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create unique index if not exists people_company_provider_uniq on public.people (company_id, provider_id) where provider_id is not null;
create unique index if not exists people_company_public_uniq on public.people (company_id, lower(public_identifier)) where public_identifier is not null;
create index if not exists people_suppressed_idx on public.people (company_id) where suppressed;

drop trigger if exists people_updated_at on public.people;
create trigger people_updated_at before update on public.people
  for each row execute function public.set_updated_at();

alter table public.people enable row level security;
revoke all on public.people from anon, authenticated;
grant all on public.people to service_role;

alter table public.prospects add column if not exists person_id uuid references public.people (id) on delete set null;
create index if not exists prospects_person_idx on public.prospects (person_id) where person_id is not null;

-- Finds or creates the person for a LinkedIn member in a company. Fills in
-- identifiers the person was missing (a provider id learned later).
create or replace function public.person_for(p_company_id uuid, p_provider_id text, p_public_identifier text, p_first_name text, p_last_name text)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  pid uuid;
  pub text := nullif(lower(btrim(p_public_identifier)), '');
  prov text := nullif(btrim(p_provider_id), '');
begin
  if prov is null and pub is null then return null; end if;
  -- Serialize per member so two inserts can't create two people.
  perform pg_advisory_xact_lock(hashtextextended('foxaim.person:' || p_company_id::text || ':' || coalesce(pub, prov), 0));
  if prov is not null then
    select id into pid from people where company_id = p_company_id and provider_id = prov;
  end if;
  if pid is null and pub is not null then
    select id into pid from people where company_id = p_company_id and lower(public_identifier) = pub;
  end if;
  if pid is null then
    insert into people (company_id, provider_id, public_identifier, first_name, last_name)
    values (p_company_id, prov, pub, nullif(btrim(p_first_name), ''), nullif(btrim(p_last_name), ''))
    on conflict do nothing
    returning id into pid;
    if pid is null then -- lost a race on the other identifier
      select id into pid from people where company_id = p_company_id and ((prov is not null and provider_id = prov) or (pub is not null and lower(public_identifier) = pub)) limit 1;
    end if;
  else
    update people
       set provider_id = case when provider_id is null and not exists (select 1 from people o where o.company_id = p_company_id and o.provider_id = prov) then prov else provider_id end,
           public_identifier = case when public_identifier is null and not exists (select 1 from people o where o.company_id = p_company_id and lower(o.public_identifier) = pub) then pub else public_identifier end,
           first_name = coalesce(first_name, nullif(btrim(p_first_name), '')),
           last_name = coalesce(last_name, nullif(btrim(p_last_name), ''))
     where id = pid
       and ((provider_id is null and prov is not null and not exists (select 1 from people o where o.company_id = p_company_id and o.provider_id = prov))
            or (public_identifier is null and pub is not null and not exists (select 1 from people o where o.company_id = p_company_id and lower(o.public_identifier) = pub))
            or (first_name is null and nullif(btrim(p_first_name), '') is not null)
            or (last_name is null and nullif(btrim(p_last_name), '') is not null));
  end if;
  return pid;
end $$;
revoke execute on function public.person_for(uuid, text, text, text, text) from public, anon, authenticated;
grant execute on function public.person_for(uuid, text, text, text, text) to service_role;

-- Before a prospect is written: link it to its person, and a suppressed person's
-- prospects are do-not-contact from the start.
create or replace function public.prospects_link_person() returns trigger
language plpgsql security definer set search_path = public as $$
declare
  cid uuid;
  p people%rowtype;
begin
  if tg_op = 'INSERT' or new.provider_id is distinct from old.provider_id or new.public_identifier is distinct from old.public_identifier or new.person_id is null then
    select company_id into cid from workspaces where id = new.workspace_id;
    if cid is not null then
      new.person_id := person_for(cid, new.provider_id, new.public_identifier, new.first_name, new.last_name);
    end if;
  end if;
  if new.person_id is not null and not new.do_not_contact then
    select * into p from people where id = new.person_id;
    if p.suppressed then
      new.do_not_contact := true;
      new.do_not_contact_at := coalesce(p.suppressed_at, now());
      new.do_not_contact_reason := coalesce('Suppressed everywhere: ' || p.suppressed_reason, 'Suppressed everywhere');
    end if;
  end if;
  return new;
end $$;

drop trigger if exists prospects_link_person on public.prospects;
create trigger prospects_link_person before insert or update on public.prospects
  for each row execute function public.prospects_link_person();

-- After a prospect becomes do-not-contact: suppress the person and every other
-- prospect of theirs, in every workspace of the company.
create or replace function public.prospects_suppress_person() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.person_id is null or not new.do_not_contact or old.do_not_contact then return null; end if;
  update people
     set suppressed = true, suppressed_at = coalesce(new.do_not_contact_at, now()),
         suppressed_reason = new.do_not_contact_reason, suppressed_workspace_id = new.workspace_id
   where id = new.person_id and not suppressed;
  update prospects
     set do_not_contact = true, do_not_contact_at = coalesce(new.do_not_contact_at, now()),
         do_not_contact_reason = 'Suppressed everywhere: ' || coalesce(new.do_not_contact_reason, 'asked not to be contacted')
   where person_id = new.person_id and id <> new.id and not do_not_contact;
  return null;
end $$;

drop trigger if exists prospects_suppress_person on public.prospects;
create trigger prospects_suppress_person after update of do_not_contact on public.prospects
  for each row execute function public.prospects_suppress_person();

-- Backfill: link every existing prospect, then carry existing do-not-contact flags across.
do $$
declare r record;
begin
  for r in select p.id, w.company_id, p.provider_id, p.public_identifier, p.first_name, p.last_name
             from prospects p join workspaces w on w.id = p.workspace_id
            where p.person_id is null
            order by (p.provider_id is null), p.created_at
  loop
    update prospects set person_id = person_for(r.company_id, r.provider_id, r.public_identifier, r.first_name, r.last_name) where id = r.id;
  end loop;
end $$;

update people pe
   set suppressed = true, suppressed_at = s.at, suppressed_reason = s.reason, suppressed_workspace_id = s.workspace_id
  from (select distinct on (person_id) person_id, do_not_contact_at as at, do_not_contact_reason as reason, workspace_id
          from prospects where do_not_contact and person_id is not null order by person_id, do_not_contact_at) s
 where pe.id = s.person_id and not pe.suppressed;
update prospects p
   set do_not_contact = true, do_not_contact_at = pe.suppressed_at, do_not_contact_reason = 'Suppressed everywhere: ' || coalesce(pe.suppressed_reason, 'asked not to be contacted')
  from people pe
 where pe.id = p.person_id and pe.suppressed and not p.do_not_contact;

-- RecruiterBrain's suppress play (they asked not to be contacted; checked in code).
alter table public.outreach_decisions drop constraint if exists outreach_decisions_play_check;
alter table public.outreach_decisions add constraint outreach_decisions_play_check
  check (play in ('pitch', 'check_in', 'referral_ask', 'wait', 'skip', 'suppress'));
