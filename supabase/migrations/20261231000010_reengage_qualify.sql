-- RecruiterBrain step 7: two new plays.
-- See notes/recruiter-brain.md ("Plays").
--   reengage  pick a relationship that went quiet back up (they've written to the team before)
--   qualify   ask what's unknown before pitching
-- Both are message plays: campaign steps, reply answers and future actions alike.

alter table public.outreach_decisions drop constraint if exists outreach_decisions_play_check;
alter table public.outreach_decisions add constraint outreach_decisions_play_check
  check (play in ('pitch', 'check_in', 'referral_ask', 'reengage', 'qualify', 'wait', 'skip', 'suppress'));

alter table public.ai_drafts drop constraint if exists ai_drafts_play_check;
alter table public.ai_drafts add constraint ai_drafts_play_check
  check (play in ('pitch', 'check_in', 'referral_ask', 'reengage', 'qualify'));

-- Now plays: reengage only when a planned follow-up fires after a quiet stretch
-- (checked in code), never as the answer to a reply they just sent.
alter table public.reply_plans drop constraint if exists reply_plans_now_play_check;
alter table public.reply_plans add constraint reply_plans_now_play_check
  check (now_play in ('pitch', 'check_in', 'referral_ask', 'reengage', 'qualify', 'none'));
alter table public.reply_plans drop constraint if exists reply_plans_next_play_check;
alter table public.reply_plans add constraint reply_plans_next_play_check
  check (next_play in ('pitch', 'check_in', 'referral_ask', 'reengage', 'qualify'));

-- What has worked: count the new message plays too.
create or replace view public.outreach_play_outcomes with (security_invoker = true) as
select
  d.id as decision_id,
  d.workspace_id,
  d.campaign_id,
  d.prospect_id,
  d.play,
  d.forced,
  d.segment,
  d.created_at as decided_at,
  a.status as draft_status,
  a.body as message,
  j.completed_at as sent_at,
  coalesce(r.created_at, case when cp.replied_at > j.completed_at and cp.replied_at < j.completed_at + interval '30 days' then cp.replied_at end) as replied_at,
  r.intent as reply_intent
from public.outreach_decisions d
left join public.ai_drafts a on a.id = d.draft_id
left join public.sending_jobs j on j.id = a.job_id and j.status = 'succeeded'
left join public.campaign_prospects cp on cp.id = d.campaign_prospect_id
left join lateral (
  select rc.intent, rc.created_at
  from public.reply_classifications rc
  where rc.workspace_id = d.workspace_id and rc.prospect_id = d.prospect_id
    and j.completed_at is not null
    and rc.created_at > j.completed_at and rc.created_at < j.completed_at + interval '30 days'
    and rc.intent <> 'out_of_office'
  order by rc.created_at
  limit 1
) r on true
where d.play in ('pitch', 'check_in', 'referral_ask', 'reengage', 'qualify');
