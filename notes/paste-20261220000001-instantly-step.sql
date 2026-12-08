-- Paste into the Supabase SQL Editor (FoxAim project) and run once.
-- Adds the "Add to Instantly" campaign step (migration 20261220000001) and
-- ends with checks that should all be true. Safe to run again.
begin;

alter type public.step_action add value if not exists 'instantly';

alter table public.handoffs drop constraint if exists handoffs_provider_check;
alter table public.handoffs
  add constraint handoffs_provider_check check (provider in ('aimfox', 'instantly'));

alter table public.handoffs drop constraint if exists handoffs_key_env_check;
alter table public.handoffs
  add constraint handoffs_key_env_check check (
    (provider = 'aimfox' and key_env ~ '^[A-Z0-9_]*AIMFOX_API_KEY$')
    or (provider = 'instantly' and key_env ~ '^INSTANTLY[A-Z0-9_]*_API_KEY$')
  );

alter table public.handoffs add column if not exists email text;

do $$
begin
  if to_regclass('supabase_migrations.schema_migrations') is not null then
    insert into supabase_migrations.schema_migrations (version, name, statements)
    values ('20261220000001', 'instantly_step', array[]::text[])
    on conflict (version) do nothing;
  end if;
end $$;

commit;

select
  exists (select 1 from pg_enum e join pg_type t on t.oid = e.enumtypid where t.typname = 'step_action' and e.enumlabel = 'instantly') as step_action_has_instantly,
  exists (select 1 from information_schema.columns where table_schema = 'public' and table_name = 'handoffs' and column_name = 'email') as handoffs_has_email,
  pg_get_constraintdef((select oid from pg_constraint where conname = 'handoffs_provider_check')) like '%instantly%' as provider_check_allows_instantly,
  pg_get_constraintdef((select oid from pg_constraint where conname = 'handoffs_key_env_check')) like '%INSTANTLY%' as key_check_allows_instantly,
  not exists (select 1 from public.handoffs where provider = 'aimfox' and key_env !~ '^[A-Z0-9_]*AIMFOX_API_KEY$') as existing_handoffs_still_valid;
