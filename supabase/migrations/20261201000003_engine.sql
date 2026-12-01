-- =============================================================================
-- Sending engine: jobs, usage counters, logs, webhook event log, and the
-- transactional safety gate (engine_claim_job) that every outbound LinkedIn
-- action must pass through.
-- =============================================================================

create type public.job_action as enum ('connection_request', 'message', 'profile_visit', 'inmail', 'manual_message');
create type public.job_status as enum ('scheduled', 'executing', 'succeeded', 'failed', 'unknown', 'cancelled', 'dead');

create table public.account_daily_usage (
  account_id uuid not null,
  workspace_id uuid not null,
  usage_date date not null,                -- in the account's configured timezone
  invites int not null default 0,
  messages int not null default 0,
  inmails int not null default 0,
  profile_visits int not null default 0,
  total_actions int not null default 0,
  updated_at timestamptz not null default now(),
  primary key (account_id, usage_date),
  foreign key (workspace_id, account_id) references public.linkedin_accounts (workspace_id, id) on delete cascade
);

create table public.sending_jobs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  account_id uuid not null,
  action public.job_action not null,
  status public.job_status not null default 'scheduled',
  -- Unique per logical action, e.g. "cp:<campaign_prospect_id>:step:<step_id>".
  -- Guarantees a prospect never gets the same step twice, whatever the concurrency.
  idempotency_key text not null unique,
  campaign_id uuid,
  campaign_prospect_id uuid,
  step_id uuid,
  prospect_id uuid,
  conversation_id uuid,
  target_provider_id text,
  -- Audit: the template exactly as configured and the final generated text.
  -- The rendered text is generated ONCE and reused on every retry.
  template_body text,
  rendered_subject text,
  rendered_message text,
  scheduled_at timestamptz not null default now(),
  claimed_at timestamptz,
  completed_at timestamptz,
  attempts int not null default 0,
  max_attempts int not null default 3,
  last_error text,
  defer_reason text,
  result jsonb,
  created_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (workspace_id, account_id) references public.linkedin_accounts (workspace_id, id) on delete cascade,
  foreign key (workspace_id, campaign_id) references public.campaigns (workspace_id, id) on delete cascade,
  foreign key (workspace_id, campaign_prospect_id) references public.campaign_prospects (workspace_id, id) on delete cascade,
  foreign key (workspace_id, prospect_id) references public.prospects (workspace_id, id) on delete set null (prospect_id),
  foreign key (workspace_id, conversation_id) references public.conversations (workspace_id, id) on delete set null (conversation_id)
);
create index sending_jobs_due_idx on public.sending_jobs (scheduled_at) where status = 'scheduled';
create index sending_jobs_account_idx on public.sending_jobs (account_id, status);
create index sending_jobs_cp_idx on public.sending_jobs (campaign_prospect_id);
create index sending_jobs_stale_idx on public.sending_jobs (claimed_at) where status in ('executing', 'unknown');
create trigger sending_jobs_updated_at before update on public.sending_jobs
  for each row execute function public.set_updated_at();

