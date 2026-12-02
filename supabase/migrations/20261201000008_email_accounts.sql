-- =============================================================================
-- Email sending via Unipile (Google, Outlook or IMAP mailboxes).
--
-- An email account is connected with the same Hosted Auth flow as LinkedIn and
-- belongs to exactly one workspace. Campaigns pick one email account to send
-- their "email" steps from. Email jobs still live in sending_jobs (account_id
-- stays the prospect's LinkedIn sender, so the relationship and the Unibox
-- timeline stay attached to it), but they are claimed by their own safety gate,
-- engine_claim_email_job, which locks the EMAIL account and enforces its own
-- daily ceiling and pacing. They never touch LinkedIn quotas.
-- =============================================================================

alter type public.step_action add value if not exists 'email';
alter type public.job_action add value if not exists 'email';

create table public.email_accounts (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  unipile_account_id text not null unique,
  provider text not null,                      -- google | outlook | imap
  email_address text,
  display_name text,
  status public.account_status not null default 'pending',
  status_reason text,
  status_changed_at timestamptz,
  is_paused boolean not null default false,
  paused_reason text,
  paused_at timestamptz,
  -- Application-level safeguards for this mailbox.
  daily_email_limit int not null default 50 check (daily_email_limit between 0 and 500),
  min_interval_seconds int not null default 90 check (min_interval_seconds >= 30),
  max_interval_seconds int not null default 300,
  timezone text not null default 'UTC',
  -- pacing / health state owned by the engine
  next_action_at timestamptz,
  last_action_at timestamptz,
  last_success_at timestamptz,
  last_error text,
  last_error_at timestamptz,
  connected_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  unique (workspace_id, id),
  check (max_interval_seconds >= min_interval_seconds)
);
create index email_accounts_ws_idx on public.email_accounts (workspace_id) where deleted_at is null;
create trigger email_accounts_updated_at before update on public.email_accounts
  for each row execute function public.set_updated_at();

create table public.email_daily_usage (
  email_account_id uuid not null,
  workspace_id uuid not null,
  usage_date date not null,                -- in the email account's timezone
  emails int not null default 0,
  updated_at timestamptz not null default now(),
  primary key (email_account_id, usage_date),
  foreign key (workspace_id, email_account_id) references public.email_accounts (workspace_id, id) on delete cascade
);

-- Hosted Auth sessions now serve both channels.
alter table public.unipile_auth_sessions
  add column channel text not null default 'linkedin' check (channel in ('linkedin', 'email')),
  add column target_email_account_id uuid references public.email_accounts (id) on delete cascade;

-- Which mailbox a campaign's email steps are sent from.
alter table public.campaigns
  add column email_account_id uuid,
  add constraint campaigns_email_account_fk foreign key (workspace_id, email_account_id)
    references public.email_accounts (workspace_id, id) on delete set null (email_account_id);

alter table public.sending_jobs
  add column email_account_id uuid,
  add column target_email text,
  add constraint sending_jobs_email_account_fk foreign key (workspace_id, email_account_id)
    references public.email_accounts (workspace_id, id) on delete set null (email_account_id);
create index sending_jobs_email_account_idx on public.sending_jobs (email_account_id, status) where email_account_id is not null;

alter table public.sending_logs
  add column email_account_id uuid references public.email_accounts (id) on delete set null;
create index sending_logs_email_account_idx on public.sending_logs (email_account_id, created_at desc) where email_account_id is not null;

-- Email activity appears in the prospect's Unibox timeline.
alter table public.inbox_events drop constraint if exists inbox_events_kind_check;
alter table public.inbox_events add constraint inbox_events_kind_check
  check (kind in ('new_connection', 'invitation_sent', 'campaign_assigned', 'note', 'email_sent', 'email_received', 'email_bounced'));

-- RLS -----------------------------------------------------------------------------
alter table public.email_accounts enable row level security;
alter table public.email_daily_usage enable row level security;

-- Created only by the verified hosted-auth flow (service role); managers edit limits/pause.
create policy email_accounts_select on public.email_accounts for select to authenticated
  using (public.has_workspace_role(workspace_id, 'viewer'));
create policy email_accounts_update on public.email_accounts for update to authenticated
  using (public.has_workspace_role(workspace_id, 'manager')) with check (public.has_workspace_role(workspace_id, 'manager'));
create policy email_daily_usage_select on public.email_daily_usage for select to authenticated
  using (public.has_workspace_role(workspace_id, 'viewer'));

revoke all on public.email_accounts, public.email_daily_usage from anon;
grant select, insert, update, delete on public.email_accounts, public.email_daily_usage to authenticated;
grant all on public.email_accounts, public.email_daily_usage to service_role;

