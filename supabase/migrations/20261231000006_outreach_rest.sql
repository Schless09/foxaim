-- RecruiterBrain rules layer: outreach rest and live conversations, across workspaces.
-- See notes/recruiter-brain.md ("Rules before RecruiterBrain").
--
-- Outreach rest counts only UNANSWERED outreach to one person, in every
-- workspace of the company: messages, InMails, emails and invitations with a
-- note sent after the last thing they wrote to us. Anything they write resets
-- it, so a two-way conversation never puts anyone to rest.
--   3 or more unanswered: no campaign outreach until 90 days after the last one
--   5 or more unanswered: 180 days
-- Owner requests are a person's own choice: neither counted nor held back.

create or replace function public.person_prospect_ids(p_prospect_id uuid)
returns uuid[] language sql stable security definer set search_path = public as $$
  select coalesce(
    (select array_agg(q.id) from prospects p join prospects q on q.person_id = p.person_id where p.id = p_prospect_id and p.person_id is not null),
    array[p_prospect_id])
$$;

create or replace function public.person_outreach_rest(p_prospect_id uuid, p_now timestamptz default now())
returns jsonb language plpgsql stable security definer set search_path = public as $$
declare
  pids uuid[] := person_prospect_ids(p_prospect_id);
  last_in timestamptz;
  n int;
  last_out timestamptz;
  rest_days int;
begin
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
       and m.sent_at > coalesce(last_in, '-infinity'::timestamptz)
    union all
    -- Emails and invitation notes aren't stored as LinkedIn messages.
    select coalesce(j.claimed_at, j.created_at)
      from sending_jobs j
     where j.prospect_id = any(pids)
       and not j.is_owner_request
       and j.status in ('executing', 'succeeded', 'unknown')
       and (j.action = 'email' or (j.action = 'connection_request' and coalesce(btrim(j.rendered_message), '') <> ''))
       and coalesce(j.claimed_at, j.created_at) > coalesce(last_in, '-infinity'::timestamptz)
  ) y;

  rest_days := case when n >= 5 then 180 when n >= 3 then 90 else 0 end;
  if rest_days = 0 or last_out + make_interval(days => rest_days) <= p_now then
    return jsonb_build_object('resting', false, 'unanswered', n);
  end if;
  return jsonb_build_object('resting', true, 'unanswered', n, 'days', rest_days, 'until', last_out + make_interval(days => rest_days));
end $$;

-- The latest thing the person wrote in ANOTHER workspace within p_days, if any:
-- a live conversation there. It never blocks outreach here; it's shown to this
-- workspace's senders and the other workspace gets a heads-up.
create or replace function public.person_live_elsewhere(p_prospect_id uuid, p_workspace_id uuid, p_days int default 30, p_now timestamptz default now())
returns jsonb language sql stable security definer set search_path = public as $$
  select jsonb_build_object('workspace_id', w.id, 'workspace_name', w.name, 'account_name', coalesce(la.display_name, 'Someone'), 'prospect_id', c.prospect_id, 'at', m.sent_at)
    from messages m
    join conversations c on c.id = m.conversation_id
    join workspaces w on w.id = c.workspace_id
    left join linkedin_accounts la on la.id = c.account_id
   where c.prospect_id = any(person_prospect_ids(p_prospect_id))
     and c.workspace_id <> p_workspace_id
     and m.direction = 'inbound'
     and m.sent_at >= p_now - make_interval(days => p_days)
   order by m.sent_at desc
   limit 1
$$;

revoke execute on function public.person_prospect_ids(uuid) from public, anon, authenticated;
revoke execute on function public.person_outreach_rest(uuid, timestamptz) from public, anon, authenticated;
revoke execute on function public.person_live_elsewhere(uuid, uuid, int, timestamptz) from public, anon, authenticated;
grant execute on function public.person_prospect_ids(uuid) to service_role;
grant execute on function public.person_outreach_rest(uuid, timestamptz) to service_role;
grant execute on function public.person_live_elsewhere(uuid, uuid, int, timestamptz) to service_role;
