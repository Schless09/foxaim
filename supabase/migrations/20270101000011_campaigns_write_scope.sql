-- campaigns:write: lets API keys and connected apps create draft campaigns and
-- write their sequences. Launching a campaign stays a human action in the app.

alter table public.api_keys drop constraint api_keys_scopes_check;
alter table public.api_keys add constraint api_keys_scopes_check check (
  cardinality(scopes) > 0
  and scopes <@ array['campaigns:read', 'campaigns:write', 'prospects:read', 'prospects:write']::text[]
);

alter table public.oauth_grants drop constraint oauth_grants_scopes_check;
alter table public.oauth_grants add constraint oauth_grants_scopes_check check (
  cardinality(scopes) > 0
  and scopes <@ array['campaigns:read', 'campaigns:write', 'prospects:read', 'prospects:write']::text[]
);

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
  if cardinality(p_scopes) = 0 or not (p_scopes <@ array['campaigns:read', 'campaigns:write', 'prospects:read', 'prospects:write']::text[]) then
    raise exception 'invalid scope' using errcode = '22023';
  end if;

  v_code := public.oauth_random_token('fxac_');
  insert into oauth_auth_codes (code_hash, client_id, user_id, workspace_id, redirect_uri, code_challenge, scopes, resource)
  values (public.oauth_hash(v_code), p_client_id, v_uid, p_workspace_id, p_redirect_uri, p_code_challenge,
          (select array_agg(distinct s order by s) from unnest(p_scopes) s), p_resource);
  return v_code;
end $$;
