-- Hand-offs remember the Slack message they were posted as, so a decision made
-- in the app can replace that message's Approve / Dismiss buttons too.
alter table public.handoffs
  add column if not exists slack_channel text,
  add column if not exists slack_ts text,
  add column if not exists slack_blocks jsonb;
