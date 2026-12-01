-- =============================================================================
-- OAuth 2.1 authorization server for the MCP endpoint, so clients like
-- claude.ai can connect with a "Connect" button instead of a pasted API key.
--
--   oauth_clients      dynamically registered clients (RFC 7591)
--   oauth_auth_codes   single-use authorization codes, PKCE S256 only
--   oauth_grants       one per approved (client, user, workspace): the
--                      "connected app"; holds the rotating refresh token
--   oauth_access_tokens short-lived bearer tokens tied to a grant
--
-- Same principles as api_keys: only SHA-256 hashes of secrets are stored, a
-- grant acts as the approving user and stops working if they drop below
-- 'manager', and token functions are callable only by the service role.
-- =============================================================================

create table public.oauth_clients (
  id uuid primary key default gen_random_uuid(),
  client_id text not null unique,
  client_secret_hash text,           -- null for public clients (token_endpoint_auth_method = none)
  client_name text not null check (char_length(client_name) between 1 and 100),
  client_uri text,
  redirect_uris text[] not null check (cardinality(redirect_uris) between 1 and 10),
  token_endpoint_auth_method text not null default 'none'
    check (token_endpoint_auth_method in ('none', 'client_secret_post', 'client_secret_basic')),
  created_at timestamptz not null default now(),
  last_used_at timestamptz
);

