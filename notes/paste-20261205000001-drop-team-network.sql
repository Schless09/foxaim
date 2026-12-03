-- Paste into the Supabase SQL Editor (FoxAim project) and run once.
-- Drops the unused team_network view (replaced by network_people) and ends
-- with checks that should all be true. Safe to run again.
begin;

drop view if exists public.team_network;

do $$
begin
  if to_regclass('supabase_migrations.schema_migrations') is not null then
    insert into supabase_migrations.schema_migrations (version, name, statements)
    values ('20261205000001', 'drop_team_network', array[]::text[])
    on conflict (version) do nothing;
  end if;
end $$;

commit;

select
  to_regclass('public.team_network') is null as team_network_dropped,
  to_regclass('public.network_people') is not null as network_people_still_there,
  (select count(*) from public.network_people) = (select count(*) from (select distinct workspace_id, provider_id from public.linkedin_relations) x) as network_people_filled;
