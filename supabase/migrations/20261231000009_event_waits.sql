-- RecruiterBrain step 6: event-driven waits.
-- See notes/recruiter-brain.md ("Event-driven waits").
--
-- A wait ends on its date or earlier on an event: a job change, a work
-- anniversary, company news, the person writing to the team (in any
-- workspace), or a new role that may fit them. Events wake the person in
-- every workspace: waiting campaign decisions and planned reply follow-ups.
-- A wake only makes RecruiterBrain decide again; it never sends anything.

alter table public.prospect_signals drop constraint if exists prospect_signals_kind_check;
alter table public.prospect_signals
  add constraint prospect_signals_kind_check
  check (kind in ('job_change', 'work_anniversary', 'company_news', 'they_wrote', 'matching_role'));

-- A planned reply follow-up brought forward by an event.
alter table public.reply_plans add column if not exists woken_by text;
alter table public.reply_plans add column if not exists woken_at timestamptz;

-- When RecruiterBrain looked for people it's waiting on who may fit this campaign's role.
alter table public.campaigns add column if not exists brain_matched_at timestamptz;
