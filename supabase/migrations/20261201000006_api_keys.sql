-- =============================================================================
-- Public API keys: let users connect FoxAim to scripts and AI clients
-- (Claude, Cursor, Codex via MCP) to read campaigns and add prospects.
--
-- Design:
--   * A key belongs to one workspace and acts on behalf of the user who made it.
--     It stops working as soon as that user drops below 'manager' in the
--     workspace (or leaves it), so a key can never outlive its creator's access.
--   * Only a SHA-256 hash of the secret is stored. The plaintext is returned
--     exactly once, by create_api_key().
--   * Keys are created and revoked only through the RPCs below. Members can
--     read key metadata, never key_hash.
--   * verify_api_key() is callable only by the service role (the API server).
-- =============================================================================

create table public.api_keys (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  name text not null check (char_length(name) between 1 and 80),
  -- First characters of the key, safe to display ("fxa_Ab12Cd34").
  prefix text not null,
  key_hash text not null unique,  -- hex sha256 of the full secret
  scopes text[] not null check (
    cardinality(scopes) > 0
    and scopes <@ array['campaigns:read', 'prospects:read', 'prospects:write']::text[]
  ),
  created_by uuid not null references auth.users (id) on delete cascade,
  expires_at timestamptz,
  last_used_at timestamptz,
  last_used_client text,          -- e.g. "claude-code", "cursor", "codex", "curl"
  revoked_at timestamptz,
  revoked_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  unique (workspace_id, id)
);
create index api_keys_ws_idx on public.api_keys (workspace_id, created_at desc);

-- Tie audit entries to the key that performed them.
alter table public.audit_logs add column api_key_id uuid references public.api_keys (id) on delete set null;
create index audit_logs_api_key_idx on public.audit_logs (api_key_id, created_at desc) where api_key_id is not null;

-- RLS: admins see every key in the workspace; managers see their own.
alter table public.api_keys enable row level security;
create policy api_keys_select on public.api_keys for select to authenticated
  using (public.has_workspace_role(workspace_id, 'admin')
      or (created_by = auth.uid() and public.has_workspace_role(workspace_id, 'manager')));

-- No direct writes, and key_hash is never readable by clients.
revoke all on public.api_keys from anon, authenticated;
grant select (id, workspace_id, name, prefix, scopes, created_by, expires_at, last_used_at,
              last_used_client, revoked_at, revoked_by, created_at)
  on public.api_keys to authenticated;
grant all on public.api_keys to service_role;

-- -----------------------------------------------------------------------------
-- Effective workspace role of an arbitrary user (workspace_role_of() only
-- answers for auth.uid()). Internal: not executable by clients.
-- -----------------------------------------------------------------------------
create or replace function public.workspace_role_for(p_workspace_id uuid, p_user_id uuid)
returns public.workspace_role language sql stable security definer set search_path = public as $$
  select greatest(
    (select wm.role from workspace_members wm
       join workspaces w on w.id = wm.workspace_id and w.deleted_at is null
      where wm.workspace_id = p_workspace_id and wm.user_id = p_user_id),
    (select case cm.role when 'owner' then 'owner'::workspace_role
                         when 'admin' then 'admin'::workspace_role end
       from workspaces w
       join company_members cm on cm.company_id = w.company_id and cm.user_id = p_user_id
       join companies c on c.id = w.company_id and c.deleted_at is null
      where w.id = p_workspace_id and w.deleted_at is null)
  )
$$;

-- -----------------------------------------------------------------------------
-- create_api_key: managers+ create keys for themselves. Returns the plaintext
-- secret once; only its hash is stored.
-- -----------------------------------------------------------------------------
create or replace function public.create_api_key(
  p_workspace_id uuid,
  p_name text,
  p_scopes text[],
  p_expires_at timestamptz default null
) returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare
  v_uid uuid := auth.uid();
  v_secret text;
  v_id uuid;
  v_prefix text;
