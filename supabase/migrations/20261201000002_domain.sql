-- =============================================================================
-- Domain tables. Every workspace-owned table carries workspace_id and exposes
-- unique (workspace_id, id) so children can use COMPOSITE foreign keys. That
-- makes cross-tenant references impossible at the database level (e.g. a
-- campaign in workspace A can never point to a LinkedIn account in workspace B).
-- =============================================================================

-- LinkedIn accounts (via Unipile) ----------------------------------------------
-- Unipile v2 account statuses: running | errored | disconnected | degraded | partial
create type public.account_status as enum (
  'pending', 'running', 'errored', 'disconnected', 'degraded', 'partial', 'removed'
);

create table public.linkedin_accounts (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  -- An account belongs to exactly one workspace (global uniqueness).
  unipile_account_id text not null unique,
  display_name text,
  provider_id text,              -- LinkedIn system id (ACo...) of the connected member
  public_identifier text,
  profile_url text,
  avatar_url text,
  headline text,
  status public.account_status not null default 'pending',
  status_reason text,
  status_changed_at timestamptz,
  is_locked boolean not null default false,
  products jsonb not null default '{}'::jsonb,  -- {classic: running, sales_navigator: ...}
  can_send_inmail boolean not null default false,
  is_paused boolean not null default false,
  paused_reason text,
  paused_at timestamptz,
  -- pacing state owned by the sending engine
  next_action_at timestamptz,
  burst_count int not null default 0,
  last_action_at timestamptz,
  last_success_at timestamptz,
  last_error text,
  last_error_at timestamptz,
  -- sync state
  last_chat_sync_at timestamptz,
  last_relations_sync_at timestamptz,
  relations_bootstrapped boolean not null default false,
  connected_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  unique (workspace_id, id)
);
create index linkedin_accounts_ws_idx on public.linkedin_accounts (workspace_id) where deleted_at is null;
create trigger linkedin_accounts_updated_at before update on public.linkedin_accounts
  for each row execute function public.set_updated_at();

-- Application-level safeguards. These are NOT LinkedIn-approved thresholds.
create table public.account_settings (
  account_id uuid primary key,
  workspace_id uuid not null,
  daily_invite_limit int not null default 20 check (daily_invite_limit between 0 and 100),
  daily_message_limit int not null default 40 check (daily_message_limit between 0 and 150),
  daily_inmail_limit int not null default 10 check (daily_inmail_limit between 0 and 50),
  daily_profile_visit_limit int not null default 30 check (daily_profile_visit_limit between 0 and 100),
  daily_action_limit int not null default 80 check (daily_action_limit between 0 and 250),
  timezone text not null default 'UTC',
  working_days int[] not null default '{1,2,3,4,5}',      -- ISO weekday 1=Mon..7=Sun
  window_start time not null default '09:00',
  window_end time not null default '17:30',
  min_interval_seconds int not null default 240 check (min_interval_seconds >= 60),
  max_interval_seconds int not null default 720,
  cooldown_after_actions int not null default 12 check (cooldown_after_actions >= 0),
  cooldown_minutes int not null default 45 check (cooldown_minutes >= 0),
  updated_at timestamptz not null default now(),
  foreign key (workspace_id, account_id) references public.linkedin_accounts (workspace_id, id) on delete cascade,
  check (max_interval_seconds >= min_interval_seconds),
  check (window_end > window_start),
  check (working_days <@ '{1,2,3,4,5,6,7}'::int[])
);
create trigger account_settings_updated_at before update on public.account_settings
  for each row execute function public.set_updated_at();

create or replace function public.create_account_settings()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into account_settings (account_id, workspace_id, timezone)
  values (new.id, new.workspace_id,
          coalesce((select default_timezone from workspace_settings where workspace_id = new.workspace_id), 'UTC'))
  on conflict (account_id) do nothing;
  return new;
end $$;
create trigger linkedin_accounts_settings after insert on public.linkedin_accounts
  for each row execute function public.create_account_settings();

-- Pending hosted-auth sessions. `state` is sent to Unipile and comes back on the
-- redirect and account.add webhook. Only the server (service role) touches this.
create table public.unipile_auth_sessions (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  state_hash text not null unique,
  kind text not null check (kind in ('create', 'reconnect')),
  target_account_id uuid references public.linkedin_accounts (id) on delete cascade,
  unipile_account_id text,
  status text not null default 'pending' check (status in ('pending', 'completed', 'failed', 'expired')),
  error text,
  expires_at timestamptz not null,
  created_at timestamptz not null default now(),
  completed_at timestamptz
);

