import "server-only";
import { getWorkspaces } from "@/lib/auth/context";
import { hasRole } from "@/lib/db/types";
import { createAdminClient } from "@/lib/supabase/admin";
import type { HandoffTarget } from "./shared";

/**
 * FoxAim campaigns a lead can be handed off or moved to: open campaigns
 * (draft, active, paused) in workspaces of the given company where the
 * signed-in user is at least a manager. Sorted by workspace, then name.
 */
export async function loadHandoffTargets(companyId: string, excludeCampaignId?: string): Promise<HandoffTarget[]> {
  const managed = (await getWorkspaces()).filter((w) => w.company_id === companyId && hasRole(w.role, "manager"));
  if (!managed.length) return [];
  let q = createAdminClient()
    .from("campaigns")
    .select("id, name, status, workspace_id")
    .in("workspace_id", managed.map((w) => w.id))
    .is("deleted_at", null)
    .in("status", ["draft", "active", "paused"])
    .order("name");
  if (excludeCampaignId) q = q.neq("id", excludeCampaignId);
  const { data } = await q;
  const wsName = new Map(managed.map((w) => [w.id, w.name]));
  return ((data ?? []) as { id: string; name: string; status: string; workspace_id: string }[])
    .map((t) => ({ id: t.id, name: t.name, status: t.status, workspace: wsName.get(t.workspace_id) ?? "" }))
    .sort((a, b) => a.workspace.localeCompare(b.workspace) || a.name.localeCompare(b.name));
}