begin
  if v_uid is null or not public.has_workspace_role(p_workspace_id, 'manager') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  if p_expires_at is not null and p_expires_at <= now() then
    raise exception 'expires_at must be in the future' using errcode = '22023';
  end if;
  if (select count(*) from api_keys
       where workspace_id = p_workspace_id and revoked_at is null
         and (expires_at is null or expires_at > now())) >= 25 then
    raise exception 'too many active API keys (max 25 per workspace)' using errcode = '54000';
  end if;

  -- 32 random bytes, base64url without padding: 43 chars, ~256 bits of entropy.
  v_secret := 'fxa_' || rtrim(translate(encode(gen_random_bytes(32), 'base64'), '+/', '-_'), '=');
  v_prefix := left(v_secret, 12);

  insert into api_keys (workspace_id, name, prefix, key_hash, scopes, created_by, expires_at)
  values (p_workspace_id, btrim(p_name), v_prefix, encode(digest(v_secret, 'sha256'), 'hex'),
          (select array_agg(distinct s order by s) from unnest(p_scopes) s), v_uid, p_expires_at)
  returning id into v_id;

  insert into audit_logs (workspace_id, actor_id, action, entity_type, entity_id, api_key_id, metadata)
  values (p_workspace_id, v_uid, 'api_key.created', 'api_key', v_id::text, v_id,
          jsonb_build_object('name', btrim(p_name), 'scopes', p_scopes, 'expires_at', p_expires_at));

  return jsonb_build_object('id', v_id, 'prefix', v_prefix, 'secret', v_secret);
end $$;

-- -----------------------------------------------------------------------------
-- revoke_api_key: the creator or a workspace admin. Idempotent.
-- -----------------------------------------------------------------------------
create or replace function public.revoke_api_key(p_key_id uuid)
returns boolean language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  k api_keys%rowtype;
begin
  select * into k from api_keys where id = p_key_id;
  if not found or v_uid is null
     or not (public.has_workspace_role(k.workspace_id, 'admin')
             or (k.created_by = v_uid and public.has_workspace_role(k.workspace_id, 'manager'))) then
    raise exception 'not found' using errcode = 'P0002';
  end if;
  if k.revoked_at is not null then
    return false;
  end if;

  update api_keys set revoked_at = now(), revoked_by = v_uid where id = p_key_id;
  insert into audit_logs (workspace_id, actor_id, action, entity_type, entity_id, api_key_id, metadata)
  values (k.workspace_id, v_uid, 'api_key.revoked', 'api_key', k.id::text, k.id,
          jsonb_build_object('name', k.name));
  return true;
end $$;

-- -----------------------------------------------------------------------------
-- verify_api_key: called by the API server (service role) on every request.
-- Returns null for unknown, revoked, expired or orphaned keys. Touches
-- last_used_at at most once a minute to avoid write amplification.
-- -----------------------------------------------------------------------------
create or replace function public.verify_api_key(p_secret text, p_client text default null)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare
  k api_keys%rowtype;
  v_role workspace_role;
begin
  if p_secret is null or p_secret !~ '^fxa_[A-Za-z0-9_-]{43}$' then
    return null;
  end if;

  select * into k from api_keys where key_hash = encode(digest(p_secret, 'sha256'), 'hex');
  if not found or k.revoked_at is not null or (k.expires_at is not null and k.expires_at <= now()) then
    return null;
  end if;

  v_role := public.workspace_role_for(k.workspace_id, k.created_by);
  if v_role is null or v_role < 'manager' then
    return null;
  end if;

  if k.last_used_at is null or k.last_used_at < now() - interval '1 minute'
     or k.last_used_client is distinct from left(p_client, 64) then
    update api_keys set last_used_at = now(), last_used_client = left(p_client, 64) where id = k.id;
  end if;

  return jsonb_build_object(
    'key_id', k.id,
    'workspace_id', k.workspace_id,
    'user_id', k.created_by,
    'role', v_role,
    'scopes', to_jsonb(k.scopes)
  );
end $$;

revoke execute on function public.workspace_role_for(uuid, uuid) from public, anon, authenticated;
revoke execute on function public.verify_api_key(text, text) from public, anon, authenticated;
revoke execute on function public.create_api_key(uuid, text, text[], timestamptz) from public, anon;
revoke execute on function public.revoke_api_key(uuid) from public, anon;
grant execute on function public.workspace_role_for(uuid, uuid) to service_role;
grant execute on function public.verify_api_key(text, text) to service_role;
grant execute on function public.create_api_key(uuid, text, text[], timestamptz) to authenticated;
grant execute on function public.revoke_api_key(uuid) to authenticated;
