-- Connection import pacing: each LinkedIn account's import now runs at its own
-- random minute (60 to 140 minutes apart) from the minutely engine tick,
-- instead of always at the hourly sync's fixed minute. This column holds when
-- the next run is due; null means the account has not been given a slot yet.
--
-- Idempotent: safe to run more than once.
alter table public.linkedin_accounts
  add column if not exists relations_backfill_next_at timestamptz;
