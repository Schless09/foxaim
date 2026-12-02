-- =============================================================================
-- Foxaim: email steps, campaign triggers, AI reply classification, AI drafts.
-- Migrations 20261201000008 .. 20261201000011, combined for the Supabase SQL editor.
--
-- 1. Check first (run on its own). If this returns any rows, some of these
--    migrations are already applied: don't run this script, tell the team.
--
--      select version from supabase_migrations.schema_migrations
--       where version between '20261201000008' and '20261201000011';
--
-- 2. Paste this whole file into SQL Editor and click Run. It runs as one
--    transaction (all or nothing) and records the four migrations as applied,
--    so `npm run db:push:prod` won't try to run them again.
-- =============================================================================

begin;

-- =============================================================================
-- Migration 20261201000008_email_accounts
-- =============================================================================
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

-- =============================================================================
-- Migration 20261201000009_campaign_triggers
-- =============================================================================
-- =============================================================================
-- Campaign triggers: events that decide what a prospect does next.
--
--   on_accept          continue -> the sequence goes on (steps after the
--                                  invitation wait for acceptance; default)
--                      branch   -> acceptance stops the main sequence and starts
--                                  the "accepted" steps (e.g. an email right away)
--   on_not_accepted    stop     -> the sequence ends after invite_timeout_days (default)
--                      branch   -> the "not accepted" steps run instead
--   on_linkedin_reply  stop | continue | branch  (branch -> "linkedin_reply" steps)
--   on_email_reply     stop | continue | branch  (branch -> "email_reply" steps)
--
-- Steps belong to a track (the main sequence or one trigger's steps). A
-- prospect is on exactly one track; current_step indexes that track's steps.
-- =============================================================================

alter table public.campaigns
  add column on_accept text not null default 'continue' check (on_accept in ('continue', 'branch')),
  add column on_not_accepted text not null default 'stop' check (on_not_accepted in ('stop', 'branch')),
  add column invite_timeout_days int not null default 30 check (invite_timeout_days between 1 and 90),
  add column on_linkedin_reply text not null default 'stop' check (on_linkedin_reply in ('stop', 'continue', 'branch')),
  add column on_email_reply text not null default 'stop' check (on_email_reply in ('stop', 'continue', 'branch'));

update public.campaigns
   set on_linkedin_reply = case when stop_on_reply then 'stop' else 'continue' end,
       on_email_reply = case when stop_on_reply then 'stop' else 'continue' end;

alter table public.campaign_steps
  add column track text not null default 'main'
    check (track in ('main', 'accepted', 'not_accepted', 'linkedin_reply', 'email_reply'));
create index campaign_steps_track_idx on public.campaign_steps (campaign_id, track, position);

alter table public.campaign_prospects
  add column track text not null default 'main'
    check (track in ('main', 'accepted', 'not_accepted', 'linkedin_reply', 'email_reply')),
  add column track_started_at timestamptz,
  add column replied_via text check (replied_via in ('linkedin', 'email'));
create index campaign_prospects_invite_timeout_idx on public.campaign_prospects (campaign_id, connection_status, invited_at) where connection_status = 'pending';

-- =============================================================================
-- Migration 20261201000010_reply_intents
-- =============================================================================
-- =============================================================================
-- Reply classification (AI) and intent routing.
--
-- Every prospect reply (LinkedIn or email) is classified once into an intent
-- (interested, question, not_now, referral, not_interested, out_of_office,
-- unsubscribe, other). Campaigns route intents in reply_routes:
--   {"interested": "branch", "not_now": "branch", "out_of_office": "snooze", ...}
-- Missing keys use the channel's reply trigger (on_linkedin_reply / on_email_reply).
-- An unsubscribe always stops every campaign and marks the prospect do-not-contact.
-- =============================================================================

create table public.reply_classifications (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  prospect_id uuid,
  conversation_id uuid,
  channel text not null check (channel in ('linkedin', 'email')),
  source_ref text,                     -- Unipile message or email id (dedupe)
  intent text not null check (intent in ('interested', 'question', 'not_now', 'referral', 'not_interested', 'out_of_office', 'unsubscribe', 'other')),
  confidence numeric(3, 2) check (confidence between 0 and 1),
  summary text,
  follow_up_on date,                   -- not_now / out_of_office: the date they mention
  referral jsonb,                      -- {name, email, linkedin_url, title}
  model text not null,                 -- model that produced it ("mock" in dev)
  routed jsonb not null default '[]'::jsonb,  -- [{campaign_prospect_id, action}]
  created_at timestamptz not null default now(),
  foreign key (workspace_id, prospect_id) references public.prospects (workspace_id, id) on delete cascade,
  foreign key (workspace_id, conversation_id) references public.conversations (workspace_id, id) on delete set null (conversation_id)
);
-- NULL source refs never collide (NULLs are distinct), so this also works as an upsert target.
create unique index reply_classifications_source_uniq on public.reply_classifications (workspace_id, channel, source_ref);
create index reply_classifications_prospect_idx on public.reply_classifications (prospect_id, created_at desc);

alter table public.reply_classifications enable row level security;
create policy reply_classifications_select on public.reply_classifications for select to authenticated
  using (public.has_workspace_role(workspace_id, 'viewer'));
revoke all on public.reply_classifications from anon;
grant select on public.reply_classifications to authenticated;
grant all on public.reply_classifications to service_role;

alter table public.campaigns
  add column reply_routes jsonb not null default '{}'::jsonb check (jsonb_typeof(reply_routes) = 'object');

-- Intent follow-up steps are tracks too.
alter table public.campaign_steps drop constraint if exists campaign_steps_track_check;
alter table public.campaign_steps add constraint campaign_steps_track_check check (track in (
  'main', 'accepted', 'not_accepted', 'linkedin_reply', 'email_reply',
  'intent_interested', 'intent_question', 'intent_not_now', 'intent_referral', 'intent_not_interested'));
alter table public.campaign_prospects drop constraint if exists campaign_prospects_track_check;
alter table public.campaign_prospects add constraint campaign_prospects_track_check check (track in (
  'main', 'accepted', 'not_accepted', 'linkedin_reply', 'email_reply',
  'intent_interested', 'intent_question', 'intent_not_now', 'intent_referral', 'intent_not_interested'));

alter table public.campaign_prospects add column reply_intent text;
alter table public.conversations add column last_reply_intent text;

-- Do not contact: set by an unsubscribe reply (or manually). The engine never sends to these prospects.
alter table public.prospects
  add column do_not_contact boolean not null default false,
  add column do_not_contact_at timestamptz,
  add column do_not_contact_reason text;

alter table public.inbox_events drop constraint if exists inbox_events_kind_check;
alter table public.inbox_events add constraint inbox_events_kind_check
  check (kind in ('new_connection', 'invitation_sent', 'campaign_assigned', 'note', 'email_sent', 'email_received', 'email_bounced', 'reply_classified'));

-- =============================================================================
-- Migration 20261201000011_ai_drafts
-- =============================================================================
-- =============================================================================
-- AI-drafted messages (OpenAI).
--
-- Two sources:
--   step   a campaign step with ai_mode = 'review': the AI writes the message from
--          the step's instructions and the conversation so far, and a pending
--          draft always waits for a person's approval (nothing AI-written is sent
--          without review).
--   reply  a prospect replied (interested / question): a suggested answer waits
--          in the Unibox and on the Drafts page.
-- Approved drafts become ordinary sending_jobs, so the safety gate, limits and
-- audit trail apply exactly as for any other message.
-- =============================================================================

