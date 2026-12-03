-- Paste into the Supabase SQL Editor (Recruitcha GTM project) and run once. Safe to re-run.
-- Applies migration 20261208000001_connect_links (LinkedIn share links + workspace logo),
-- then prints checks that should all be true.
begin;

do $$ begin
  if to_regclass('public.unipile_auth_sessions') is null or to_regclass('public.workspaces') is null then
    raise exception 'Not applied: this does not look like the Recruitcha GTM database. Check the project picker.';
  end if;
  if to_regclass('public.account_connect_links') is not null
     and obj_description(to_regclass('public.account_connect_links'), 'pg_class') is distinct from 'foxaim migration 20261208000001_connect_links' then
    raise exception 'Not applied: a table public.account_connect_links already exists and was not created by this migration.';
  end if;
end $$;

-- Shareable "connect your LinkedIn" links.
--
-- A workspace manager creates a link and sends it to someone (a teammate, a
-- contractor). Opening it needs no Recruitcha GTM login: the visitor signs in to
-- LinkedIn on Unipile's hosted page and the account is attached to the link's
-- workspace. The visitor gets NO access to the workspace itself; giving access
-- stays a separate invitation.
--
-- Only a SHA-256 hash of the link token is stored. Rows are read and written by
-- the service role only (server actions check the workspace role first), like
-- unipile_auth_sessions.

create table if not exists public.account_connect_links (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  created_by uuid references auth.users (id) on delete set null,
  token_hash text not null unique,
  label text check (label is null or char_length(label) between 1 and 80),
  max_uses int check (max_uses is null or max_uses between 1 and 50),
  uses int not null default 0 check (uses >= 0),
  expires_at timestamptz not null,
  revoked_at timestamptz,
  revoked_by uuid references auth.users (id) on delete set null,
  last_used_at timestamptz,
  created_at timestamptz not null default now()
);
create index if not exists account_connect_links_ws_idx on public.account_connect_links (workspace_id, created_at desc);
alter table public.account_connect_links enable row level security;
revoke all on table public.account_connect_links from anon, authenticated;
comment on table public.account_connect_links is 'foxaim migration 20261208000001_connect_links';

-- Hosted-auth attempts started from a share link (the visitor has no user id,
-- so user_id holds the link's creator and the attempt is matched by its state).
alter table public.unipile_auth_sessions
  add column if not exists connect_link_id uuid references public.account_connect_links (id) on delete set null;

-- Counts a successful connection against the link, atomically.
create or replace function public.consume_account_connect_link(p_link_id uuid)
returns boolean language plpgsql security definer set search_path = public as $$
declare
  ok boolean;
begin
  update account_connect_links
     set uses = uses + 1, last_used_at = now()
   where id = p_link_id
     and revoked_at is null
     and (max_uses is null or uses < max_uses)
  returning true into ok;
  return coalesce(ok, false);
end $$;
revoke execute on function public.consume_account_connect_link(uuid) from public, anon, authenticated;

-- Workspace logo, shown on the share-link page so the visitor knows whose
-- workspace they are connecting to (and in Settings). Stored inline as a small
-- data URL (<= 256 KB file); admins set it through a server action.
alter table public.workspaces
  add column if not exists logo_data_url text;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'workspaces_logo_data_url_check') then
    alter table public.workspaces add constraint workspaces_logo_data_url_check check (
      logo_data_url is null
      or (char_length(logo_data_url) <= 360000 and logo_data_url ~ '^data:image/(png|jpeg|webp|svg\+xml);base64,[A-Za-z0-9+/=]+$')
    );
  end if;
end $$;

do $$ begin
  if to_regclass('supabase_migrations.schema_migrations') is not null then
    execute $q$insert into supabase_migrations.schema_migrations (version, name, statements)
      values ('20261208000001', 'connect_links', array[]::text[]) on conflict (version) do nothing$q$;
  end if;
end $$;

commit;

select
  to_regclass('public.account_connect_links') is not null as connect_links_exists,
  (select relrowsecurity from pg_class where oid = 'public.account_connect_links'::regclass) as connect_links_rls_on,
  not has_table_privilege('authenticated', 'public.account_connect_links', 'SELECT') as users_cannot_read_links,
  not has_function_privilege('authenticated', 'public.consume_account_connect_link(uuid)', 'EXECUTE') as users_cannot_consume,
  exists (select 1 from information_schema.columns where table_name = 'unipile_auth_sessions' and column_name = 'connect_link_id') as sessions_link_column,
  exists (select 1 from information_schema.columns where table_name = 'workspaces' and column_name = 'logo_data_url') as workspace_logo_column;
