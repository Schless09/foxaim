-- Slack reply alerts that Slack refused (or couldn't be reached) are retried by
-- the engine a few times with backoff, while the reply still needs an answer.
-- slack_alert_next_at is set only while a retry is due; the last error is kept
-- so a stuck channel shows why.

alter table public.conversations
  add column if not exists slack_alert_error text,
  add column if not exists slack_alert_attempts int not null default 0,
  add column if not exists slack_alert_next_at timestamptz;

create index if not exists conversations_slack_alert_due_idx
  on public.conversations (slack_alert_next_at)
  where slack_alert_next_at is not null;
