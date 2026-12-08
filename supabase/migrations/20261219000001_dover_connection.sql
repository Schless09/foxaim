-- =============================================================================
-- Dover through its MCP server (OAuth), replacing the API-key add.
--
-- A workspace admin connects Dover once (Settings → Replies). foxaim then finds
-- or adds the candidate when someone replies interested, and logs every reply
-- and answer as a candidate note, like Ashby.
--
-- dover_connections and dover_oauth_states hold tokens and PKCE verifiers
-- (encrypted with APP_SECRET) and are service-role only.
-- Idempotent: safe to run more than once.
-- =============================================================================

create table if not exists public.oauth_client_registrations (
  provider text not null check (provider in ('dover')),
  redirect_uri text not null,
  client_id text not null,
  created_at timestamptz not null default now(),
  primary key (provider, redirect_uri)
);
alter table public.oauth_client_registrations enable row level security;
revoke all on public.oauth_client_registrations from anon, authenticated;
grant all on public.oauth_client_registrations to service_role;

create table if not exists public.dover_connections (
  workspace_id uuid primary key references public.workspaces (id) on delete cascade,
  client_id text not null,
  access_token_encrypted text not null,
  refresh_token_encrypted text,
  expires_at timestamptz,
  scope text,
  connected_by uuid references auth.users (id) on delete set null,
  last_success_at timestamptz,
  last_error text,
  last_error_at timestamptz,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
drop trigger if exists dover_connections_updated_at on public.dover_connections;
create trigger dover_connections_updated_at before update on public.dover_connections
  for each row execute function public.set_updated_at();
alter table public.dover_connections enable row level security;
revoke all on public.dover_connections from anon, authenticated;
grant all on public.dover_connections to service_role;

create table if not exists public.dover_oauth_states (
  state text primary key,
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  verifier_encrypted text not null,
  redirect_uri text not null,
  created_at timestamptz not null default now()
);
alter table public.dover_oauth_states enable row level security;
revoke all on public.dover_oauth_states from anon, authenticated;
grant all on public.dover_oauth_states to service_role;

-- The Dover candidate behind a conversation.
alter table public.dover_candidate_syncs
  add column if not exists candidate_id text,
  add column if not exists candidate_url text,
  add column if not exists created_in_dover boolean not null default false;
alter table public.dover_candidate_syncs drop constraint if exists dover_candidate_syncs_status_check;
alter table public.dover_candidate_syncs add constraint dover_candidate_syncs_status_check
  check (status in ('pending', 'added', 'found', 'skipped', 'failed'));

-- Notes already written to Dover (one per message), so retries never post twice.
create table if not exists public.dover_reply_logs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  conversation_id uuid not null,
  event_key text not null,
  status text not null default 'pending' check (status in ('pending', 'logged', 'skipped', 'failed')),
  candidate_id text,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (conversation_id, event_key),
  foreign key (workspace_id, conversation_id) references public.conversations (workspace_id, id) on delete cascade
);
drop trigger if exists dover_reply_logs_updated_at on public.dover_reply_logs;
create trigger dover_reply_logs_updated_at before update on public.dover_reply_logs
  for each row execute function public.set_updated_at();
alter table public.dover_reply_logs enable row level security;
drop policy if exists dover_reply_logs_select on public.dover_reply_logs;
create policy dover_reply_logs_select on public.dover_reply_logs for select to authenticated
  using (workspace_id in (select public.workspace_ids_with_role('viewer'::public.workspace_role)));
revoke all on public.dover_reply_logs from anon, authenticated;
grant select on public.dover_reply_logs to authenticated;
grant all on public.dover_reply_logs to service_role;

-- The API-key path is gone (Dover's public API can't add notes).
alter table public.workspace_settings drop column if exists dover_key_env;
