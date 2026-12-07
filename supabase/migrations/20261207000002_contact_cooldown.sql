-- Contact cooldown: one person is never worked by two sender accounts at once.
--
-- Before a campaign job may send, the gate checks whether a DIFFERENT account in
-- the workspace contacted the same person (connection request, message, InMail,
-- manual reply, or any outbound LinkedIn message) within the workspace's
-- cooldown. If so, the job is cancelled and the enrollment is skipped with the
-- reason. Same-account follow-ups, profile visits, manual replies and
-- relationship-owner requests are never blocked.
--
-- The check runs under a per-prospect advisory lock inside engine_claim_job, so
-- two accounts claiming jobs for the same person at the same moment can't both
-- pass: the second one sees the first as 'executing'.

alter table public.workspace_settings add column if not exists contact_cooldown_days int not null default 45
  check (contact_cooldown_days between 0 and 45);

create index if not exists sending_jobs_prospect_idx on public.sending_jobs (prospect_id) where prospect_id is not null;

-- The existing gate keeps doing limits, hours, pacing and health; the new
-- engine_claim_job runs the contact check first, then delegates to it.
alter function public.engine_claim_job(uuid, timestamptz) rename to engine_claim_job_gate;
revoke execute on function public.engine_claim_job_gate(uuid, timestamptz) from public, anon, authenticated;

create or replace function public.engine_recent_contact(p_workspace_id uuid, p_prospect_id uuid, p_except_account uuid, p_since timestamptz)
returns text language sql stable security definer set search_path = public as $$
  select name from (
    select coalesce(la.display_name, 'another account') as name, coalesce(o.claimed_at, o.created_at) as at
      from sending_jobs o
      join linkedin_accounts la on la.id = o.account_id
     where o.workspace_id = p_workspace_id
       and o.account_id <> p_except_account
       and not o.is_owner_request
       and o.action in ('connection_request', 'message', 'inmail', 'manual_message')
       and o.status in ('executing', 'succeeded', 'unknown')
       and coalesce(o.claimed_at, o.created_at) >= p_since
       and (o.prospect_id = p_prospect_id
            or (o.prospect_id is null and o.conversation_id in (select c.id from conversations c where c.workspace_id = p_workspace_id and c.prospect_id = p_prospect_id)))
    union all
    -- Messages sent outside Foxaim (from the LinkedIn app) arrive by webhook.
    select coalesce(la.display_name, 'another account'), m.sent_at
      from messages m
      join conversations c on c.id = m.conversation_id
      join linkedin_accounts la on la.id = m.account_id
     where c.workspace_id = p_workspace_id
       and c.prospect_id = p_prospect_id
       and m.account_id <> p_except_account
       and m.direction = 'outbound'
       and m.sent_at >= p_since
  ) x
  order by at desc
  limit 1
$$;

create or replace function public.engine_claim_job(p_job_id uuid, p_now timestamptz default now())
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  j sending_jobs%rowtype;
  cooldown int;
  other text;
begin
  select * into j from sending_jobs where id = p_job_id for update skip locked;
  if found
     and j.status = 'scheduled'
     and j.prospect_id is not null
     and not j.is_owner_request
     and j.action in ('connection_request', 'message', 'inmail') then
    perform pg_advisory_xact_lock(hashtextextended('foxaim.contact:' || j.prospect_id::text, 0));
    select contact_cooldown_days into cooldown from workspace_settings where workspace_id = j.workspace_id;
    if coalesce(cooldown, 0) > 0 then
      other := engine_recent_contact(j.workspace_id, j.prospect_id, j.account_id, p_now - make_interval(days => cooldown));
      if other is not null then
        update sending_jobs set status = 'cancelled', last_error = 'recently_contacted', completed_at = p_now where id = j.id;
        update campaign_prospects
           set status = 'skipped', next_action_at = null,
               last_error = format('Already contacted by %s in the last %s days', other, cooldown)
         where id = j.campaign_prospect_id
           and status in ('unassigned', 'pending', 'in_progress', 'waiting_connection', 'paused');
        return jsonb_build_object('ok', false, 'reason', 'recently_contacted', 'final', true, 'contacted_by', other);
      end if;
    end if;
  end if;
  return engine_claim_job_gate(p_job_id, p_now);
end $$;

revoke execute on function public.engine_recent_contact(uuid, uuid, uuid, timestamptz) from public, anon, authenticated;
grant execute on function public.engine_recent_contact(uuid, uuid, uuid, timestamptz) to service_role;
revoke execute on function public.engine_claim_job(uuid, timestamptz) from public, anon, authenticated;
grant execute on function public.engine_claim_job(uuid, timestamptz) to service_role;
