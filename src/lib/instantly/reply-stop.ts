import "server-only";
/**
 * Instantly → LinkedIn cross-stop. A reply to an email that an
 * "Add to Instantly" step started stops the prospect's LinkedIn automation in
 * that workspace: their enrollments take the email reply (the campaign's
 * email-reply rule; a finished enrollment just records it), a late acceptance
 * no longer starts the "When they accept" steps, and a hand-off still waiting
 * for approval is dismissed.
 *
 * Matched on our own push record (Instantly campaign + lead email), so it works
 * whichever foxaim workspace the mailbox's Unibox threads are routed to.
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";
import { recordActivity } from "@/lib/audit";
import { normalizeEmail } from "@/lib/email/address";
import { applyReply } from "@/lib/campaigns/transitions";

const STOPPABLE = ["pending", "in_progress", "waiting_connection", "completed", "paused"];

/** Returns how many prospects were stopped. Safe to call again for the same reply. */
export async function onInstantlyReply(r: { campaignId: string | null; leadEmail: string | null; at?: string | null; isAutoReply?: boolean }): Promise<number> {
  const email = normalizeEmail(r.leadEmail);
  if (!r.campaignId || !email || r.isAutoReply) return 0;
  const admin = createAdminClient();
  const at = r.at && !Number.isNaN(Date.parse(r.at)) ? new Date(r.at).toISOString() : new Date().toISOString();
  // Only pushes still live in Instantly: one already replied to (or removed) was handled before.
  const { data } = await admin
    .from("instantly_pushes")
    .update({ status: "replied", replied_at: at })
    .eq("instantly_campaign_id", r.campaignId)
    .eq("email", email)
    .in("status", ["sent", "remove_pending"])
    .select("id, workspace_id, prospect_id, campaign_id");
  const pushes = (data ?? []) as { id: string; workspace_id: string; prospect_id: string; campaign_id: string }[];
  const prospects = [...new Map(pushes.map((p) => [`${p.workspace_id}:${p.prospect_id}`, p])).values()];

  for (const p of prospects) {
    try {
      const { data: cps } = await admin
        .from("campaign_prospects")
        .select("id")
        .eq("workspace_id", p.workspace_id)
        .eq("prospect_id", p.prospect_id)
        .in("status", STOPPABLE);
      for (const cp of cps ?? []) await applyReply(cp.id as string, "email", at);
      await admin
        .from("handoffs")
        .update({ status: "dismissed", decided_at: new Date().toISOString(), error: "Replied to the Instantly email" })
        .eq("workspace_id", p.workspace_id)
        .eq("prospect_id", p.prospect_id)
        .eq("status", "pending");
      await recordActivity({ workspaceId: p.workspace_id, kind: "instantly_reply_stop", title: `${email} replied by email: LinkedIn steps stopped`, campaignId: p.campaign_id, prospectId: p.prospect_id });
      logger.info("instantly.reply_stopped_linkedin", { prospect: p.prospect_id, enrollments: cps?.length ?? 0 });
    } catch (e) {
      logger.error("instantly.reply_stop_failed", { prospect: p.prospect_id, error: (e as Error).message });
    }
  }
  return prospects.length;
}