alter table public.campaign_steps
  add column ai_mode text check (ai_mode = 'review');

create table public.ai_drafts (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  source text not null check (source in ('step', 'reply')),
  channel text not null check (channel in ('linkedin', 'email')),
  action public.job_action not null,                 -- message | inmail | email | manual_message
  account_id uuid not null,                          -- LinkedIn sender (relationship owner)
  email_account_id uuid,
  conversation_id uuid,
  prospect_id uuid not null,
  campaign_id uuid,
  campaign_prospect_id uuid,
  step_id uuid,
  reply_classification_id uuid references public.reply_classifications (id) on delete set null,
  subject text,
  body text not null check (char_length(body) <= 8000),
  ai_subject text,                                   -- as generated, kept for audit when edited
  ai_body text not null,
  review_reason text,                                -- why the AI asked for a human (auto mode)
  model text not null,
  status text not null default 'pending' check (status in ('pending', 'approved', 'sent', 'discarded', 'superseded', 'failed')),
  job_id uuid references public.sending_jobs (id) on delete set null,
  decided_by uuid references auth.users (id) on delete set null,
  decided_at timestamptz,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, account_id) references public.linkedin_accounts (workspace_id, id) on delete cascade,
  foreign key (workspace_id, email_account_id) references public.email_accounts (workspace_id, id) on delete set null (email_account_id),
  foreign key (workspace_id, conversation_id) references public.conversations (workspace_id, id) on delete set null (conversation_id),
  foreign key (workspace_id, prospect_id) references public.prospects (workspace_id, id) on delete cascade,
  foreign key (workspace_id, campaign_id) references public.campaigns (workspace_id, id) on delete cascade,
  foreign key (workspace_id, campaign_prospect_id) references public.campaign_prospects (workspace_id, id) on delete cascade
);
-- One live draft per campaign step per prospect; one per replied conversation.
create unique index ai_drafts_step_pending_uniq on public.ai_drafts (campaign_prospect_id, step_id) where status = 'pending' and source = 'step';
create unique index ai_drafts_reply_pending_uniq on public.ai_drafts (conversation_id) where status = 'pending' and source = 'reply';
create index ai_drafts_ws_pending_idx on public.ai_drafts (workspace_id, created_at desc) where status = 'pending';
create index ai_drafts_conv_idx on public.ai_drafts (conversation_id, created_at desc);
create trigger ai_drafts_updated_at before update on public.ai_drafts
  for each row execute function public.set_updated_at();