-- =============================================================================
-- Safety gate for email jobs. Same contract as engine_claim_job:
--   * locks the job (SKIP LOCKED) and the email account row
--   * checks emergency stop, mailbox health/pause, the campaign's sending window,
--     per-mailbox pacing and the daily email ceiling (shared by all campaigns)
--   * on success consumes quota and moves the job to 'executing'
-- =============================================================================
create or replace function public.engine_claim_email_job(p_job_id uuid, p_now timestamptz default now())
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  j sending_jobs%rowtype;
  e email_accounts%rowtype;
  w workspace_settings%rowtype;
  c campaigns%rowtype;
  win timestamptz;
  local_date date;
  used int;
  next_day timestamptz;
  gap int;
begin
  select * into j from sending_jobs where id = p_job_id for update skip locked;
  if not found then
    return jsonb_build_object('ok', false, 'reason', 'locked_or_missing');
  end if;
  if j.status <> 'scheduled' then
    return jsonb_build_object('ok', false, 'reason', 'not_scheduled', 'status', j.status);
  end if;
  if j.action::text <> 'email' or j.email_account_id is null then
    update sending_jobs set status = 'cancelled', last_error = 'no_email_account', completed_at = p_now where id = j.id;
    return jsonb_build_object('ok', false, 'reason', 'no_email_account', 'final', true);
  end if;

  select * into e from email_accounts where id = j.email_account_id for update;
  select * into w from workspace_settings where workspace_id = j.workspace_id;

  if e.id is null or e.workspace_id <> j.workspace_id then
    update sending_jobs set status = 'cancelled', last_error = 'tenant_mismatch', completed_at = p_now where id = j.id;
    return jsonb_build_object('ok', false, 'reason', 'tenant_mismatch', 'final', true);
  end if;

  if coalesce(w.emergency_stop, false) then
    update sending_jobs set scheduled_at = p_now + interval '30 minutes', defer_reason = 'emergency_stop' where id = j.id;
    return jsonb_build_object('ok', false, 'reason', 'emergency_stop');
  end if;

  if e.deleted_at is not null or e.status = 'removed' then
    update sending_jobs set status = 'cancelled', last_error = 'email_account_removed', completed_at = p_now where id = j.id;
    return jsonb_build_object('ok', false, 'reason', 'email_account_removed', 'final', true);
  end if;

  if e.is_paused or e.status <> 'running' then
    update sending_jobs set scheduled_at = p_now + interval '30 minutes', defer_reason = 'email_account_unavailable' where id = j.id;
    return jsonb_build_object('ok', false, 'reason', 'email_account_unavailable');
  end if;

  -- Emails go out inside the campaign's sending window.
  if j.campaign_id is not null then
    select * into c from campaigns where id = j.campaign_id;
    if c.id is not null then
      win := engine_next_window(c.timezone, c.working_days, c.window_start, c.window_end, p_now);
      if win is null then
        update sending_jobs set scheduled_at = p_now + interval '1 day', defer_reason = 'no_working_days' where id = j.id;
        return jsonb_build_object('ok', false, 'reason', 'no_working_days');
      end if;
      if win > p_now then
        update sending_jobs set scheduled_at = win, defer_reason = 'outside_working_hours' where id = j.id;
        return jsonb_build_object('ok', false, 'reason', 'outside_working_hours', 'retry_at', win);
      end if;
    end if;
  end if;

  if e.next_action_at is not null and e.next_action_at > p_now then
    update sending_jobs set scheduled_at = e.next_action_at, defer_reason = 'pacing' where id = j.id;
    return jsonb_build_object('ok', false, 'reason', 'pacing', 'retry_at', e.next_action_at);
  end if;

  local_date := (p_now at time zone e.timezone)::date;
  insert into email_daily_usage (email_account_id, workspace_id, usage_date)
  values (e.id, e.workspace_id, local_date)
  on conflict (email_account_id, usage_date) do nothing;
  select emails into used from email_daily_usage where email_account_id = e.id and usage_date = local_date for update;

  if used >= e.daily_email_limit then
    next_day := ((local_date + 1)::timestamp) at time zone e.timezone;
    update sending_jobs set scheduled_at = next_day, defer_reason = 'daily_email_limit' where id = j.id;
    return jsonb_build_object('ok', false, 'reason', 'daily_email_limit', 'retry_at', next_day);
  end if;

  update email_daily_usage set emails = emails + 1, updated_at = p_now
   where email_account_id = e.id and usage_date = local_date;

  gap := e.min_interval_seconds + floor(random() * (e.max_interval_seconds - e.min_interval_seconds + 1))::int;
  update email_accounts set next_action_at = p_now + make_interval(secs => gap), last_action_at = p_now where id = e.id;

  update sending_jobs
     set status = 'executing', claimed_at = p_now, attempts = attempts + 1, defer_reason = null
   where id = j.id;

  return jsonb_build_object('ok', true, 'job_id', j.id, 'usage_date', local_date);
end $$;

revoke execute on function public.engine_claim_email_job(uuid, timestamptz) from public, anon, authenticated;
grant execute on function public.engine_claim_email_job(uuid, timestamptz) to service_role;