-- Known 1st-degree relations per account (used to detect *new* connections when
-- reconciling, because relation.new webhooks can be delayed up to 6h).
create table public.linkedin_relations (
  account_id uuid not null,
  workspace_id uuid not null,
  provider_id text not null,
  public_identifier text,
  first_seen_at timestamptz not null default now(),
  primary key (account_id, provider_id),
  foreign key (workspace_id, account_id) references public.linkedin_accounts (workspace_id, id) on delete cascade
);

-- Templates -----------------------------------------------------------------------
create type public.template_kind as enum ('connection_request', 'message', 'inmail', 'general');

create table public.template_folders (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  name text not null check (char_length(name) between 1 and 80),
  created_at timestamptz not null default now(),
  unique (workspace_id, id),
  unique (workspace_id, name)
);

create table public.templates (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  folder_id uuid,
  name text not null check (char_length(name) between 1 and 120),
  description text,
  kind public.template_kind not null default 'message',
  subject text,
  body text not null default '',
  -- additional bodies; when present one variation is picked per prospect
  variations text[] not null default '{}',
  tags text[] not null default '{}',
  created_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  unique (workspace_id, id),
  foreign key (workspace_id, folder_id) references public.template_folders (workspace_id, id) on delete set null (folder_id)
);
create index templates_ws_idx on public.templates (workspace_id) where deleted_at is null;
create trigger templates_updated_at before update on public.templates
  for each row execute function public.set_updated_at();

-- Prospects -------------------------------------------------------------------------
create table public.prospects (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  first_name text,
  last_name text,
  linkedin_url text not null,
  linkedin_url_normalized text not null,
  public_identifier text,
  provider_id text,               -- resolved LinkedIn system id (lazy, via Unipile)
  company text,
  job_title text,
  email text,
  avatar_url text,
  headline text,
  source text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  unique (workspace_id, id),
  unique (workspace_id, linkedin_url_normalized)
);
create index prospects_provider_idx on public.prospects (workspace_id, provider_id);
create index prospects_public_identifier_idx on public.prospects (workspace_id, public_identifier);
create trigger prospects_updated_at before update on public.prospects
  for each row execute function public.set_updated_at();

create table public.prospect_custom_fields (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  prospect_id uuid not null,
  key text not null check (key ~ '^[a-z0-9_]{1,64}$'),
  value text,
  unique (prospect_id, key),
  foreign key (workspace_id, prospect_id) references public.prospects (workspace_id, id) on delete cascade
);

create table public.tags (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  name text not null check (char_length(name) between 1 and 40),
  color text not null default 'gray',
  created_at timestamptz not null default now(),
  unique (workspace_id, id)
);
create unique index tags_name_uniq on public.tags (workspace_id, lower(name));

create table public.prospect_tags (
  workspace_id uuid not null,
  prospect_id uuid not null,
  tag_id uuid not null,
  created_at timestamptz not null default now(),
  primary key (prospect_id, tag_id),
  foreign key (workspace_id, prospect_id) references public.prospects (workspace_id, id) on delete cascade,
  foreign key (workspace_id, tag_id) references public.tags (workspace_id, id) on delete cascade
);

-- Campaigns -------------------------------------------------------------------------
create type public.campaign_status as enum ('draft', 'active', 'paused', 'completed', 'archived');
create type public.step_action as enum ('connection_request', 'message', 'profile_visit', 'inmail');
create type public.cp_status as enum (
  'pending', 'in_progress', 'waiting_connection', 'completed', 'replied', 'failed', 'skipped', 'paused', 'unassigned'
);
create type public.connection_state as enum ('unknown', 'not_connected', 'pending', 'connected');