create table public.oauth_auth_codes (
  code_hash text primary key,
  client_id text not null references public.oauth_clients (client_id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  redirect_uri text not null,
  code_challenge text not null,
  scopes text[] not null,
  resource text,
  expires_at timestamptz not null default now() + interval '10 minutes',
  used_at timestamptz,
  created_at timestamptz not null default now()
);

create table public.oauth_grants (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  client_id text not null references public.oauth_clients (client_id) on delete cascade,
  user_id uuid not null references auth.users (id) on delete cascade,
  scopes text[] not null check (
    cardinality(scopes) > 0
    and scopes <@ array['campaigns:read', 'prospects:read', 'prospects:write']::text[]
  ),
  resource text,
  code_hash text,                    -- the code this grant came from (replay detection)
  refresh_token_hash text unique,
  previous_refresh_token_hash text,  -- detects refresh token reuse
  refresh_expires_at timestamptz,
  last_used_at timestamptz,
  last_used_client text,
  revoked_at timestamptz,
  revoked_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  unique (workspace_id, id)
);
create index oauth_grants_ws_idx on public.oauth_grants (workspace_id, created_at desc);
create index oauth_grants_prev_refresh_idx on public.oauth_grants (previous_refresh_token_hash) where previous_refresh_token_hash is not null;

create table public.oauth_access_tokens (
  token_hash text primary key,
  grant_id uuid not null references public.oauth_grants (id) on delete cascade,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index oauth_access_tokens_grant_idx on public.oauth_access_tokens (grant_id);
create index oauth_access_tokens_exp_idx on public.oauth_access_tokens (expires_at);

alter table public.audit_logs add column oauth_grant_id uuid references public.oauth_grants (id) on delete set null;

-- RLS: clients see their own connected apps (admins see the workspace's).
-- Everything else is service-role only.
alter table public.oauth_clients enable row level security;
alter table public.oauth_auth_codes enable row level security;
alter table public.oauth_grants enable row level security;
alter table public.oauth_access_tokens enable row level security;

create policy oauth_grants_select on public.oauth_grants for select to authenticated
  using (public.has_workspace_role(workspace_id, 'admin')
      or (user_id = auth.uid() and public.has_workspace_role(workspace_id, 'manager')));
-- Client names are shown on the consent screen and the connected apps list.
create policy oauth_clients_select on public.oauth_clients for select to authenticated using (true);

revoke all on public.oauth_clients, public.oauth_auth_codes, public.oauth_grants, public.oauth_access_tokens from anon, authenticated;
grant select (id, client_id, client_name, client_uri, redirect_uris, created_at) on public.oauth_clients to authenticated;
grant select (id, workspace_id, client_id, user_id, scopes, last_used_at, last_used_client, revoked_at, revoked_by, created_at)
  on public.oauth_grants to authenticated;
grant all on public.oauth_clients, public.oauth_auth_codes, public.oauth_grants, public.oauth_access_tokens to service_role;

-- -----------------------------------------------------------------------------
-- Helpers
-- -----------------------------------------------------------------------------
create or replace function public.oauth_hash(p_secret text)
returns text language sql immutable set search_path = public, extensions as $$
  select encode(digest(p_secret, 'sha256'), 'hex')
$$;

create or replace function public.oauth_random_token(p_prefix text)
returns text language sql volatile set search_path = public, extensions as $$
  select p_prefix || rtrim(translate(encode(gen_random_bytes(32), 'base64'), '+/', '-_'), '=')
$$;

-- Issues a fresh access token + rotated refresh token for a grant.
create or replace function public.oauth_issue_tokens(p_grant_id uuid, p_access_ttl int, p_refresh_ttl int)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare
  v_access text := public.oauth_random_token('fxat_');
  v_refresh text := public.oauth_random_token('fxrt_');
  g oauth_grants%rowtype;
begin
  insert into oauth_access_tokens (token_hash, grant_id, expires_at)
  values (public.oauth_hash(v_access), p_grant_id, now() + make_interval(secs => p_access_ttl));
  update oauth_grants
     set previous_refresh_token_hash = refresh_token_hash,
         refresh_token_hash = public.oauth_hash(v_refresh),
         refresh_expires_at = now() + make_interval(secs => p_refresh_ttl)
   where id = p_grant_id
  returning * into g;
  -- opportunistic cleanup
  if random() < 0.02 then
    delete from oauth_access_tokens where expires_at < now() - interval '1 day';
    delete from oauth_auth_codes where expires_at < now() - interval '1 day';
  end if;
  return jsonb_build_object(
    'access_token', v_access,
    'token_type', 'Bearer',
    'expires_in', p_access_ttl,
    'refresh_token', v_refresh,
    'scope', array_to_string(g.scopes, ' ')
  );
end $$;

-- -----------------------------------------------------------------------------
-- Consent: the signed-in user approves a client for one workspace.
-- Called with the user's session (auth.uid()). Returns the plaintext code.
-- -----------------------------------------------------------------------------
create or replace function public.oauth_create_auth_code(
  p_client_id text,
  p_workspace_id uuid,
  p_redirect_uri text,
  p_code_challenge text,
  p_scopes text[],
  p_resource text default null
) returns text language plpgsql security definer set search_path = public, extensions as $$
declare
  v_uid uuid := auth.uid();
  c oauth_clients%rowtype;
  v_code text;
begin
  if v_uid is null or not public.has_workspace_role(p_workspace_id, 'manager') then
    raise exception 'not allowed' using errcode = '42501';
  end if;
  select * into c from oauth_clients where client_id = p_client_id;
  if not found then raise exception 'unknown client' using errcode = 'P0002'; end if;
  -- The app validates redirect URIs (incl. loopback port rules) before calling;
  -- this is a second, exact-or-loopback check so the RPC is safe on its own.
  if not public.oauth_redirect_allowed(c.redirect_uris, p_redirect_uri) then
    raise exception 'redirect_uri not registered' using errcode = '22023';
  end if;
  if p_code_challenge !~ '^[A-Za-z0-9_-]{43}$' then
    raise exception 'invalid code_challenge' using errcode = '22023';
  end if;
  if cardinality(p_scopes) = 0 or not (p_scopes <@ array['campaigns:read', 'prospects:read', 'prospects:write']::text[]) then
    raise exception 'invalid scope' using errcode = '22023';
  end if;

  v_code := public.oauth_random_token('fxac_');
  insert into oauth_auth_codes (code_hash, client_id, user_id, workspace_id, redirect_uri, code_challenge, scopes, resource)
  values (public.oauth_hash(v_code), p_client_id, v_uid, p_workspace_id, p_redirect_uri, p_code_challenge,
          (select array_agg(distinct s order by s) from unnest(p_scopes) s), p_resource);
  return v_code;
end $$;

-- Exact match, or a loopback redirect that differs only by port (RFC 8252 §7.3).
create or replace function public.oauth_redirect_allowed(p_registered text[], p_uri text)
returns boolean language sql immutable as $$
  select p_uri = any (p_registered)
      or (p_uri ~ '^http://(127\.0\.0\.1|localhost|\[::1\])(:[0-9]+)?/'
          and exists (
            select 1 from unnest(p_registered) r
             where regexp_replace(r, '^(http://(127\.0\.0\.1|localhost|\[::1\]))(:[0-9]+)?', '\1')
                 = regexp_replace(p_uri, '^(http://(127\.0\.0\.1|localhost|\[::1\]))(:[0-9]+)?', '\1')))
$$;

-- -----------------------------------------------------------------------------
-- Token endpoint: authorization_code grant (service role).
-- -----------------------------------------------------------------------------
create or replace function public.oauth_exchange_code(
  p_code text,
  p_client_id text,
  p_redirect_uri text,
  p_code_verifier text,
  p_access_ttl int default 3600,
  p_refresh_ttl int default 5184000
) returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare
  a oauth_auth_codes%rowtype;
  v_grant uuid;
  v_role workspace_role;
begin
  if p_code is null or p_code_verifier is null or p_code_verifier !~ '^[A-Za-z0-9._~-]{43,128}$' then
    return jsonb_build_object('error', 'invalid_grant');
  end if;

  select * into a from oauth_auth_codes where code_hash = public.oauth_hash(p_code) for update;
  if not found then return jsonb_build_object('error', 'invalid_grant'); end if;

  if a.used_at is not null then
    -- Replay of a used code: revoke whatever it produced (RFC 6749 §4.1.2).
    update oauth_grants set revoked_at = coalesce(revoked_at, now()) where code_hash = a.code_hash;
    return jsonb_build_object('error', 'invalid_grant');
  end if;
  update oauth_auth_codes set used_at = now() where code_hash = a.code_hash;

  if a.expires_at <= now() or a.client_id <> p_client_id or a.redirect_uri <> p_redirect_uri then
    return jsonb_build_object('error', 'invalid_grant');
  end if;
  -- PKCE S256: BASE64URL(SHA256(verifier)) == challenge
  if rtrim(translate(encode(digest(p_code_verifier, 'sha256'), 'base64'), '+/', '-_'), '=') <> a.code_challenge then
    return jsonb_build_object('error', 'invalid_grant');
  end if;

  v_role := public.workspace_role_for(a.workspace_id, a.user_id);
  if v_role is null or v_role < 'manager' then
    return jsonb_build_object('error', 'invalid_grant');
  end if;

  insert into oauth_grants (workspace_id, client_id, user_id, scopes, resource, code_hash)
  values (a.workspace_id, a.client_id, a.user_id, a.scopes, a.resource, a.code_hash)
  returning id into v_grant;
  update oauth_clients set last_used_at = now() where client_id = a.client_id;

  insert into audit_logs (workspace_id, actor_id, action, entity_type, entity_id, oauth_grant_id, metadata)
  values (a.workspace_id, a.user_id, 'oauth.connected', 'oauth_grant', v_grant::text, v_grant,
          jsonb_build_object('client_id', a.client_id, 'scopes', a.scopes));

  return public.oauth_issue_tokens(v_grant, p_access_ttl, p_refresh_ttl);
end $$;

-- -----------------------------------------------------------------------------
-- Token endpoint: refresh_token grant with rotation and reuse detection.
-- -----------------------------------------------------------------------------
create or replace function public.oauth_refresh(
  p_refresh_token text,
  p_client_id text,
  p_access_ttl int default 3600,
  p_refresh_ttl int default 5184000
) returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare
  g oauth_grants%rowtype;
  v_hash text := public.oauth_hash(coalesce(p_refresh_token, ''));
  v_role workspace_role;
begin
  select * into g from oauth_grants where refresh_token_hash = v_hash for update;
  if not found then
    -- A rotated-out refresh token was presented: assume it leaked and revoke the grant.
    update oauth_grants set revoked_at = coalesce(revoked_at, now())
     where previous_refresh_token_hash = v_hash and client_id = p_client_id;
    return jsonb_build_object('error', 'invalid_grant');
  end if;
  if g.client_id <> p_client_id or g.revoked_at is not null or g.refresh_expires_at <= now() then
    return jsonb_build_object('error', 'invalid_grant');
  end if;
  v_role := public.workspace_role_for(g.workspace_id, g.user_id);
  if v_role is null or v_role < 'manager' then
    return jsonb_build_object('error', 'invalid_grant');
  end if;
  return public.oauth_issue_tokens(g.id, p_access_ttl, p_refresh_ttl);
end $$;

-- -----------------------------------------------------------------------------
-- Resource server: verify an access token (service role). Same shape as
-- verify_api_key, plus grant_id.
-- -----------------------------------------------------------------------------
create or replace function public.verify_oauth_token(p_token text, p_client text default null)
returns jsonb language plpgsql security definer set search_path = public, extensions as $$
declare
  t oauth_access_tokens%rowtype;
  g oauth_grants%rowtype;
  v_role workspace_role;
begin
  if p_token is null or p_token !~ '^fxat_[A-Za-z0-9_-]{43}$' then return null; end if;
  select * into t from oauth_access_tokens where token_hash = public.oauth_hash(p_token);
  if not found or t.expires_at <= now() then return null; end if;
  select * into g from oauth_grants where id = t.grant_id;
  if g.revoked_at is not null then return null; end if;
  v_role := public.workspace_role_for(g.workspace_id, g.user_id);
  if v_role is null or v_role < 'manager' then return null; end if;

  if g.last_used_at is null or g.last_used_at < now() - interval '1 minute'
     or g.last_used_client is distinct from left(p_client, 64) then
    update oauth_grants set last_used_at = now(), last_used_client = left(p_client, 64) where id = g.id;
  end if;

  return jsonb_build_object(
    'grant_id', g.id,
    'client_id', g.client_id,
    'workspace_id', g.workspace_id,
    'user_id', g.user_id,
    'role', v_role,
    'scopes', to_jsonb(g.scopes)
  );
end $$;

-- RFC 7009 revocation by token (service role). Revokes the whole grant.
create or replace function public.oauth_revoke_token(p_token text, p_client_id text)
returns void language plpgsql security definer set search_path = public, extensions as $$
declare
  v_hash text := public.oauth_hash(coalesce(p_token, ''));
begin
  update oauth_grants g set revoked_at = coalesce(g.revoked_at, now())
   where g.client_id = p_client_id
     and (g.refresh_token_hash = v_hash
          or exists (select 1 from oauth_access_tokens t where t.grant_id = g.id and t.token_hash = v_hash));
end $$;

-- User-facing revoke from settings: the approving user or a workspace admin.
create or replace function public.revoke_oauth_grant(p_grant_id uuid)
returns boolean language plpgsql security definer set search_path = public as $$
declare
  v_uid uuid := auth.uid();
  g oauth_grants%rowtype;
begin
  select * into g from oauth_grants where id = p_grant_id;
  if not found or v_uid is null
     or not (public.has_workspace_role(g.workspace_id, 'admin')
             or (g.user_id = v_uid and public.has_workspace_role(g.workspace_id, 'manager'))) then
    raise exception 'not found' using errcode = 'P0002';
  end if;
  if g.revoked_at is not null then return false; end if;
  update oauth_grants set revoked_at = now(), revoked_by = v_uid where id = p_grant_id;
  delete from oauth_access_tokens where grant_id = p_grant_id;
  insert into audit_logs (workspace_id, actor_id, action, entity_type, entity_id, oauth_grant_id, metadata)
  values (g.workspace_id, v_uid, 'oauth.revoked', 'oauth_grant', g.id::text, g.id, jsonb_build_object('client_id', g.client_id));
  return true;
end $$;

-- Grants ----------------------------------------------------------------------------
revoke execute on function public.oauth_hash(text) from public, anon, authenticated;
revoke execute on function public.oauth_random_token(text) from public, anon, authenticated;
revoke execute on function public.oauth_issue_tokens(uuid, int, int) from public, anon, authenticated;
revoke execute on function public.oauth_redirect_allowed(text[], text) from public, anon;
revoke execute on function public.oauth_exchange_code(text, text, text, text, int, int) from public, anon, authenticated;
revoke execute on function public.oauth_refresh(text, text, int, int) from public, anon, authenticated;
revoke execute on function public.verify_oauth_token(text, text) from public, anon, authenticated;
revoke execute on function public.oauth_revoke_token(text, text) from public, anon, authenticated;
revoke execute on function public.oauth_create_auth_code(text, uuid, text, text, text[], text) from public, anon;
revoke execute on function public.revoke_oauth_grant(uuid) from public, anon;

grant execute on function public.oauth_hash(text) to service_role;
grant execute on function public.oauth_random_token(text) to service_role;
grant execute on function public.oauth_issue_tokens(uuid, int, int) to service_role;
grant execute on function public.oauth_redirect_allowed(text[], text) to authenticated, service_role;
grant execute on function public.oauth_exchange_code(text, text, text, text, int, int) to service_role;
grant execute on function public.oauth_refresh(text, text, int, int) to service_role;
grant execute on function public.verify_oauth_token(text, text) to service_role;
grant execute on function public.oauth_revoke_token(text, text) to service_role;
grant execute on function public.oauth_create_auth_code(text, uuid, text, text, text[], text) to authenticated;
grant execute on function public.revoke_oauth_grant(uuid) to authenticated;
