-- =============================================================================
-- Per-campaign counts for the Campaigns list.
--
-- The list used to download every campaign_prospects row of the workspace and
-- count them in the page. PostgREST caps a response at max_rows (1,000 on the
-- hosted project), so once a workspace passed 1,000 enrolled leads the
-- Prospects, Invited, Connected and Replied columns silently undercounted.
-- This returns one row per campaign instead. Security invoker: RLS still scopes
-- rows to the caller's workspace.
-- Idempotent: safe to run more than once.
-- =============================================================================

create or replace function public.campaign_list_stats(p_campaigns uuid[])
returns table (campaign_id uuid, total integer, invited integer, connected integer, replied integer)
language sql stable security invoker set search_path = public as $$
  select cp.campaign_id,
         count(*)::int,
         count(*) filter (where cp.connection_status in ('pending', 'connected'))::int,
         count(*) filter (where cp.connection_status = 'connected')::int,
         count(*) filter (where cp.replied_at is not null)::int
  from public.campaign_prospects cp
  where cp.campaign_id = any (p_campaigns)
  group by cp.campaign_id
$$;

revoke all on function public.campaign_list_stats(uuid[]) from public, anon;
grant execute on function public.campaign_list_stats(uuid[]) to authenticated, service_role;
