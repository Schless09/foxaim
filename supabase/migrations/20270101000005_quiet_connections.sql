-- RecruiterBrain on quiet connections.
--
-- Connections who accepted the invitation but never wrote back now get a
-- RecruiterBrain decision too, once the campaign's steps are done and the
-- last message to them is a week old (daily signals job): a nudge now (a
-- draft for review) or nothing, and when to try again. Stored like the
-- other reply plans, with trigger 'quiet'.

alter table public.reply_plans drop constraint if exists reply_plans_trigger_check;
alter table public.reply_plans add constraint reply_plans_trigger_check
  check (trigger in ('reply', 'follow_up', 'quiet'));
