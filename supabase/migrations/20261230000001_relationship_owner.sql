-- Relationship owner on AI-checked hand-off steps.
--
-- A hand-off step has two destinations. Its target (body) gets the pitch: the
-- client's campaign. Its owner campaign gets everyone else the AI keeps warm
-- (check in, ask for referrals, wait): an internal campaign whose senders own
-- the relationship (e.g. the founders), instead of the SDR seat that connected.
--
-- campaign_steps.owner_campaign_id: that internal campaign (null: those plays stay with the SDR).
-- outreach_decisions.status 'routed': the AI kept the lead warm and it was queued for the owner campaign.

alter table public.campaign_steps
  add column if not exists owner_campaign_id uuid;

alter table public.outreach_decisions drop constraint if exists outreach_decisions_status_check;
alter table public.outreach_decisions
  add constraint outreach_decisions_status_check
  check (status in ('drafted', 'waiting', 'skipped', 'woken', 'replaced', 'handed_off', 'routed'));
