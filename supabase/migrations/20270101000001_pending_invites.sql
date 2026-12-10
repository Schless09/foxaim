-- Pending invitations per LinkedIn account.
--
-- LinkedIn watches how many connection requests an account has waiting. A
-- large, old pile of unanswered invitations is one of the signals behind
-- invitation restrictions, so each account now tracks it:
--
-- 1. linkedin_accounts gets the last count read from LinkedIn (the account's
--    sent invitations through Unipile), the oldest one's date, how many are
--    older than 14 days, and when it was read. The periodic sync refreshes it
--    every few hours inside the account's sending hours; the engine adds one
--    for each request it sends and takes one off for each withdrawal in
--    between.
-- 2. account_settings.max_pending_invites: once the count reaches it, the
--    safety gate holds new connection requests (reason
--    'pending_invite_limit') until the count drops. Messages, InMails and
--    withdrawals keep going. 0 turns the cap off.

alter table public.linkedin_accounts
  add column if not exists pending_invites_count int check (pending_invites_count is null or pending_invites_count >= 0),
  add column if not exists pending_invites_stale int check (pending_invites_stale is null or pending_invites_stale >= 0),
  add column if not exists pending_invites_oldest_at timestamptz,
  add column if not exists pending_invites_checked_at timestamptz;

comment on column public.linkedin_accounts.pending_invites_count is
  'Connection requests this account has waiting on LinkedIn (last read plus engine sends and withdrawals since). Null: never read.';
comment on column public.linkedin_accounts.pending_invites_stale is
  'Of those, how many were older than 14 days at the last read.';

alter table public.account_settings
  add column if not exists max_pending_invites int not null default 400
  check (max_pending_invites between 0 and 1000);

comment on column public.account_settings.max_pending_invites is
  'New connection requests wait while the account has this many pending invitations. 0: no cap.';

-- Keeps the count current between reads. Never below zero; a null count
-- (never read) stays null.
create or replace function public.engine_adjust_pending_invites(p_account_id uuid, p_delta int)
returns void language sql security definer set search_path = public as $$
  update linkedin_accounts
     set pending_invites_count = greatest(0, pending_invites_count + p_delta)
   where id = p_account_id and pending_invites_count is not null
$$;

revoke execute on function public.engine_adjust_pending_invites(uuid, int) from public, anon, authenticated;
grant execute on function public.engine_adjust_pending_invites(uuid, int) to service_role;

-- The send check: after the daily invitation limit, hold connection requests
-- while the account is at its pending cap. Patched into whichever function
-- holds the limit checks (as the warm-up migration does), keeping the rest.
do $$
declare
  fn regprocedure := coalesce(to_regprocedure('public.engine_claim_job_gate(uuid, timestamptz)'),
                              to_regprocedure('public.engine_claim_job(uuid, timestamptz)'));
  def text := pg_get_functiondef(fn);
  old_line constant text := 'limit_hit := ''daily_invite_limit'';';
begin
  if position('pending_invite_limit' in def) > 0 then
    return; -- already patched
  end if;
  if position(old_line in def) = 0 then
    raise exception 'pending invites: % has no "%" line to extend', fn, old_line;
  end if;
  execute replace(def, old_line, old_line || '
  elsif j.action = ''connection_request'' and s.max_pending_invites > 0
        and coalesce(a.pending_invites_count, 0) >= s.max_pending_invites then
    limit_hit := ''pending_invite_limit'';');
end $$;
