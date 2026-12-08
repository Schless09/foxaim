-- =============================================================================
-- Instantly email threads in the Unibox, quick-reply templates, per-workspace
-- Slack channels and Ashby logging.
--
-- 1. Routing. Instantly API keys live in environment variables (any name
--    INSTANTLY*_API_KEY). A route maps one mailbox of that Instantly workspace
--    (or, with mailbox null, every mailbox no other route claims) to a foxaim
--    workspace. Replies arrive by webhook and land in the routed workspace.
--
-- 2. Conversations gain a channel. LinkedIn conversations are unchanged;
--    'instantly' conversations are email threads: no LinkedIn account, a
--    mailbox, a thread id and the lead's address instead.
--
-- 3. A conversation holds one working draft (AI, template, soft reject or
--    typed in Slack), shared by the Unibox and the Slack message.
--
-- Idempotent: safe to run more than once.
-- =============================================================================

-- Routing --------------------------------------------------------------------------
create table if not exists public.instantly_routes (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  key_env text not null check (key_env ~ '^INSTANTLY[A-Z0-9_]*_API_KEY$'),
  org_id text not null check (char_length(org_id) between 1 and 100),   -- Instantly workspace id
  mailbox text check (mailbox is null or (mailbox = lower(mailbox) and position('@' in mailbox) > 1)),
  created_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  unique (workspace_id, id)
);
-- One owner per mailbox, and one catch-all per Instantly workspace.
create unique index if not exists instantly_routes_mailbox_uniq on public.instantly_routes (org_id, mailbox) where mailbox is not null;
create unique index if not exists instantly_routes_catchall_uniq on public.instantly_routes (org_id) where mailbox is null;
create index if not exists instantly_routes_ws_idx on public.instantly_routes (workspace_id);

-- Instantly campaigns (created on their first reply; context and reply settings are edited in the app)
create table if not exists public.external_campaigns (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  provider text not null default 'instantly' check (provider in ('instantly')),
  external_id text not null check (char_length(external_id) between 1 and 100),
  name text not null default '' check (char_length(name) <= 300),
  audience public.campaign_audience,
  ai_brief text not null default '' check (char_length(ai_brief) <= 20000),
  reply_template_id uuid,
  job_link text check (job_link is null or char_length(job_link) <= 500),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, provider, external_id)
);
drop trigger if exists external_campaigns_updated_at on public.external_campaigns;
create trigger external_campaigns_updated_at before update on public.external_campaigns
  for each row execute function public.set_updated_at();

-- Webhook deliveries, stored before processing (retried by the sync cron).
create table if not exists public.instantly_events (
  id uuid primary key default gen_random_uuid(),
  org_id text,
  event_type text not null,
  idempotency_key text not null unique,
  payload jsonb not null,
  status text not null default 'pending' check (status in ('pending', 'processed', 'ignored', 'failed')),
  attempts int not null default 0,
  last_error text,
  workspace_id uuid references public.workspaces (id) on delete set null,
  created_at timestamptz not null default now(),
  processed_at timestamptz
);
create index if not exists instantly_events_pending_idx on public.instantly_events (created_at) where status = 'pending';

-- Templates usable as one-click replies --------------------------------------------
alter table public.templates
  add column if not exists reply_use text check (reply_use in ('reply', 'soft_reject'));

-- A campaign's default quick reply and the job link templates can use as {{job_link}}.
alter table public.campaigns
  add column if not exists reply_template_id uuid,
  add column if not exists job_link text check (job_link is null or char_length(job_link) <= 500);

-- Conversations: email threads --------------------------------------------------------
alter table public.conversations
  add column if not exists channel text not null default 'linkedin',
  add column if not exists instantly_key_env text,
  add column if not exists instantly_org_id text,
  add column if not exists mailbox text,
  add column if not exists thread_id text,
  add column if not exists lead_email text,
  add column if not exists subject text,
  add column if not exists reply_to_email_id text,
  add column if not exists external_campaign_id uuid,
  add column if not exists external_campaign_name text,
  -- The working draft, shared by the Unibox composer and Slack.
  add column if not exists draft_body text check (draft_body is null or char_length(draft_body) <= 8000),
  add column if not exists draft_subject text,
  add column if not exists draft_source text check (draft_source in ('ai', 'template', 'soft_reject', 'manual')),
  add column if not exists draft_template_id uuid,
  add column if not exists draft_updated_at timestamptz,
  -- The Slack alert for this conversation, updated in place.
  add column if not exists slack_channel text,
  add column if not exists slack_ts text,
  add column if not exists replied_at timestamptz;

alter table public.conversations alter column account_id drop not null;
alter table public.conversations alter column attendee_provider_id drop not null;

do $$ begin
  alter table public.conversations add constraint conversations_channel_chk check (
    (channel = 'linkedin' and account_id is not null and attendee_provider_id is not null)
    or (channel = 'instantly' and instantly_org_id is not null and thread_id is not null and mailbox is not null and lead_email is not null and instantly_key_env ~ '^INSTANTLY[A-Z0-9_]*_API_KEY$')
  );
exception when duplicate_object then null; end $$;

do $$ begin
  alter table public.conversations add constraint conversations_external_campaign_fk
    foreign key (workspace_id, external_campaign_id) references public.external_campaigns (workspace_id, id) on delete set null (external_campaign_id);
