-- =============================================================================
-- Grouped prospect counts for the campaign builder.
--
-- The builder only needs counts (per track, status and sender), not every
-- campaign_prospects row, so it no longer downloads up to 20,000 rows on each
-- page load. Security invoker: RLS still scopes rows to the caller's workspace.
-- Idempotent: safe to run more than once.
-- =============================================================================

create or replace function public.campaign_prospect_counts(p_campaign uuid)
returns table (track text, status text, assigned_account_id uuid, n integer)
language sql stable security invoker set search_path = public as $$
  select cp.track::text, cp.status::text, cp.assigned_account_id, count(*)::int
  from public.campaign_prospects cp
  where cp.campaign_id = p_campaign
  group by 1, 2, 3
$$;

revoke all on function public.campaign_prospect_counts(uuid) from public, anon;
grant execute on function public.campaign_prospect_counts(uuid) to authenticated, service_role;
