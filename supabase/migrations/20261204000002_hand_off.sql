-- Hand-off: when a person on the team writes to a prospect themselves (from the
-- Unibox or straight from LinkedIn), campaign automation for that prospect stops
-- everywhere in the workspace, so no automated follow-up lands after a personal
-- message.

alter type public.cp_status add value if not exists 'handed_off';

alter table public.campaign_prospects add column if not exists handed_off_at timestamptz;

-- Ends every active enrollment of the prospect in the workspace and cancels
-- their scheduled campaign jobs. Jobs already executing finish; the executor
-- treats 'handed_off' as terminal so they don't move the prospect on.
-- Replied/completed/failed/skipped enrollments are left as they are, and so
-- are enrollments created after the message was sent (a delayed or replayed
-- webhook must not end a sequence that started later).
-- plpgsql (not sql) so the body isn't checked against the enum value added
-- above in the same transaction.
create or replace function public.engine_hand_off(p_workspace_id uuid, p_prospect_id uuid, p_sent_at timestamptz default now())
returns int language plpgsql security definer set search_path = public as $$
declare n int;
begin
  with h as (
    update campaign_prospects
       set status = 'handed_off', handed_off_at = now(), next_action_at = null
     where workspace_id = p_workspace_id
       and prospect_id = p_prospect_id
       and status in ('unassigned', 'pending', 'in_progress', 'waiting_connection', 'paused')
       and created_at <= p_sent_at
    returning id
  ), j as (
    update sending_jobs s
       set status = 'cancelled', last_error = 'handed_off', completed_at = now()
      from h
     where s.campaign_prospect_id = h.id
       and s.status = 'scheduled'
       and s.action <> 'manual_message'
    returning 1
  )
  select count(*) into n from h;
  return n;
end $$;

revoke execute on function public.engine_hand_off(uuid, uuid, timestamptz) from public, anon, authenticated;
grant execute on function public.engine_hand_off(uuid, uuid, timestamptz) to service_role;