-- Read for workspace members; every change goes through server actions (role-checked) or the engine.
alter table public.ai_drafts enable row level security;
create policy ai_drafts_select on public.ai_drafts for select to authenticated
  using (public.has_workspace_role(workspace_id, 'viewer'));
revoke all on public.ai_drafts from anon;
grant select on public.ai_drafts to authenticated;
grant all on public.ai_drafts to service_role;

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    alter publication supabase_realtime add table public.ai_drafts;
  end if;
end $$;

-- Context the AI writes from (besides the step instructions and the conversation):
--   workspace knowledge: company, offer, FAQs, links, tone. Shared by every draft in the workspace.
--   campaign context: what this campaign is about, e.g. the role being recruited
--   for (a pasted job description), the angle and the call to action.
alter table public.workspace_settings
  add column ai_knowledge text not null default '' check (char_length(ai_knowledge) <= 20000),
  add column ai_knowledge_updated_at timestamptz,
  add column ai_knowledge_updated_by uuid references auth.users (id) on delete set null;
alter table public.campaigns
  add column ai_brief text not null default '' check (char_length(ai_brief) <= 20000);

-- =============================================================================
-- Record the migrations as applied (keeps the Supabase CLI's history in sync).
-- =============================================================================
do $$
begin
  if to_regclass('supabase_migrations.schema_migrations') is not null then
    insert into supabase_migrations.schema_migrations (version, name) values
      ('20261201000008', 'email_accounts'),
      ('20261201000009', 'campaign_triggers'),
      ('20261201000010', 'reply_intents'),
      ('20261201000011', 'ai_drafts')
    on conflict (version) do nothing;
  end if;
end $$;

commit;
