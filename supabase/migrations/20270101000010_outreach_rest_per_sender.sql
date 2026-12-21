-- Outreach rest, per sender. See notes/recruiter-brain.md ("Rules before RecruiterBrain").
--
-- Unanswered outreach now counts against the SENDER who sent it (the LinkedIn
-- account), not against everyone: three unanswered notes from Andy don't stop
-- Nirat's first follow-up. Anything the person writes, to anyone, still resets
-- the count.
--   3 or more unanswered from this sender: 90 days after the last one
--   5 or more: 180 days
-- Called without a sender, it counts every sender (the old rule).
--
-- A "no" is different: when the person's latest classified reply, to any
-- sender in any workspace, is not_interested or unsubscribe, every sender
-- rests for 180 days from that reply. A later reply that reads otherwise
-- (they changed their mind) lifts it.

drop function if exists public.person_outreach_rest(uuid, timestamptz);

create or replace function public.person_outreach_rest(p_prospect_id uuid, p_now timestamptz default now(), p_account_id uuid default null)
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  pids uuid[] := person_prospect_ids(p_prospect_id);
  last_in timestamptz;
  n int;
  last_out timestamptz;
  rest_days int;
  no_at timestamptz;
  no_intent text;
begin
  -- Their latest classified reply, anywhere: a no holds back every sender.
  select rc.created_at, rc.intent into no_at, no_intent
    from reply_classifications rc
   where rc.prospect_id = any(pids)
   order by rc.created_at desc
   limit 1;
  if no_intent in ('not_interested', 'unsubscribe') and no_at + interval '180 days' > p_now then
    return jsonb_build_object('resting', true, 'reason', 'declined', 'intent', no_intent, 'unanswered', 0, 'days', 180, 'until', no_at + interval '180 days');
  end if;

  select max(at) into last_in from (
    select max(m.sent_at) as at
      from messages m join conversations c on c.id = m.conversation_id
     where c.prospect_id = any(pids) and m.direction = 'inbound'
    union all
    select max(rc.created_at) from reply_classifications rc where rc.prospect_id = any(pids)
  ) x;

  select count(*), max(at) into n, last_out from (
    select m.sent_at as at
      from messages m join conversations c on c.id = m.conversation_id
     where c.prospect_id = any(pids)
       and m.direction = 'outbound'
       and (p_account_id is null or coalesce(m.account_id, c.account_id) = p_account_id)
       and m.sent_at > coalesce(last_in, '-infinity'::timestamptz)
    union all
    -- Emails and invitation notes aren't stored as LinkedIn messages.
    select coalesce(j.claimed_at, j.created_at)
      from sending_jobs j
     where j.prospect_id = any(pids)
       and not j.is_owner_request
       and j.status in ('executing', 'succeeded', 'unknown')
       and (p_account_id is null or j.account_id = p_account_id)
       and (j.action = 'email' or (j.action = 'connection_request' and coalesce(btrim(j.rendered_message), '') <> ''))
       and coalesce(j.claimed_at, j.created_at) > coalesce(last_in, '-infinity'::timestamptz)
  ) y;

  rest_days := case when n >= 5 then 180 when n >= 3 then 90 else 0 end;
  if rest_days = 0 or last_out + make_interval(days => rest_days) <= p_now then
    return jsonb_build_object('resting', false, 'unanswered', n);
  end if;
  return jsonb_build_object('resting', true, 'reason', 'unanswered', 'unanswered', n, 'days', rest_days, 'until', last_out + make_interval(days => rest_days));
end $$;

revoke execute on function public.person_outreach_rest(uuid, timestamptz, uuid) from public, anon, authenticated;
grant execute on function public.person_outreach_rest(uuid, timestamptz, uuid) to service_role;
