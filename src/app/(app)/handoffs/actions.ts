"use server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { action, UserFacingError } from "@/lib/actions";
import { requireWorkspace } from "@/lib/auth/context";
import { createAdminClient } from "@/lib/supabase/admin";
import { enforceRateLimit } from "@/lib/rate-limit";
import { audit } from "@/lib/audit";
import { sendHandoff, type HandoffRow } from "@/lib/handoffs";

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
 * Approves hand-offs: each lead is added to its Aimfox campaign. A lead who
 * replied since being queued is not handed off (answer them in the Unibox).
 */
export const approveHandoffs = action(ids, async ({ ids: handoffIds }) => {
  const { rows, user, workspace } = await loadDecidable(handoffIds);
  await enforceRateLimit(`handoff:${user.id}`, 50, 60); // Aimfox allows 60 requests a minute
  let sent = 0;
  let replied = 0;
  const errors: string[] = [];
  for (const h of rows) {
    if (h.campaign_prospects?.replied_at) {
      replied++;
      continue;
    }
    const r = await sendHandoff(h, user.id);
    if (r.ok) sent++;
    else errors.push(r.error);
    await audit({ workspaceId: workspace.id, actorId: user.id, action: r.ok ? "handoff.sent" : "handoff.failed", entityType: "handoff", entityId: h.id, metadata: { target: h.target_campaign_id, ...(r.ok ? {} : { error: r.error }) } });
  }
  refresh();
  return { sent, replied, errors: [...new Set(errors)] };
});

/** Dismisses hand-offs: the leads stay with you and are never sent to Aimfox. */
export const dismissHandoffs = action(ids, async ({ ids: handoffIds }) => {
  const { rows, user, workspace } = await loadDecidable(handoffIds);
  await createAdminClient()
    .from("handoffs")
    .update({ status: "dismissed", decided_by: user.id, decided_at: new Date().toISOString() })
    .in("id", rows.map((r) => r.id))
    .in("status", ["pending", "failed"]);
  await audit({ workspaceId: workspace.id, actorId: user.id, action: "handoff.dismissed", entityType: "handoff", metadata: { ids: rows.map((r) => r.id) } });
  refresh();
  return { dismissed: rows.length };
});
