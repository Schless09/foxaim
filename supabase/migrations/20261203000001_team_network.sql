-- Team network: every LinkedIn connection of every account in the workspace,
-- with profile details, mapped to the teammates who know each person.
--
-- linkedin_relations already has one row per (account, connection). It now
-- keeps the person's name, headline, picture and profile URL, plus when they
-- connected. New connections (webhook or reconciliation) are saved with the
-- same details. Idempotent: safe to run more than once.

alter table public.linkedin_relations
  add column if not exists first_name text,
  add column if not exists last_name text,
  add column if not exists display_name text,
  add column if not exists headline text,
  add column if not exists profile_url text,
  add column if not exists avatar_url text,
  add column if not exists location text,
  add column if not exists industry text,
  add column if not exists connected_at timestamptz,
  add column if not exists updated_at timestamptz not null default now();

create index if not exists linkedin_relations_ws_connected_idx on public.linkedin_relations (workspace_id, connected_at desc);

-- Workspace members can see their team's network (read only; writes stay with
-- the service role that syncs from LinkedIn).
drop policy if exists linkedin_relations_select on public.linkedin_relations;
create policy linkedin_relations_select on public.linkedin_relations for select to authenticated
  using (public.has_workspace_role(workspace_id, 'viewer'));

-- Lookups the Network page filters on.
create index if not exists conversations_ws_attendee_idx on public.conversations (workspace_id, attendee_provider_id);

-- One row per person, with every teammate connected to them and whether they
-- are already in FoxAim (prospect, campaign, conversation). security_invoker
-- makes the caller's row-level security apply to everything it reads.
drop view if exists public.team_network;
create view public.team_network with (security_invoker = true) as
with people as (
  select
    r.workspace_id,
    r.provider_id,
    max(r.public_identifier) as public_identifier,
    max(r.display_name) as display_name,
    max(r.first_name) as first_name,
    max(r.last_name) as last_name,
    max(r.headline) as headline,
    max(r.profile_url) as profile_url,
    max(r.avatar_url) as avatar_url,
    max(r.location) as location,
    max(r.industry) as industry,
    min(coalesce(r.connected_at, r.first_seen_at)) as first_connected_at,
    max(coalesce(r.connected_at, r.first_seen_at)) as last_connected_at,
    array_agg(r.account_id order by coalesce(r.connected_at, r.first_seen_at)) as account_ids,
    count(*)::int as teammate_count
  from public.linkedin_relations r
  group by r.workspace_id, r.provider_id
)
select
  n.*,
  coalesce(n.display_name, nullif(concat_ws(' ', n.first_name, n.last_name), ''), n.public_identifier) as sort_name,
  exists (
    select 1 from public.prospects p
    where p.workspace_id = n.workspace_id and p.deleted_at is null
      and (p.provider_id = n.provider_id or (n.public_identifier is not null and p.public_identifier = n.public_identifier))
  ) as is_prospect,
  exists (
    select 1 from public.prospects p
    join public.campaign_prospects cp on cp.prospect_id = p.id
    where p.workspace_id = n.workspace_id and p.deleted_at is null
      and (p.provider_id = n.provider_id or (n.public_identifier is not null and p.public_identifier = n.public_identifier))
  ) as in_campaign,
  exists (
    select 1 from public.conversations c
    where c.workspace_id = n.workspace_id and c.attendee_provider_id = n.provider_id
  ) as has_conversation
from people n;

-- Read only for signed-in users (rows still filtered by linkedin_relations RLS).
grant select on public.team_network to authenticated;
grant select on public.team_network to service_role;

-- Re-import every account's connections once so the existing rows (IDs only)
-- get names and profile details.
update public.linkedin_accounts
  set relations_backfilled_at = null, relations_backfill_cursor = null
  where relations_backfilled_at is not null or relations_backfill_cursor is not null;
