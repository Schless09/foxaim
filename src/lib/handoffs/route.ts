import "server-only";
/**
 * A campaign's suggested hand-off route: where its hand-off steps send leads
 * (e.g. "Nirat · Senior Full Stack Engineer") plus their relationship owner
 * campaign (e.g. "Andy intro"). One button on the Hand-offs page, in the
 * Unibox and in Slack sends a lead down the whole route at once
 * (sendToSuggestedRoute in ./index).
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { routeTargetIds } from "./shared";

export type RouteStop = { id: string; name: string };

/** The open campaigns (same company) a campaign's hand-off steps route leads to, in route order. */
export async function suggestedRoute(campaignId: string): Promise<RouteStop[]> {
  const admin = createAdminClient();
  const [{ data: steps }, { data: own }] = await Promise.all([
    admin.from("campaign_steps").select("action, subject, body, owner_campaign_id").eq("campaign_id", campaignId).eq("action", "handoff"),
    admin.from("campaigns").select("workspaces(company_id)").eq("id", campaignId).maybeSingle(),
  ]);
  const ids = routeTargetIds((steps ?? []) as { action: string; subject: string | null; body: string | null; owner_campaign_id: string | null }[], campaignId);
  const company = (own?.workspaces as unknown as { company_id: string } | null)?.company_id;
  if (!ids.length || !company) return [];
  const { data } = await admin
    .from("campaigns")
    .select("id, name, workspaces!inner(company_id)")
    .in("id", ids)
    .is("deleted_at", null)
    .in("status", ["draft", "active", "paused"])
    .eq("workspaces.company_id", company);
  const byId = new Map(((data ?? []) as { id: string; name: string }[]).map((c) => [c.id, c.name]));
  return ids.filter((id) => byId.has(id)).map((id) => ({ id, name: byId.get(id)! }));
}

/** Route stops for several campaigns at once (the Hand-offs page). */
export async function suggestedRoutes(campaignIds: string[]): Promise<Map<string, RouteStop[]>> {
  const out = new Map<string, RouteStop[]>();
  await Promise.all([...new Set(campaignIds)].map(async (id) => out.set(id, await suggestedRoute(id))));
  return out;
}

/**
 * The enrollment a conversation's lead is sent on from: the one worked by the
 * conversation's account, else their most recent one in the workspace. Null
 * when they aren't in a campaign.
 */
export async function enrollmentFor(workspaceId: string, prospectId: string, accountId: string | null) {
  const { data } = await createAdminClient()
    .from("campaign_prospects")
    .select("id, status, assigned_account_id, created_at, campaigns!inner(id, name, deleted_at)")
    .eq("workspace_id", workspaceId)
    .eq("prospect_id", prospectId)
    .is("campaigns.deleted_at", null)
    .order("created_at", { ascending: false })
    .limit(20);
  const rows = (data ?? []) as unknown as { id: string; status: string; assigned_account_id: string | null; campaigns: { id: string; name: string } }[];
  const pick = rows.find((r) => accountId && r.assigned_account_id === accountId) ?? rows[0];
  return pick ? { campaignProspectId: pick.id, campaignId: pick.campaigns.id, campaignName: pick.campaigns.name, status: pick.status } : null;
}
