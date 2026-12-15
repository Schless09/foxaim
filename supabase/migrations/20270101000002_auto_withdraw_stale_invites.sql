-- Withdraw old pending invitations per account, whoever sent them.
--
-- Campaigns already withdraw their own invitations after a timeout
-- (20261213000001_withdraw_invitations.sql), but only the ones a campaign
-- sent. Accounts also carry invitations sent by hand on LinkedIn or by other
-- tools, and those keep the account at its pending cap
-- (20270101000001_pending_invites.sql), which holds new connection requests.
--
-- With account_settings.auto_withdraw_after_days set, each read of the
-- account's sent invitations (the periodic sync) queues 'withdraw_invite'
-- jobs for the oldest invitations past that age, about
-- daily_withdraw_limit a day (80 by default, varied by up to 15 each day, so the count
-- isn't the same every day). The jobs carry the LinkedIn invitation id and
-- go through the same safety gate as every other action: working hours,
-- pacing and the daily action ceiling.
--
-- Off by default (0); turned on per account in Limits & schedule.

alter table public.account_settings
  add column if not exists auto_withdraw_after_days int not null default 0
    check (auto_withdraw_after_days = 0 or auto_withdraw_after_days between 14 and 180),
  add column if not exists daily_withdraw_limit int not null default 80
    check (daily_withdraw_limit between 1 and 100);

comment on column public.account_settings.auto_withdraw_after_days is
  'Pending invitations older than this many days are withdrawn from LinkedIn, oldest first. 0: off.';
comment on column public.account_settings.daily_withdraw_limit is
  'About this many of those withdrawals a day (80: anywhere from 65 to 95, varied each day).';

-- The LinkedIn invitation an account-level withdrawal cancels (campaign
-- withdrawals find theirs from the job that sent it).
alter table public.sending_jobs
  add column if not exists invitation_id text;

create index if not exists sending_jobs_account_withdrawals_idx
  on public.sending_jobs (account_id, created_at)
  where action = 'withdraw_invite' and campaign_prospect_id is null;
