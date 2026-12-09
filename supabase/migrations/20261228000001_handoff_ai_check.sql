-- "AI checks first" on hand-off steps.
--
-- A hand-off step with ai_mode 'smart' asks the AI before queueing the lead:
-- pitch hands off as before; check_in / referral_ask queue a draft from the
-- same account; wait parks the lead until a date; skip ends it.
--
-- ai_instructions: optional guidance for the AI on that step.
-- outreach_decisions.status 'handed_off': the AI chose to pitch and the lead was queued.
-- handoffs.decision_id: the AI decision behind a hand-off, so the Hand-offs page can show why.

alter table public.campaign_steps
  add column if not exists ai_instructions text;

do $$
begin
  if not exists (select 1 from pg_constraint where conname = 'campaign_steps_ai_instructions_len') then
    alter table public.campaign_steps
      add constraint campaign_steps_ai_instructions_len check (ai_instructions is null or char_length(ai_instructions) <= 4000);
  end if;
end $$;

alter table public.outreach_decisions drop constraint if exists outreach_decisions_status_check;
alter table public.outreach_decisions
  add constraint outreach_decisions_status_check
  check (status in ('drafted', 'waiting', 'skipped', 'woken', 'replaced', 'handed_off'));

alter table public.handoffs
  add column if not exists decision_id uuid references public.outreach_decisions(id) on delete set null;