create table public.campaigns (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  name text not null check (char_length(name) between 1 and 120),
  description text,
  status public.campaign_status not null default 'draft',
  start_at timestamptz,
  end_at timestamptz,
  assignment_mode text not null default 'round_robin' check (assignment_mode in ('round_robin', 'manual')),
  timezone text not null default 'UTC',
  working_days int[] not null default '{1,2,3,4,5}',
  window_start time not null default '09:00',
  window_end time not null default '17:30',
  stop_on_reply boolean not null default true,
  -- what to do when a personalization variable is empty: skip the prospect, or use fallbacks
  missing_variable_policy text not null default 'skip' check (missing_variable_policy in ('skip', 'fallback')),
  variable_fallbacks jsonb not null default '{}'::jsonb,
  created_by uuid references auth.users (id) on delete set null,
  launched_at timestamptz,
  completed_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz,
  unique (workspace_id, id),
  check (end_at is null or start_at is null or end_at > start_at),
  check (window_end > window_start)
);
create index campaigns_ws_status_idx on public.campaigns (workspace_id, status) where deleted_at is null;
create trigger campaigns_updated_at before update on public.campaigns
  for each row execute function public.set_updated_at();

create table public.campaign_senders (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  campaign_id uuid not null,
  account_id uuid not null,
  is_paused boolean not null default false,
  created_at timestamptz not null default now(),
  unique (campaign_id, account_id),
  foreign key (workspace_id, campaign_id) references public.campaigns (workspace_id, id) on delete cascade,
  foreign key (workspace_id, account_id) references public.linkedin_accounts (workspace_id, id) on delete cascade
);
create index campaign_senders_account_idx on public.campaign_senders (account_id);

create table public.campaign_steps (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  campaign_id uuid not null,
  position int not null check (position >= 0),
  action public.step_action not null,
  delay_minutes int not null default 0 check (delay_minutes between 0 and 525600),
  template_id uuid,
  subject text,
  body text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, id),
  unique (campaign_id, position) deferrable initially deferred,
  foreign key (workspace_id, campaign_id) references public.campaigns (workspace_id, id) on delete cascade,
  foreign key (workspace_id, template_id) references public.templates (workspace_id, id) on delete set null (template_id)
);
create trigger campaign_steps_updated_at before update on public.campaign_steps
  for each row execute function public.set_updated_at();

create table public.campaign_prospects (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  campaign_id uuid not null,
  prospect_id uuid not null,
  assigned_account_id uuid,
  status public.cp_status not null default 'pending',
  current_step int not null default 0,
  next_action_at timestamptz,
  connection_status public.connection_state not null default 'unknown',
  invited_at timestamptz,
  connected_at timestamptz,
  replied_at timestamptz,
  completed_at timestamptz,
  last_error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, id),
  unique (campaign_id, prospect_id),           -- no duplicate prospects per campaign
  foreign key (workspace_id, campaign_id) references public.campaigns (workspace_id, id) on delete cascade,
  foreign key (workspace_id, prospect_id) references public.prospects (workspace_id, id) on delete cascade,
  foreign key (workspace_id, assigned_account_id) references public.linkedin_accounts (workspace_id, id) on delete set null (assigned_account_id)
);
create index campaign_prospects_due_idx on public.campaign_prospects (campaign_id, status, next_action_at);
create index campaign_prospects_account_idx on public.campaign_prospects (assigned_account_id, status);
create index campaign_prospects_prospect_idx on public.campaign_prospects (prospect_id);
create trigger campaign_prospects_updated_at before update on public.campaign_prospects
  for each row execute function public.set_updated_at();

-- Inbox --------------------------------------------------------------------------------
create type public.conversation_status as enum ('open', 'needs_reply', 'archived');

create table public.conversations (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  account_id uuid not null,
  unipile_chat_id text,
  attendee_provider_id text not null,
  attendee_name text,
  attendee_avatar_url text,
  attendee_profile_url text,
  attendee_headline text,
  prospect_id uuid,
  campaign_id uuid,
  status public.conversation_status not null default 'open',
  unread_count int not null default 0,
  last_message_at timestamptz,
  last_message_preview text,
  last_message_direction text check (last_message_direction in ('inbound', 'outbound')),
  is_new_connection boolean not null default false,
  new_connection_at timestamptz,
  -- max(last message, new connection): drives Unibox ordering
  last_activity_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, id),
  unique (account_id, attendee_provider_id),
  foreign key (workspace_id, account_id) references public.linkedin_accounts (workspace_id, id) on delete cascade,
  foreign key (workspace_id, prospect_id) references public.prospects (workspace_id, id) on delete set null (prospect_id),
  foreign key (workspace_id, campaign_id) references public.campaigns (workspace_id, id) on delete set null (campaign_id)
);
-- NULL chat ids never collide (NULLs are distinct), so new-connection rows without a chat are fine.
create unique index conversations_chat_uniq on public.conversations (account_id, unipile_chat_id);
create index conversations_ws_activity_idx on public.conversations (workspace_id, last_activity_at desc);
create index conversations_new_conn_idx on public.conversations (workspace_id, new_connection_at desc) where is_new_connection;
create trigger conversations_updated_at before update on public.conversations
  for each row execute function public.set_updated_at();

