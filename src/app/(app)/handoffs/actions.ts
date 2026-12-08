"use server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { action, UserFacingError } from "@/lib/actions";
import { requireWorkspace } from "@/lib/auth/context";
import { createAdminClient } from "@/lib/supabase/admin";
import { enforceRateLimit } from "@/lib/rate-limit";
import { audit } from "@/lib/audit";
import { clearHandoffNotifications, markHandoffsDecidedInSlack, repostPendingHandoffs, sendHandoff, type HandoffRow } from "@/lib/handoffs";

const ids = z.object({ ids: z.array(z.string().uuid()).min(1).max(50) });

/** Hand-offs of the caller's workspace that can still be decided (pending, or failed and retried). */
async function loadDecidable(handoffIds: string[]) {
  const ctx = await requireWorkspace("member");
  const { data } = await createAdminClient()
    .from("handoffs")
    .select("*, campaign_prospects(replied_at)")
    .eq("workspace_id", ctx.workspace.id)
    .in("id", handoffIds)
    .in("status", ["pending", "failed"]);
  if (!data?.length) throw new UserFacingError("These hand-offs were already handled");
  return { ...ctx, rows: data as (HandoffRow & { campaign_prospects: { replied_at: string | null } | null })[] };
}

const refresh = () => {
  revalidatePath("/handoffs");
  revalidatePath("/unibox");
};

/**
 * Approves hand-offs: each lead is added to its Aimfox campaign (or, for an
 * "Add to Instantly" step that failed, to its Instantly campaign again). A lead who
 * replied since being queued is not handed off (answer them in the Unibox).
 */
export const approveHandoffs = action(ids, async ({ ids: handoffIds }) => {
  const { rows, user, workspace } = await loadDecidable(handoffIds);
  await enforceRateLimit(`handoff:${user.id}`, 50, 60); // Aimfox allows 60 requests a minute
  let sent = 0;
  let replied = 0;
  const errors: string[] = [];
  const decided: string[] = [];
  const toSlack: { id: string; status: "sent"; note: string }[] = [];
  for (const h of rows) {
    if (h.campaign_prospects?.replied_at) {
      replied++;
      continue;
    }
    const r = await sendHandoff(h, user.id);
    if (r.ok) {
      sent++;
      decided.push(h.id);
      toSlack.push({ id: h.id, status: "sent", note: r.note });
    } else errors.push(r.error);
    await audit({ workspaceId: workspace.id, actorId: user.id, action: r.ok ? "handoff.sent" : "handoff.failed", entityType: "handoff", entityId: h.id, metadata: { target: h.target_campaign_id, ...(r.ok ? {} : { error: r.error }) } });
  }
  await clearHandoffNotifications(workspace.id, decided);
  await markHandoffsDecidedInSlack(toSlack, user.id);
  refresh();
  return { sent, replied, errors: [...new Set(errors)] };
});

/** Dismisses hand-offs: the leads stay with you and are never sent to Aimfox or Instantly. */
export const dismissHandoffs = action(ids, async ({ ids: handoffIds }) => {
  const { rows, user, workspace } = await loadDecidable(handoffIds);
  await createAdminClient()
    .from("handoffs")
    .update({ status: "dismissed", decided_by: user.id, decided_at: new Date().toISOString() })
    .in("id", rows.map((r) => r.id))
    .in("status", ["pending", "failed"]);
  await audit({ workspaceId: workspace.id, actorId: user.id, action: "handoff.dismissed", entityType: "handoff", metadata: { ids: rows.map((r) => r.id) } });
  await clearHandoffNotifications(workspace.id, rows.map((r) => r.id));
  await markHandoffsDecidedInSlack(rows.map((r) => ({ id: r.id, status: "dismissed" as const })), user.id);
  refresh();
  return { dismissed: rows.length };
});

/**
 * Posts the waiting hand-offs to the Slack channel (again): for ones queued
 * before Slack was set up, and to check Slack works. Says why when Slack refuses.
 */
export const postHandoffsToSlack = action(z.object({}), async () => {
  const { user, workspace } = await requireWorkspace("member");
  await enforceRateLimit(`handoff-slack:${user.id}`, 5, 60);
  const r = await repostPendingHandoffs(workspace.id);
  if (r.error) {
    const hint = r.error === "not_in_channel" ? " Invite the bot to the channel (/invite @your-bot)." : r.error === "channel_not_found" ? " Set SLACK_UNIBOX_CHANNEL to the channel's ID." : r.error === "invalid_auth" ? " Check SLACK_BOT_TOKEN." : "";
    throw new UserFacingError(`Slack refused the post: ${r.error}.${hint}`);
  }
  await audit({ workspaceId: workspace.id, actorId: user.id, action: "handoff.slack_reposted", entityType: "workspace", entityId: workspace.id, metadata: { posted: r.posted } });
  return { posted: r.posted };
});
