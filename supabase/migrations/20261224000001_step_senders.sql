-- =============================================================================
-- Steps that run only for some senders.
--
-- A trigger step ("When they accept", "If not accepted", reply follow-ups) can
-- be limited to some of the campaign's senders:
--   sender_mode null      every sender (the default, as before)
--   sender_mode 'only'    only leads whose sender is in sender_ids
--   sender_mode 'except'  every lead except those whose sender is in sender_ids
-- Typical use: SDR seats hand accepted leads off to the hiring manager, while
-- recruiters in the same campaign pitch their own accepted leads directly.
--
-- A lead's current_step still counts every step on its track; the engine skips
-- the steps that don't apply to the lead's sender. Main-sequence steps can't be
-- limited (the app refuses it), so "never contacted" stays current_step = 0.
-- Idempotent: safe to run more than once.
-- =============================================================================

alter table public.campaign_steps
  add column if not exists sender_mode text,
  add column if not exists sender_ids uuid[] not null default '{}';

alter table public.campaign_steps drop constraint if exists campaign_steps_sender_mode_check;
alter table public.campaign_steps
  add constraint campaign_steps_sender_mode_check check (
    (sender_mode is null and cardinality(sender_ids) = 0)
    or (sender_mode in ('only', 'except') and cardinality(sender_ids) between 1 and 100)
  );
