-- Network list: a workspace can supply its team network as a list (an export of
-- "which teammate is connected to which lead") instead of importing every
-- LinkedIn connection through Unipile.
--
-- While a workspace has a list:
--   * each teammate's LinkedIn account gets the list's people as relations,
--     as soon as the account is connected (trigger below), with no LinkedIn calls;
--   * the bulk Unipile import is switched off (the app marks it done);
--   * relations of people who are not on the list and not prospects are
--     removed, and the app stores new connections only for people on the
--     list or in the workspace's prospects.
--
-- The list has LinkedIn public identifiers, not LinkedIn member ids, so list
-- relations use the placeholder provider id 'pub:<public identifier>'. The app
-- never sends a placeholder to LinkedIn: it looks up the real id first.
--
-- Idempotent: safe to run more than once.

create table if not exists public.network_list (
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  public_identifier text not null,             -- the person, lowercased
  teammate_public_identifier text not null,    -- the teammate connected to them, lowercased
  first_name text,
  last_name text,
  display_name text,
  headline text,
  profile_url text,
  location text,
  company_name text,
  title text,
  imported_at timestamptz not null default now(),
  primary key (workspace_id, public_identifier, teammate_public_identifier)
);
create index if not exists network_list_teammate_idx on public.network_list (workspace_id, teammate_public_identifier);

alter table public.network_list enable row level security;
revoke all on public.network_list from anon, authenticated;
grant all on public.network_list to service_role;

create index if not exists linkedin_accounts_ws_public_idx on public.linkedin_accounts (workspace_id, lower(public_identifier)) where deleted_at is null;
create index if not exists linkedin_relations_account_public_idx on public.linkedin_relations (account_id, public_identifier);

-- Applies the workspace's list (optionally for one account). Returns counts.
create or replace function public.network_list_apply(p_ws uuid, p_account uuid default null) returns jsonb
language plpgsql security definer set search_path = public as $$
declare v_added int := 0; v_removed int := 0; v_accounts int := 0;
begin
  if not exists (select 1 from public.network_list where workspace_id = p_ws) then
    return jsonb_build_object('list', false);
  end if;

  -- 1. Relations from the list, for teammates whose account is connected.
  insert into public.linkedin_relations as r (
    account_id, workspace_id, provider_id, public_identifier, first_name, last_name, display_name, headline, profile_url, location, updated_at
  )
  select a.id, a.workspace_id, 'pub:' || nl.public_identifier, nl.public_identifier, nl.first_name, nl.last_name,
    nl.display_name, nl.headline, nl.profile_url, nl.location, now()
  from public.network_list nl
  join public.linkedin_accounts a
    on a.workspace_id = nl.workspace_id and lower(a.public_identifier) = nl.teammate_public_identifier and a.deleted_at is null
  where nl.workspace_id = p_ws and (p_account is null or a.id = p_account)
    and not exists (select 1 from public.linkedin_relations x where x.account_id = a.id and x.public_identifier = nl.public_identifier)
  on conflict (account_id, provider_id) do nothing;
  get diagnostics v_added = row_count;

  -- Current title and company from the list, unless a profile read already gave one.
  insert into public.profile_positions (workspace_id, provider_id, title, company_name)
  select distinct on (nl.public_identifier) p_ws, 'pub:' || nl.public_identifier, nl.title, nl.company_name
  from public.network_list nl
  where nl.workspace_id = p_ws and (nl.title is not null or nl.company_name is not null)
  order by nl.public_identifier
  on conflict (workspace_id, provider_id) do nothing;

  -- 2. Only the list (and prospects) stay in the network.
  delete from public.linkedin_relations r
  where r.workspace_id = p_ws and (p_account is null or r.account_id = p_account)
    and not exists (select 1 from public.network_list nl where nl.workspace_id = r.workspace_id and nl.public_identifier = r.public_identifier)
    and not exists (
      select 1 from public.prospects p
      where p.workspace_id = r.workspace_id and p.deleted_at is null
        and (p.provider_id = r.provider_id or (r.public_identifier is not null and p.public_identifier = r.public_identifier))
    );
  get diagnostics v_removed = row_count;

  -- 3. No bulk import for these accounts: the list replaces it.
  update public.linkedin_accounts
    set relations_backfilled_at = now(), relations_backfill_cursor = null
  where workspace_id = p_ws and deleted_at is null and relations_backfilled_at is null and (p_account is null or id = p_account);
  get diagnostics v_accounts = row_count;

  return jsonb_build_object('list', true, 'added', v_added, 'removed', v_removed, 'accounts_marked_imported', v_accounts);
end $$;

revoke all on function public.network_list_apply(uuid, uuid) from public, anon, authenticated;
grant execute on function public.network_list_apply(uuid, uuid) to service_role;

-- A teammate's account gets the list as soon as LinkedIn tells us who they are.
create or replace function public.network_list_on_account() returns trigger
language plpgsql security definer set search_path = public as $$
begin
  if new.deleted_at is null and new.public_identifier is not null
     and exists (select 1 from public.network_list where workspace_id = new.workspace_id) then
    perform public.network_list_apply(new.workspace_id, new.id);
  end if;
  return null;
end $$;

drop trigger if exists network_list_on_account on public.linkedin_accounts;
create trigger network_list_on_account
  after insert or update of public_identifier on public.linkedin_accounts
  for each row execute function public.network_list_on_account();
