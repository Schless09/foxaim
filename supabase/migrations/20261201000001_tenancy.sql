-- =============================================================================
-- Phase 1: Multi-tenancy core (companies, workspaces, members, profiles)
-- =============================================================================

create extension if not exists pgcrypto;

-- Ordered enums: comparison operators follow declaration order, so
-- `role >= 'manager'` means "manager or higher".
create type public.company_role as enum ('member', 'admin', 'owner');
create type public.workspace_role as enum ('viewer', 'member', 'manager', 'admin', 'owner');

-- Generic updated_at trigger ---------------------------------------------------
create or replace function public.set_updated_at()
returns trigger language plpgsql as $$
begin
  new.updated_at := now();
  return new;
end $$;

-- Profiles mirror the minimal public data of auth.users ----------------------
create table public.profiles (
  id uuid primary key references auth.users (id) on delete cascade,
  email text not null,
  full_name text,
  avatar_url text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create trigger profiles_updated_at before update on public.profiles
  for each row execute function public.set_updated_at();

create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  insert into public.profiles (id, email, full_name)
  values (new.id, coalesce(new.email, ''), nullif(new.raw_user_meta_data ->> 'full_name', ''))
  on conflict (id) do nothing;
  return new;
end $$;

create trigger on_auth_user_created after insert on auth.users
  for each row execute function public.handle_new_user();

-- Companies -------------------------------------------------------------------
create table public.companies (
  id uuid primary key default gen_random_uuid(),
  name text not null check (char_length(name) between 1 and 120),
  billing_email text,
  plan text not null default 'starter',
  created_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);
create trigger companies_updated_at before update on public.companies
  for each row execute function public.set_updated_at();

create table public.company_members (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  role public.company_role not null default 'member',
  created_at timestamptz not null default now(),
  unique (company_id, user_id)
);
create index company_members_user_idx on public.company_members (user_id);

-- Workspaces ------------------------------------------------------------------
create table public.workspaces (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies (id) on delete cascade,
  name text not null check (char_length(name) between 1 and 120),
  created_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  deleted_at timestamptz
);
create index workspaces_company_idx on public.workspaces (company_id) where deleted_at is null;
create trigger workspaces_updated_at before update on public.workspaces
  for each row execute function public.set_updated_at();

create table public.workspace_members (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  role public.workspace_role not null default 'member',
  created_at timestamptz not null default now(),
  unique (workspace_id, user_id)
);
create index workspace_members_user_idx on public.workspace_members (user_id);

create table public.workspace_settings (
  workspace_id uuid primary key references public.workspaces (id) on delete cascade,
  -- Test mode: the sending engine simulates every LinkedIn action and never calls Unipile.
  test_mode boolean not null default true,
  -- Emergency stop: blocks every outbound action for the whole workspace.
  emergency_stop boolean not null default false,
  emergency_stop_at timestamptz,
  emergency_stop_by uuid references auth.users (id) on delete set null,
  default_timezone text not null default 'UTC',
  webhook_retention_days int not null default 14 check (webhook_retention_days between 1 and 90),
  updated_at timestamptz not null default now()
);
create trigger workspace_settings_updated_at before update on public.workspace_settings
  for each row execute function public.set_updated_at();

-- Team invitations --------------------------------------------------------------
create table public.invitations (
  id uuid primary key default gen_random_uuid(),
  company_id uuid not null references public.companies (id) on delete cascade,
  workspace_id uuid references public.workspaces (id) on delete cascade,
  email text not null,
  company_role public.company_role not null default 'member',
  workspace_role public.workspace_role not null default 'member',
  token_hash text not null unique,
  invited_by uuid references auth.users (id) on delete set null,
  expires_at timestamptz not null default now() + interval '7 days',
  accepted_at timestamptz,
  accepted_by uuid references auth.users (id) on delete set null,
  revoked_at timestamptz,
  created_at timestamptz not null default now()
);
create index invitations_company_idx on public.invitations (company_id);

-- Audit log ---------------------------------------------------------------------
create table public.audit_logs (
  id bigint generated always as identity primary key,
  company_id uuid references public.companies (id) on delete cascade,
  workspace_id uuid references public.workspaces (id) on delete cascade,
  actor_id uuid references auth.users (id) on delete set null,
  action text not null,
  entity_type text,
  entity_id text,
  metadata jsonb not null default '{}'::jsonb,
  created_at timestamptz not null default now()
);
create index audit_logs_ws_idx on public.audit_logs (workspace_id, created_at desc);
create index audit_logs_company_idx on public.audit_logs (company_id, created_at desc);

-- Fixed-window rate limiter for sensitive endpoints ------------------------------
create table public.rate_limits (
  key text not null,
  window_start timestamptz not null,
  count int not null default 0,
  primary key (key, window_start)
);

create or replace function public.check_rate_limit(p_key text, p_limit int, p_window_seconds int)
returns boolean language plpgsql security definer set search_path = public as $$
declare
  w timestamptz := to_timestamp(floor(extract(epoch from now()) / p_window_seconds) * p_window_seconds);
  c int;
begin
  insert into rate_limits (key, window_start, count) values (p_key, w, 1)
  on conflict (key, window_start) do update set count = rate_limits.count + 1
  returning count into c;
  -- opportunistic cleanup
  if random() < 0.01 then
    delete from rate_limits where window_start < now() - interval '1 day';
  end if;
  return c <= p_limit;
end $$;

-- =============================================================================
-- Authorization helpers. SECURITY DEFINER so they can read membership tables
-- without recursive RLS evaluation. They only ever answer for auth.uid().
-- =============================================================================

create or replace function public.company_role_of(p_company_id uuid)
returns public.company_role language sql stable security definer set search_path = public as $$
  select cm.role from company_members cm
  join companies c on c.id = cm.company_id and c.deleted_at is null
  where cm.company_id = p_company_id and cm.user_id = auth.uid()
$$;

-- Effective workspace role: explicit membership, or implied by company owner/admin.
create or replace function public.workspace_role_of(p_workspace_id uuid)
returns public.workspace_role language sql stable security definer set search_path = public as $$
  select greatest(
    (select wm.role from workspace_members wm
       join workspaces w on w.id = wm.workspace_id and w.deleted_at is null
      where wm.workspace_id = p_workspace_id and wm.user_id = auth.uid()),
    (select case cm.role when 'owner' then 'owner'::workspace_role
                         when 'admin' then 'admin'::workspace_role end
       from workspaces w
       join company_members cm on cm.company_id = w.company_id and cm.user_id = auth.uid()
       join companies c on c.id = w.company_id and c.deleted_at is null
      where w.id = p_workspace_id and w.deleted_at is null)
  )
$$;

create or replace function public.has_workspace_role(p_workspace_id uuid, p_min public.workspace_role)
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(public.workspace_role_of(p_workspace_id) >= p_min, false)
$$;

create or replace function public.has_company_role(p_company_id uuid, p_min public.company_role)
returns boolean language sql stable security definer set search_path = public as $$
  select coalesce(public.company_role_of(p_company_id) >= p_min, false)
$$;

-- Users who share at least one company with the caller (for member lists).
create or replace function public.shares_company_with(p_user_id uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from company_members a
    join company_members b on b.company_id = a.company_id
    where a.user_id = auth.uid() and b.user_id = p_user_id
  )
$$;

-- =============================================================================
-- Tenant bootstrap RPCs
-- =============================================================================

create or replace function public.create_company(p_name text, p_workspace_name text default 'Main workspace')
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  uid uuid := auth.uid();
  cid uuid;
  wid uuid;
begin
  if uid is null then raise exception 'not authenticated' using errcode = '28000'; end if;
  if char_length(trim(p_name)) = 0 then raise exception 'company name required'; end if;
  insert into companies (name, created_by) values (trim(p_name), uid) returning id into cid;
  insert into company_members (company_id, user_id, role) values (cid, uid, 'owner');
  insert into workspaces (company_id, name, created_by) values (cid, trim(p_workspace_name), uid) returning id into wid;
  insert into workspace_members (workspace_id, user_id, role) values (wid, uid, 'owner');
  insert into workspace_settings (workspace_id) values (wid);
  insert into audit_logs (company_id, workspace_id, actor_id, action, entity_type, entity_id)
    values (cid, wid, uid, 'company.created', 'company', cid::text);
  return jsonb_build_object('company_id', cid, 'workspace_id', wid);
end $$;

create or replace function public.create_workspace(p_company_id uuid, p_name text)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  uid uuid := auth.uid();
  wid uuid;
begin
  if not public.has_company_role(p_company_id, 'admin') then
    raise exception 'forbidden' using errcode = '42501';
  end if;
  insert into workspaces (company_id, name, created_by) values (p_company_id, trim(p_name), uid) returning id into wid;
  insert into workspace_members (workspace_id, user_id, role) values (wid, uid, 'owner');
  insert into workspace_settings (workspace_id) values (wid);
  insert into audit_logs (company_id, workspace_id, actor_id, action, entity_type, entity_id)
    values (p_company_id, wid, uid, 'workspace.created', 'workspace', wid::text);
  return wid;
end $$;

create or replace function public.accept_invitation(p_token text)
returns jsonb language plpgsql security definer set search_path = public as $$
declare
  uid uuid := auth.uid();
  user_email text;
  inv invitations%rowtype;
begin
  if uid is null then raise exception 'not authenticated' using errcode = '28000'; end if;
  select email into user_email from auth.users where id = uid;
  select * into inv from invitations
   where token_hash = encode(sha256(convert_to(p_token, 'UTF8')), 'hex')
   for update;
  if not found or inv.revoked_at is not null or inv.accepted_at is not null or inv.expires_at < now() then
    raise exception 'invitation invalid or expired' using errcode = 'P0002';
  end if;
  if lower(inv.email) <> lower(coalesce(user_email, '')) then
    raise exception 'invitation was sent to a different email address' using errcode = '42501';
  end if;
  insert into company_members (company_id, user_id, role) values (inv.company_id, uid, inv.company_role)
  on conflict (company_id, user_id) do update set role = greatest(company_members.role, excluded.role);
  if inv.workspace_id is not null then
    insert into workspace_members (workspace_id, user_id, role) values (inv.workspace_id, uid, inv.workspace_role)
    on conflict (workspace_id, user_id) do update set role = greatest(workspace_members.role, excluded.role);
  end if;
  update invitations set accepted_at = now(), accepted_by = uid where id = inv.id;
  insert into audit_logs (company_id, workspace_id, actor_id, action, entity_type, entity_id)
    values (inv.company_id, inv.workspace_id, uid, 'invitation.accepted', 'invitation', inv.id::text);
  return jsonb_build_object('company_id', inv.company_id, 'workspace_id', inv.workspace_id);
end $$;
