-- =============================================================================
-- Withdraw invitations that weren't accepted in time.
--
-- When a connection request is still pending after the campaign's timeout
-- (now 10 days by default), the engine withdraws it from LinkedIn. That keeps
-- each account's pile of pending invitations small, which LinkedIn watches.
-- Withdrawing is a LinkedIn action: it is a sending job ('withdraw_invite')
-- claimed through the same safety gate as everything else, so it obeys
-- working hours, pacing and the account's daily action ceiling.
--
-- New campaigns withdraw by default. Existing campaigns that are already
-- running keep their current behaviour (withdraw_on_timeout = false) until
-- someone turns it on in the builder; drafts get the new defaults.
-- =============================================================================

alter type public.job_action add value if not exists 'withdraw_invite';

alter table public.campaigns
  add column if not exists withdraw_on_timeout boolean not null default true;
alter table public.campaigns alter column invite_timeout_days set default 10;

update public.campaigns set withdraw_on_timeout = false where status <> 'draft';
update public.campaigns set invite_timeout_days = 10 where status = 'draft' and invite_timeout_days = 30;

-- Set once a withdrawal is queued for the prospect, so it's queued only once.
alter table public.campaign_prospects
  add column if not exists invite_withdrawn_at timestamptz;

create index if not exists campaign_prospects_withdraw_idx
  on public.campaign_prospects (campaign_id, invited_at)
  where connection_status = 'pending' and invite_withdrawn_at is null;
