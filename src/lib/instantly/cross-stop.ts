import "server-only";
/**
 * LinkedIn → Instantly cross-stop. When a prospect engages on LinkedIn
 * (accepts the invitation, replies, or a teammate messages them there), every
 * Instantly campaign an "Add to Instantly" step put them in drops them, so
 * they don't keep getting emails while the conversation moves to LinkedIn.
 *
 * Callers only mark the pushes (cheap, safe inside webhook handlers); the
 * engine tick deletes the leads in Instantly, paced by the client.
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";
import { recordActivity } from "@/lib/audit";
import { instantlyCall, InstantlyError } from "./client";

export type RemovalReason = "accepted_on_linkedin" | "replied_on_linkedin" | "messaged_on_linkedin" | "moved_to_campaign";
export const REMOVAL_LABEL: Record<RemovalReason, string> = {
  accepted_on_linkedin: "accepted on LinkedIn",
  replied_on_linkedin: "replied on LinkedIn",
  messaged_on_linkedin: "messaged on LinkedIn",
  moved_to_campaign: "moved to another campaign",
};
/** Removals retried this many times (rate limits, outages) before giving up. */
export const MAX_REMOVE_ATTEMPTS = 8;

/** Marks the prospect's live Instantly pushes for removal. Returns how many. Never throws. */
export async function requestInstantlyRemoval(workspaceId: string, prospectId: string, reason: RemovalReason): Promise<number> {
  try {
    const { data, error } = await createAdminClient()
      .from("instantly_pushes")
      .update({ status: "remove_pending", remove_reason: reason, error: null })
      .eq("workspace_id", workspaceId)
      .eq("prospect_id", prospectId)
      .eq("status", "sent")
      .select("id");
    if (error) throw new Error(error.message);
    const n = data?.length ?? 0;
    if (n) logger.info("instantly.removal_requested", { prospect: prospectId, reason, count: n });
    return n;
  } catch (e) {
    logger.warn("instantly.removal_request_failed", { prospect: prospectId, error: (e as Error).message });
    return 0;
  }
}

type PushRow = { id: string; workspace_id: string; campaign_id: string; prospect_id: string; instantly_campaign_id: string; key_env: string; email: string; instantly_lead_id: string | null; remove_reason: string | null; remove_attempts: number };

/** The lead's id in that Instantly campaign: the one stored at push time, else a lookup by email. */
async function findLeadId(p: PushRow): Promise<string | null> {
  if (p.instantly_lead_id) return p.instantly_lead_id;
  const res = await instantlyCall<{ items?: { id?: string; email?: string; campaign?: string }[] }>(p.key_env, "POST", "/leads/list", { campaign: p.instantly_campaign_id, contacts: [p.email], limit: 10 });
  const hit = (res?.items ?? []).find((l) => (l.email ?? "").toLowerCase() === p.email && (!l.campaign || l.campaign === p.instantly_campaign_id));
  return hit?.id ?? null;
}

/** Deletes leads marked for removal from their Instantly campaigns. Runs every engine tick. */
export async function processInstantlyRemovals(limit = 8): Promise<{ removed: number; failed: number }> {
  const admin = createAdminClient();
  const { data } = await admin
    .from("instantly_pushes")
    .select("id, workspace_id, campaign_id, prospect_id, instantly_campaign_id, key_env, email, instantly_lead_id, remove_reason, remove_attempts")
    .eq("status", "remove_pending")
    .order("updated_at")
    .limit(limit);
  let removed = 0;
  let failed = 0;
  for (const p of (data ?? []) as PushRow[]) {
    try {
      const leadId = await findLeadId(p);
      if (leadId) {
        try {
          await instantlyCall(p.key_env, "DELETE", `/leads/${encodeURIComponent(leadId)}`);
        } catch (e) {
          if (!(e instanceof InstantlyError && e.status === 404)) throw e; // already gone
        }
      }
      await admin.from("instantly_pushes").update({ status: "removed", removed_at: new Date().toISOString(), error: leadId ? null : "Lead was no longer in the Instantly campaign" }).eq("id", p.id);
      const why = REMOVAL_LABEL[p.remove_reason as RemovalReason] ?? "engaged on LinkedIn";
      await recordActivity({ workspaceId: p.workspace_id, kind: "instantly_removed", title: `Removed ${p.email} from Instantly: ${why}`, campaignId: p.campaign_id, prospectId: p.prospect_id });
      removed++;
    } catch (e) {
      const attempts = p.remove_attempts + 1;
      const message = (e as Error).message.slice(0, 300);
      await admin
        .from("instantly_pushes")
        .update({ remove_attempts: attempts, error: message, ...(attempts >= MAX_REMOVE_ATTEMPTS ? { status: "remove_failed" } : {}) })
        .eq("id", p.id);
      logger.warn("instantly.remove_failed", { push: p.id, attempts, error: message });
      if (attempts >= MAX_REMOVE_ATTEMPTS) {
        await recordActivity({ workspaceId: p.workspace_id, kind: "instantly_remove_failed", title: `Couldn't remove ${p.email} from Instantly (${message.slice(0, 120)}). Remove them by hand.`, campaignId: p.campaign_id, prospectId: p.prospect_id });
      }
      failed++;
    }
  }
  return { removed, failed };
}
