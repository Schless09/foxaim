import "server-only";
/**
 * Queues people for the Atlas sync. A reply to outreach queues the person once
 * (when Atlas is connected); a person in the Unibox can also send them on
 * demand. The engine works through the queue (see ./sync.ts).
 *
 * Uses the service-role client: every query is scoped to `workspaceId`.
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";
import type { CampaignAudience } from "@/lib/campaigns/audience";

type Enrollment = { campaign_id: string; assigned_account_id: string | null; created_at: string; campaigns: { audience: CampaignAudience | null } | null };

/** The campaign that reached this person, preferring the one run by `accountId`, newest first. */
export async function outreachCampaign(workspaceId: string, prospectId: string, accountId?: string | null) {
  const { data } = await createAdminClient()
    .from("campaign_prospects")
    .select("campaign_id, assigned_account_id, created_at, campaigns(audience)")
    .eq("workspace_id", workspaceId)
    .eq("prospect_id", prospectId)
    .order("created_at", { ascending: false })
    .limit(20);
  const rows = (data ?? []) as unknown as Enrollment[];
  const best = rows.find((r) => accountId && r.assigned_account_id === accountId) ?? rows[0];
  return best ? { campaignId: best.campaign_id, audience: best.campaigns?.audience ?? null } : null;
}

export async function atlasConnected(workspaceId: string) {
  const { data } = await createAdminClient().from("atlas_connections").select("enabled").eq("workspace_id", workspaceId).maybeSingle();
  return Boolean(data?.enabled);
}

/**
 * Called for every new inbound message. Queues the person the first time they
 * reply, if they were reached by a campaign and Atlas is connected. Never throws:
 * a sync problem must not break message ingestion.
 */
export async function queueAtlasOnReply(args: { workspaceId: string; accountId: string; prospectId: string | null; conversationId: string }) {
  if (!args.prospectId) return;
  try {
    if (!(await atlasConnected(args.workspaceId))) return;
    const campaign = await outreachCampaign(args.workspaceId, args.prospectId, args.accountId);
    if (!campaign) return; // a plain connection, not someone we reached out to
    const { error } = await createAdminClient()
      .from("atlas_sync_items")
      .upsert(
        {
          workspace_id: args.workspaceId,
          prospect_id: args.prospectId,
          conversation_id: args.conversationId,
          campaign_id: campaign.campaignId,
          audience: campaign.audience,
          trigger: "reply",
        },
        { onConflict: "workspace_id,prospect_id", ignoreDuplicates: true },
      );
    if (error) throw new Error(error.message);
  } catch (e) {
    logger.warn("atlas.queue_failed", { workspace: args.workspaceId, prospect: args.prospectId, error: (e as Error).message });
  }
}

/**
 * Queues (or re-queues) a person on request. A person already in Atlas is sent
 * again, which adds a fresh note with the latest conversation.
 */
export async function queueAtlasManually(args: { workspaceId: string; prospectId: string; conversationId: string | null; audience: CampaignAudience; campaignId: string | null; userId: string }) {
  const { error } = await createAdminClient()
    .from("atlas_sync_items")
    .upsert(
      {
        workspace_id: args.workspaceId,
        prospect_id: args.prospectId,
        conversation_id: args.conversationId,
        campaign_id: args.campaignId,
        audience: args.audience,
        trigger: "manual",
        status: "pending",
        attempts: 0,
        next_attempt_at: new Date().toISOString(),
        last_error: null,
        requested_by: args.userId,
        updated_at: new Date().toISOString(),
      },
      { onConflict: "workspace_id,prospect_id" },
    );
  if (error) throw new Error(error.message);
}
