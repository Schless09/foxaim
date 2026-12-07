-- Safer defaults for newly connected LinkedIn accounts.
--
-- 1. Spacing between actions defaults to 9-17 minutes (was 4-12).
-- 2. A two-week warm-up: a new account sends at most 8 connection requests a
--    day in its first week and 14 in its second, or its own daily limit if
--    that is lower. After warmup_until the account's own limit applies.

alter table public.account_settings alter column min_interval_seconds set default 540;
alter table public.account_settings alter column max_interval_seconds set default 1020;

alter table public.account_settings
  add column warmup_until timestamptz default (now() + interval '14 days');

comment on column public.account_settings.warmup_until is
  'Until this time the account sends fewer connection requests a day (8 in the first week, 14 in the second). Null: no warm-up.';

-- Accounts that already exist only warm up if nothing was ever queued for
-- them; accounts already in use keep sending as they do today.
update public.account_settings s
   set warmup_until = case
     when exists (select 1 from public.sending_jobs j where j.account_id = s.account_id) then null
     else now() + interval '14 days'
   end;

-- The connection-request limit in force for an account at p_now.
create or replace function public.engine_invite_limit(s public.account_settings, p_now timestamptz default now())
returns int language sql stable set search_path = public as $$
  select case
    when s.warmup_until is null or p_now >= s.warmup_until then s.daily_invite_limit
    when p_now < s.warmup_until - interval '7 days' then least(s.daily_invite_limit, 8)
    else least(s.daily_invite_limit, 14)
  end
$$;

-- The send check compares today's requests with this limit instead of the
-- account's setting. The check lives in engine_claim_job, or in
-- engine_claim_job_gate where the contact cooldown wraps it, so patch the one
-- line in whichever holds it, keeping the rest of the function as it is.
do $$
declare
  fn regprocedure := coalesce(to_regprocedure('public.engine_claim_job_gate(uuid, timestamptz)'),
                              to_regprocedure('public.engine_claim_job(uuid, timestamptz)'));
  def text := pg_get_functiondef(fn);
  old_check constant text := 'u.invites >= s.daily_invite_limit';
begin
  if position(old_check in def) = 0 then
    raise exception 'warm-up: % has no "%" check to replace', fn, old_check;
  end if;
  execute replace(def, old_check, 'u.invites >= engine_invite_limit(s, p_now)');
end $$;

revoke execute on function public.engine_invite_limit(public.account_settings, timestamptz) from public, anon;
grant execute on function public.engine_invite_limit(public.account_settings, timestamptz) to authenticated, service_role;