exception when duplicate_object then null; end $$;

create unique index if not exists conversations_instantly_thread_uniq on public.conversations (instantly_org_id, thread_id) where channel = 'instantly';
create index if not exists conversations_ws_channel_idx on public.conversations (workspace_id, channel, last_activity_at desc);

-- Messages of email threads: no LinkedIn account; Instantly email id, subject and sender.
alter table public.messages alter column account_id drop not null;
alter table public.messages
  add column if not exists external_id text,
  add column if not exists subject text,
  add column if not exists sender_label text;
create unique index if not exists messages_external_uniq on public.messages (conversation_id, external_id);

-- Timeline: a meeting booked from an Instantly campaign, and a soft reject / acknowledge note.
alter table public.inbox_events drop constraint if exists inbox_events_kind_check;
alter table public.inbox_events add constraint inbox_events_kind_check
  check (kind in ('new_connection', 'invitation_sent', 'campaign_assigned', 'note', 'email_sent', 'email_received', 'email_bounced', 'reply_classified', 'meeting_booked'));

-- Per-workspace settings ------------------------------------------------------------
alter table public.workspace_settings
  -- Slack channel for this workspace's reply alerts (falls back to SLACK_UNIBOX_CHANNEL).
  add column if not exists slack_channel text check (slack_channel is null or char_length(slack_channel) <= 80),
  -- Addresses copied on every Instantly reply sent from this workspace (comma separated).
  add column if not exists reply_cc text check (reply_cc is null or char_length(reply_cc) <= 500),
  -- Ashby: the environment variable holding the API key; replies are logged as candidate notes.
  add column if not exists ashby_key_env text check (ashby_key_env is null or ashby_key_env ~ '^[A-Z0-9_]*ASHBY_API_KEY$'),
  -- Dover (Procense): interested candidates are added to the campaign's Dover job.
  add column if not exists dover_key_env text check (dover_key_env is null or dover_key_env ~ '^[A-Z0-9_]*DOVER_API_KEY$');

-- Ashby notes already written (one per message), so retries never post twice.
create table if not exists public.ashby_reply_logs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  conversation_id uuid not null,
  event_key text not null,
  status text not null default 'pending' check (status in ('pending', 'logged', 'skipped', 'failed')),
  candidate_id text,
  note_id text,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (conversation_id, event_key),
  foreign key (workspace_id, conversation_id) references public.conversations (workspace_id, id) on delete cascade
);
drop trigger if exists ashby_reply_logs_updated_at on public.ashby_reply_logs;
create trigger ashby_reply_logs_updated_at before update on public.ashby_reply_logs
  for each row execute function public.set_updated_at();

-- Dover: one add per conversation (Dover's API can't add notes later). -------------
create table if not exists public.dover_candidate_syncs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  conversation_id uuid not null,
  job_id text,
  status text not null default 'pending' check (status in ('pending', 'added', 'skipped', 'failed')),
  trigger text not null default 'interested' check (trigger in ('interested', 'manual')),
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (conversation_id),
  foreign key (workspace_id, conversation_id) references public.conversations (workspace_id, id) on delete cascade
);
drop trigger if exists dover_candidate_syncs_updated_at on public.dover_candidate_syncs;
create trigger dover_candidate_syncs_updated_at before update on public.dover_candidate_syncs
  for each row execute function public.set_updated_at();
alter table public.dover_candidate_syncs enable row level security;
drop policy if exists dover_candidate_syncs_select on public.dover_candidate_syncs;
create policy dover_candidate_syncs_select on public.dover_candidate_syncs for select to authenticated
  using (workspace_id in (select public.workspace_ids_with_role('viewer'::public.workspace_role)));
revoke all on public.dover_candidate_syncs from anon, authenticated;
grant select on public.dover_candidate_syncs to authenticated;
grant all on public.dover_candidate_syncs to service_role;

-- RLS: read for workspace members; every change goes through server code. ----------
alter table public.instantly_routes enable row level security;
alter table public.external_campaigns enable row level security;
alter table public.instantly_events enable row level security;
alter table public.ashby_reply_logs enable row level security;

drop policy if exists instantly_routes_select on public.instantly_routes;
create policy instantly_routes_select on public.instantly_routes for select to authenticated
  using (workspace_id in (select public.workspace_ids_with_role('viewer'::public.workspace_role)));
drop policy if exists external_campaigns_select on public.external_campaigns;
create policy external_campaigns_select on public.external_campaigns for select to authenticated
  using (workspace_id in (select public.workspace_ids_with_role('viewer'::public.workspace_role)));
drop policy if exists ashby_reply_logs_select on public.ashby_reply_logs;
create policy ashby_reply_logs_select on public.ashby_reply_logs for select to authenticated
  using (workspace_id in (select public.workspace_ids_with_role('viewer'::public.workspace_role)));

revoke all on public.instantly_routes, public.external_campaigns, public.instantly_events, public.ashby_reply_logs from anon, authenticated;
grant select on public.instantly_routes, public.external_campaigns, public.ashby_reply_logs to authenticated;
grant all on public.instantly_routes, public.external_campaigns, public.instantly_events, public.ashby_reply_logs to service_role;
