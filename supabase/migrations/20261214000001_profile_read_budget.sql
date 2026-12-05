-- Background profile reads (checking whether old connection requests were
-- accepted) go to LinkedIn through Unipile just like sends do. They now count
-- toward the account's daily action limit, so reads and sends together never
-- exceed it.

alter table public.account_daily_usage
  add column profile_reads int not null default 0;

-- Grants up to p_wanted profile reads for today (in the account's timezone),
-- limited by what is left of daily_action_limit, and records them as used.
-- Locks the account row like engine_claim_job, so a concurrent send can't push
-- the account past its limit. Returns the number of reads granted (0 or more).
create or replace function public.engine_consume_profile_reads(p_account_id uuid, p_wanted int, p_now timestamptz default now())
returns int language plpgsql security definer set search_path = public as $$
declare
  a linkedin_accounts%rowtype;
  s account_settings%rowtype;
  u account_daily_usage%rowtype;
  local_date date;
  granted int;
begin
  if p_wanted is null or p_wanted <= 0 then
    return 0;
  end if;
  select * into a from linkedin_accounts where id = p_account_id for update;
  if not found or a.deleted_at is not null then
    return 0;
  end if;
  select * into s from account_settings where account_id = a.id;
  if not found then
    return 0;
  end if;

  local_date := (p_now at time zone s.timezone)::date;
  insert into account_daily_usage (account_id, workspace_id, usage_date)
  values (a.id, a.workspace_id, local_date)
  on conflict (account_id, usage_date) do nothing;
  select * into u from account_daily_usage where account_id = a.id and usage_date = local_date for update;

  granted := greatest(0, least(p_wanted, s.daily_action_limit - u.total_actions));
  if granted > 0 then
    update account_daily_usage
       set profile_reads = profile_reads + granted,
           total_actions = total_actions + granted,
           updated_at = p_now
     where account_id = a.id and usage_date = local_date;
  end if;
  return granted;
end $$;

revoke execute on function public.engine_consume_profile_reads(uuid, int, timestamptz) from public, anon, authenticated;
grant execute on function public.engine_consume_profile_reads(uuid, int, timestamptz) to service_role;
