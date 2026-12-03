"use server";
import { z } from "zod";
import { revalidatePath } from "next/cache";
import { action, check, UserFacingError } from "@/lib/actions";
import { requireWorkspace } from "@/lib/auth/context";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { executeJob } from "@/lib/engine/executor";
import { DEFER_REASON_LABELS } from "@/lib/engine/safety";
import { enforceRateLimit } from "@/lib/rate-limit";
import { audit } from "@/lib/audit";
import { getOwnerStatus, requestOwnerConnection } from "@/lib/campaigns/owners";

/** Loads a conversation and verifies the caller's role in ITS workspace. */
async function loadConversation(id: string, min: "viewer" | "member") {
  const supabase = await createClient();
  const { data: conv } = await supabase.from("conversations").select("id, workspace_id, account_id, attendee_provider_id").eq("id", id).maybeSingle();
  if (!conv) throw new UserFacingError("Conversation not found");
  const ctx = await requireWorkspace(min, conv.workspace_id as string);
  return { ...ctx, conv };
}

/**
 * Manual reply. Goes through the same safety gate as campaigns
 * (account health, emergency stop, daily message ceiling, audit log).
 * `nonce` is generated per compose in the browser: double submits are no-ops.
 */
export const sendReply = action(z.object({ conversationId: z.string().uuid(), text: z.string().trim().min(1, "Message is empty").max(8000), nonce: z.string().uuid() }), async ({ conversationId, text, nonce }) => {
  const { conv, user, workspace } = await loadConversation(conversationId, "member");
  await enforceRateLimit(`reply:${user.id}`, 30, 60);
  const admin = createAdminClient();
  const { data: job, error } = await admin
    .from("sending_jobs")
    .insert({
      workspace_id: workspace.id, account_id: conv.account_id, action: "manual_message", idempotency_key: `manual:${nonce}`,
      conversation_id: conv.id, target_provider_id: conv.attendee_provider_id, rendered_message: text, template_body: text, max_attempts: 1, created_by: user.id,
    })
    .select("id")
    .single();
  if (error) {
    if (error.code === "23505") return { outcome: "duplicate" as const };
    throw new UserFacingError("Could not queue the message");
  }
  const r = await executeJob(job.id as string);
  if (r.outcome === "succeeded" || r.outcome === "simulated") return { outcome: r.outcome };
  if (r.outcome === "unknown") return { outcome: "unknown" as const, message: "Delivery couldn't be confirmed. We'll verify with LinkedIn before any retry." };
  throw new UserFacingError(DEFER_REASON_LABELS[r.detail ?? ""] ?? r.detail ?? "Message not sent");
});

export const markRead = action(z.object({ conversationId: z.string().uuid() }), async ({ conversationId }) => {
  const { supabase, conv } = await loadConversation(conversationId, "viewer");
  // Viewers can't update; silently ignore for them (RLS also blocks).
  await supabase.from("conversations").update({ unread_count: 0 }).eq("id", conv.id);
  return { ok: true };
});

export const setConversationStatus = action(z.object({ conversationId: z.string().uuid(), status: z.enum(["open", "needs_reply", "archived"]) }), async ({ conversationId, status }) => {
  const { supabase, conv } = await loadConversation(conversationId, "member");
  check(await supabase.from("conversations").update({ status }).eq("id", conv.id));
  revalidatePath("/unibox");
  return { ok: true };
});

export const dismissNewConnection = action(z.object({ conversationId: z.string().uuid() }), async ({ conversationId }) => {
  const { supabase, conv, user, workspace } = await loadConversation(conversationId, "member");
  check(await supabase.from("conversations").update({ is_new_connection: false }).eq("id", conv.id));
  await audit({ workspaceId: workspace.id, actorId: user.id, action: "conversation.new_connection_dismissed", entityType: "conversation", entityId: conv.id as string });
  return { ok: true };
});

const ownerTarget = z.object({ conversationId: z.string().uuid(), campaignId: z.string().uuid() });

async function ownerContext(conversationId: string, min: "viewer" | "member") {
  const ctx = await loadConversation(conversationId, min);
  const { data } = await ctx.supabase.from("conversations").select("prospect_id").eq("id", conversationId).single();
  if (!data?.prospect_id) throw new UserFacingError("This conversation isn't linked to a prospect");
  return { ...ctx, prospectId: data.prospect_id as string };
}

/** The campaign's relationship owners and whether one was asked to connect with this person. */
export const getOwnerRequestStatus = action(ownerTarget, async ({ conversationId, campaignId }) => {
  const { workspace, prospectId } = await ownerContext(conversationId, "viewer");
  return getOwnerStatus(workspace.id, campaignId, prospectId);
});

/** Asks one of the campaign's relationship owners (round robin) to send their own connection request. */
export const askOwnerToConnect = action(ownerTarget, async ({ conversationId, campaignId }) => {
  const { workspace, user, prospectId } = await ownerContext(conversationId, "member");
  await enforceRateLimit(`owner-request:${user.id}`, 60, 60);
  const status = await requestOwnerConnection({ workspaceId: workspace.id, campaignId, prospectId, userId: user.id });
  await audit({ workspaceId: workspace.id, actorId: user.id, action: "campaign.owner_connection_requested", entityType: "campaign", entityId: campaignId, metadata: { prospect_id: prospectId, state: status.request.state } });
  return status;
});
