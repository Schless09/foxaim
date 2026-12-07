-- Atlas sync: when someone replies to outreach, they're sent to the workspace's
-- Atlas account: recruiting replies as candidates, business development replies
-- as contacts, with a note carrying the conversation.
--
-- atlas_connections holds the workspace's encrypted Atlas API key and is
-- service-role only (no policies): the app reads and writes it from server
-- code after checking the user's role. atlas_sync_items is an outbox the
-- engine works through with retries; members can see its status.

create table if not exists public.atlas_connections (
  workspace_id uuid primary key references public.workspaces (id) on delete cascade,
  -- AES-256-GCM, key derived from APP_SECRET. Never returned to the browser.
  api_key_encrypted text not null,
  key_hint text not null default '',
  -- The Atlas user people and notes are attributed to (Atlas requires one).
  atlas_user_email text not null check (char_length(atlas_user_email) between 3 and 320),
  enabled boolean not null default true,
  -- Optional Atlas lists to add people to.
  candidate_list_id text check (char_length(candidate_list_id) <= 100),
  contact_list_id text check (char_length(contact_list_id) <= 100),
  connected_by uuid references auth.users (id) on delete set null,
  last_success_at timestamptz,
  last_error text,
  last_error_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
alter table public.atlas_connections enable row level security;
revoke all on public.atlas_connections from anon, authenticated;
grant all on public.atlas_connections to service_role;

do $$ begin
  create type public.atlas_sync_status as enum ('pending', 'synced', 'failed', 'skipped');
exception when duplicate_object then null; end $$;

create table if not exists public.atlas_sync_items (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null,
  prospect_id uuid not null,
  conversation_id uuid,
  campaign_id uuid,
  -- Chosen when queued: the campaign's audience, or what a person picked.
  audience public.campaign_audience,
  trigger text not null default 'reply' check (trigger in ('reply', 'manual')),
  status public.atlas_sync_status not null default 'pending',
  attempts int not null default 0,
  next_attempt_at timestamptz not null default now(),
  atlas_person_id text,
  atlas_created boolean,
  last_error text,
  requested_by uuid references auth.users (id) on delete set null,
  synced_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, prospect_id),
  foreign key (workspace_id, prospect_id) references public.prospects (workspace_id, id) on delete cascade,
  foreign key (workspace_id, conversation_id) references public.conversations (workspace_id, id) on delete set null (conversation_id),
  foreign key (workspace_id, campaign_id) references public.campaigns (workspace_id, id) on delete set null (campaign_id)
);
create index if not exists atlas_sync_items_due_idx on public.atlas_sync_items (next_attempt_at) where status = 'pending';
create index if not exists atlas_sync_items_ws_status_idx on public.atlas_sync_items (workspace_id, status, updated_at desc);

alter table public.atlas_sync_items enable row level security;
grant select on public.atlas_sync_items to authenticated;
grant all on public.atlas_sync_items to service_role;
drop policy if exists atlas_sync_items_select on public.atlas_sync_items;
create policy atlas_sync_items_select on public.atlas_sync_items for select to authenticated using (public.has_workspace_role(workspace_id, 'viewer'));