create table public.messages (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  conversation_id uuid not null,
  account_id uuid not null,
  unipile_message_id text,
  direction text not null check (direction in ('inbound', 'outbound')),
  body text not null default '',
  sender_provider_id text,
  sent_at timestamptz not null,
  status text not null default 'sent' check (status in ('pending', 'sent', 'delivered', 'seen', 'failed')),
  job_id uuid,
  created_at timestamptz not null default now(),
  foreign key (workspace_id, conversation_id) references public.conversations (workspace_id, id) on delete cascade
);
create unique index messages_unipile_uniq on public.messages (account_id, unipile_message_id);
create index messages_conv_idx on public.messages (conversation_id, sent_at);

create table public.connection_events (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  account_id uuid not null,
  provider_id text not null,
  name text,
  profile_url text,
  avatar_url text,
  prospect_id uuid,
  campaign_id uuid,
  campaign_prospect_id uuid,
  conversation_id uuid,
  source text not null check (source in ('webhook_relation', 'webhook_message', 'reconcile_relations', 'reconcile_profile')),
  occurred_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  unique (account_id, provider_id),            -- one acceptance event per person per account
  foreign key (workspace_id, account_id) references public.linkedin_accounts (workspace_id, id) on delete cascade,
  foreign key (workspace_id, prospect_id) references public.prospects (workspace_id, id) on delete set null (prospect_id),
  foreign key (workspace_id, campaign_id) references public.campaigns (workspace_id, id) on delete set null (campaign_id),
  foreign key (workspace_id, conversation_id) references public.conversations (workspace_id, id) on delete set null (conversation_id)
);
create index connection_events_ws_idx on public.connection_events (workspace_id, occurred_at desc);

-- Timeline entries rendered inside a conversation (new connection, status changes...)
create table public.inbox_events (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  conversation_id uuid not null,
  kind text not null check (kind in ('new_connection', 'invitation_sent', 'campaign_assigned', 'note')),
  detail jsonb not null default '{}'::jsonb,
  occurred_at timestamptz not null default now(),
  foreign key (workspace_id, conversation_id) references public.conversations (workspace_id, id) on delete cascade
);
create index inbox_events_conv_idx on public.inbox_events (conversation_id, occurred_at);

create table public.internal_notes (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  prospect_id uuid,
  conversation_id uuid,
  author_id uuid references auth.users (id) on delete set null,
  body text not null check (char_length(body) between 1 and 5000),
  created_at timestamptz not null default now(),
  check (prospect_id is not null or conversation_id is not null),
  foreign key (workspace_id, prospect_id) references public.prospects (workspace_id, id) on delete cascade,
  foreign key (workspace_id, conversation_id) references public.conversations (workspace_id, id) on delete cascade
);
create index internal_notes_prospect_idx on public.internal_notes (prospect_id);
create index internal_notes_conv_idx on public.internal_notes (conversation_id);

-- Notifications (fanned out per user) and activity feed -----------------------------
create table public.notifications (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  kind text not null,
  title text not null,
  body text,
  link text,
  read_at timestamptz,
  created_at timestamptz not null default now()
);
create index notifications_user_idx on public.notifications (user_id, workspace_id, created_at desc);

create table public.activities (
  id bigint generated always as identity primary key,
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  kind text not null,
  title text not null,
  account_id uuid references public.linkedin_accounts (id) on delete set null,
  campaign_id uuid references public.campaigns (id) on delete set null,
  prospect_id uuid references public.prospects (id) on delete set null,
  conversation_id uuid references public.conversations (id) on delete set null,
  created_at timestamptz not null default now()
);
create index activities_ws_idx on public.activities (workspace_id, created_at desc);