-- Append-only audit trail of every attempted outbound action.
create table public.sending_logs (
  id bigint generated always as identity primary key,
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  job_id uuid references public.sending_jobs (id) on delete set null,
  account_id uuid references public.linkedin_accounts (id) on delete set null,
  campaign_id uuid references public.campaigns (id) on delete set null,
  prospect_id uuid references public.prospects (id) on delete set null,
  action public.job_action not null,
  outcome text not null check (outcome in ('success', 'failure', 'unknown', 'blocked', 'simulated')),
  message text,
  detail jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index sending_logs_ws_idx on public.sending_logs (workspace_id, created_at desc);
create index sending_logs_account_idx on public.sending_logs (account_id, created_at desc);

-- Webhook event log (idempotent: dedupe_key is Unipile's event id when present).
create table public.webhook_events (
  id uuid primary key default gen_random_uuid(),
  dedupe_key text not null unique,
  source text not null default 'unipile',
  event_type text not null,
  unipile_account_id text,
  workspace_id uuid references public.workspaces (id) on delete cascade,
  account_id uuid references public.linkedin_accounts (id) on delete set null,
  payload jsonb not null,
  status text not null default 'received' check (status in ('received', 'processing', 'processed', 'failed', 'ignored', 'dead')),
  attempts int not null default 0,
  error text,
  received_at timestamptz not null default now(),
  processed_at timestamptz
);
create index webhook_events_pending_idx on public.webhook_events (received_at) where status in ('received', 'failed');
create index webhook_events_ws_idx on public.webhook_events (workspace_id, received_at desc);

-- =============================================================================
-- Working-window helper: returns p_from if it falls inside the window, else the
-- start of the next window (or null if no working days are configured).
-- =============================================================================
create or replace function public.engine_next_window(
  p_tz text, p_days int[], p_start time, p_end time, p_from timestamptz
) returns timestamptz language plpgsql stable as $$
declare
  local_ts timestamp := p_from at time zone p_tz;
  d date;
  i int;
begin
  for i in 0..7 loop
    d := local_ts::date + i;
    if extract(isodow from d)::int = any (p_days) then
      if i = 0 then
        if local_ts::time < p_start then
          return (d + p_start) at time zone p_tz;
        elsif local_ts::time < p_end then
          return p_from;
        end if;
      else
        return (d + p_start) at time zone p_tz;
      end if;
    end if;
  end loop;
  return null;
end $$;

-- =============================================================================
-- THE SAFETY GATE. Atomically decides whether a job may execute right now.
--   * Locks the job (SKIP LOCKED: two workers never claim the same job).
--   * Locks the LinkedIn account row: every claim for an account is serialized,
--     so parallel campaigns/workers can never exceed shared daily ceilings.
--   * Checks emergency stop, account health/pause, working hours, pacing
--     interval, and per-action + total daily ceilings.
--   * On success, consumes quota and moves the job to 'executing'.
--   * Otherwise defers the job (new scheduled_at) or blocks it.
-- Manual inbox replies (manual_message) skip working hours / pacing, but still
-- respect account health, emergency stop and the daily message ceiling.
-- =============================================================================
create or replace function public.engine_claim_job(p_job_id uuid, p_now timestamptz default now())
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  j sending_jobs%rowtype;
  a linkedin_accounts%rowtype;
  s account_settings%rowtype;
  w workspace_settings%rowtype;
  u account_daily_usage%rowtype;
  is_manual boolean;
  win timestamptz;
  local_date date;
  next_day timestamptz;
  gap int;
  new_burst int;
  limit_hit text;
begin
  select * into j from sending_jobs where id = p_job_id for update skip locked;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'locked_or_missing');
  end if;
  if j.status <> 'scheduled' then
    return jsonb_build_object('ok', false, 'reason', 'not_scheduled', 'status', j.status);
  end if;

  select * into a from linkedin_accounts where id = j.account_id for update;
  select * into s from account_settings where account_id = j.account_id;
  select * into w from workspace_settings where workspace_id = j.workspace_id;
  is_manual := j.action = 'manual_message';

  -- Tenant integrity (defense in depth; composite FKs already guarantee this).
  if a.id is null or a.workspace_id <> j.workspace_id then
    update sending_jobs set status = 'cancelled', last_error = 'tenant_mismatch', completed_at = p_now where id = j.id;
    return jsonb_build_object('ok', false, 'reason', 'tenant_mismatch', 'final', true);
  end if;

  if coalesce(w.emergency_stop, false) then
    update sending_jobs set scheduled_at = p_now + interval '30 minutes', defer_reason = 'emergency_stop' where id = j.id;
    return jsonb_build_object('ok', false, 'reason', 'emergency_stop');
  end if;

  if a.deleted_at is not null or a.status = 'removed' then
    update sending_jobs set status = 'cancelled', last_error = 'account_removed', completed_at = p_now where id = j.id;
    return jsonb_build_object('ok', false, 'reason', 'account_removed', 'final', true);
  end if;

  if a.is_paused or a.is_locked or a.status <> 'running' then
    if is_manual then
      update sending_jobs set status = 'failed', last_error = 'account_unavailable', completed_at = p_now where id = j.id;
      return jsonb_build_object('ok', false, 'reason', 'account_unavailable', 'final', true);
    end if;
    update sending_jobs set scheduled_at = p_now + interval '30 minutes', defer_reason = 'account_unavailable' where id = j.id;
    return jsonb_build_object('ok', false, 'reason', 'account_unavailable');
  end if;

  if not is_manual then
    win := engine_next_window(s.timezone, s.working_days, s.window_start, s.window_end, p_now);
    if win is null then
      update sending_jobs set scheduled_at = p_now + interval '1 day', defer_reason = 'no_working_days' where id = j.id;
      return jsonb_build_object('ok', false, 'reason', 'no_working_days');
    end if;
    if win > p_now then
      update sending_jobs set scheduled_at = win, defer_reason = 'outside_working_hours' where id = j.id;
      return jsonb_build_object('ok', false, 'reason', 'outside_working_hours', 'retry_at', win);
    end if;
    if a.next_action_at is not null and a.next_action_at > p_now then
      update sending_jobs set scheduled_at = a.next_action_at, defer_reason = 'pacing' where id = j.id;
      return jsonb_build_object('ok', false, 'reason', 'pacing', 'retry_at', a.next_action_at);
    end if;
  end if;

  local_date := (p_now at time zone s.timezone)::date;
  insert into account_daily_usage (account_id, workspace_id, usage_date)
  values (a.id, a.workspace_id, local_date)
  on conflict (account_id, usage_date) do nothing;
  select * into u from account_daily_usage where account_id = a.id and usage_date = local_date for update;

  if u.total_actions >= s.daily_action_limit then
    limit_hit := 'daily_action_limit';
  elsif j.action = 'connection_request' and u.invites >= s.daily_invite_limit then
    limit_hit := 'daily_invite_limit';
  elsif j.action in ('message', 'manual_message') and u.messages >= s.daily_message_limit then
    limit_hit := 'daily_message_limit';
  elsif j.action = 'inmail' and u.inmails >= s.daily_inmail_limit then
    limit_hit := 'daily_inmail_limit';
  elsif j.action = 'profile_visit' and u.profile_visits >= s.daily_profile_visit_limit then
    limit_hit := 'daily_profile_visit_limit';
  end if;

  if limit_hit is not null then
    if is_manual then
      update sending_jobs set status = 'failed', last_error = limit_hit, completed_at = p_now where id = j.id;
      return jsonb_build_object('ok', false, 'reason', limit_hit, 'final', true);
    end if;
    next_day := engine_next_window(s.timezone, s.working_days, s.window_start, s.window_end,
                                   ((local_date + 1)::timestamp) at time zone s.timezone);
    update sending_jobs set scheduled_at = coalesce(next_day, p_now + interval '1 day'), defer_reason = limit_hit where id = j.id;
    return jsonb_build_object('ok', false, 'reason', limit_hit, 'retry_at', next_day);
  end if;

  update account_daily_usage set
    invites = invites + (j.action = 'connection_request')::int,
    messages = messages + (j.action in ('message', 'manual_message'))::int,
    inmails = inmails + (j.action = 'inmail')::int,
    profile_visits = profile_visits + (j.action = 'profile_visit')::int,
    total_actions = total_actions + 1,
    updated_at = p_now
  where account_id = a.id and usage_date = local_date;

  if not is_manual then
    gap := s.min_interval_seconds + floor(random() * (s.max_interval_seconds - s.min_interval_seconds + 1))::int;
    new_burst := a.burst_count + 1;
    if s.cooldown_after_actions > 0 and new_burst >= s.cooldown_after_actions then
      gap := gap + s.cooldown_minutes * 60;
      new_burst := 0;
    end if;
    update linkedin_accounts
       set next_action_at = p_now + make_interval(secs => gap), burst_count = new_burst, last_action_at = p_now
     where id = a.id;
  else
    update linkedin_accounts set last_action_at = p_now where id = a.id;
  end if;

  update sending_jobs
     set status = 'executing', claimed_at = p_now, attempts = attempts + 1, defer_reason = null
   where id = j.id;

  return jsonb_build_object('ok', true, 'job_id', j.id, 'usage_date', local_date);
end $$;

-- Jobs stuck in 'executing' (worker died mid-request) have an UNKNOWN outcome.
-- They must be reconciled, never blindly retried.
create or replace function public.engine_mark_stale_jobs(p_older_than interval default interval '5 minutes')
returns int language sql security definer set search_path = public as $$
  with s as (
    update sending_jobs set status = 'unknown', last_error = coalesce(last_error, 'worker_timeout')
     where status = 'executing' and claimed_at < now() - p_older_than
    returning 1
  ) select count(*)::int from s
$$;

-- Cancels pending jobs for an account and/or campaign (disconnect, pause,
-- sender removal). Affected prospects get next_action_at = now() so that, once
-- the account/campaign is eligible again, the scheduler revives the SAME job
-- (same idempotency key, same stored message) instead of generating a new one.
create or replace function public.engine_cancel_jobs(p_account_id uuid, p_campaign_id uuid, p_reason text)
returns int language plpgsql security definer set search_path = public as $$
declare n int;
begin
  if p_account_id is null and p_campaign_id is null then
    raise exception 'account or campaign required';
  end if;
  with c as (
    update sending_jobs set status = 'cancelled', last_error = p_reason, completed_at = now()
     where status = 'scheduled'
       and action <> 'manual_message'
       and (p_account_id is null or account_id = p_account_id)
       and (p_campaign_id is null or campaign_id = p_campaign_id)
    returning campaign_prospect_id
  ), r as (
    update campaign_prospects cp set next_action_at = now()
      from c where cp.id = c.campaign_prospect_id and cp.status in ('pending', 'in_progress')
    returning 1
  )
  select count(*) into n from c;
  return n;
end $$;

create or replace function public.engine_cancel_account_jobs(p_account_id uuid, p_reason text)
returns int language sql security definer set search_path = public as $$
  select public.engine_cancel_jobs(p_account_id, null, p_reason)
$$;

-- Engine functions are callable only by the service role (server-side workers).
revoke execute on function public.engine_claim_job(uuid, timestamptz) from public, anon, authenticated;
revoke execute on function public.engine_mark_stale_jobs(interval) from public, anon, authenticated;
revoke execute on function public.engine_cancel_account_jobs(uuid, text) from public, anon, authenticated;
revoke execute on function public.engine_cancel_jobs(uuid, uuid, text) from public, anon, authenticated;
grant execute on function public.engine_cancel_jobs(uuid, uuid, text) to service_role;
revoke execute on function public.check_rate_limit(text, int, int) from public, anon, authenticated;
grant execute on function public.engine_claim_job(uuid, timestamptz) to service_role;
grant execute on function public.engine_mark_stale_jobs(interval) to service_role;
grant execute on function public.engine_cancel_account_jobs(uuid, text) to service_role;
grant execute on function public.check_rate_limit(text, int, int) to service_role;
