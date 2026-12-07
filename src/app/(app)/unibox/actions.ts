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
import { atlasConnected, outreachCampaign, queueAtlasManually } from "@/lib/atlas/queue";
import { CAMPAIGN_AUDIENCES, type CampaignAudience } from "@/lib/campaigns/audience";
import { supersede } from "@/lib/campaigns/drafts";
import { loadChatHistory, resolveConversationPerson } from "@/lib/sync/inbox";

/** Loads a conversation and verifies the caller's role in ITS workspace. */
async function loadConversation(id: string, min: "viewer" | "member") {
  const supabase = await createClient();
  const { data: conv } = await supabase.from("conversations").select("id, workspace_id, account_id, attendee_provider_id, prospect_id").eq("id", id).maybeSingle();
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
  // Someone from the network list may still carry a placeholder id: get their real LinkedIn id first.
  if ((conv.attendee_provider_id as string).startsWith("pub:")) {
    const { data: acc } = await admin.from("linkedin_accounts").select("id, unipile_account_id").eq("id", conv.account_id).single();
    if (!acc) throw new UserFacingError("This conversation's LinkedIn account is gone");
    try {
      conv.attendee_provider_id = await resolveConversationPerson(conv as { id: string; workspace_id: string; attendee_provider_id: string }, acc as { id: string; unipile_account_id: string });
    } catch (e) {
      throw new UserFacingError((e as Error).message);
    }
  }
  const { data: job, error } = await admin
    .from("sending_jobs")
    .insert({
      workspace_id: workspace.id, account_id: conv.account_id, action: "manual_message", idempotency_key: `manual:${nonce}`,
      conversation_id: conv.id, prospect_id: conv.prospect_id ?? null, target_provider_id: conv.attendee_provider_id, rendered_message: text, template_body: text, max_attempts: 1, created_by: user.id,
    })
    .select("id")
    .single();
  if (error) {
    if (error.code === "23505") return { outcome: "duplicate" as const };
    throw new UserFacingError("Could not queue the message");
  }
  // A person answered by hand: any pending AI suggestion for this conversation is stale.
  await supersede({ conversationId: conv.id as string, source: "reply" });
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

/**
 * Loads the earlier LinkedIn messages of a conversation the first time it is
 * opened (e.g. one started from the Network page). One chat lookup and up to
 * three message pages through Unipile; never again for the same conversation.
 */
export const loadEarlierMessages = action(z.object({ conversationId: z.string().uuid() }), async ({ conversationId }) => {
  const { conv, user } = await loadConversation(conversationId, "member");
  await enforceRateLimit(`history:${user.id}`, 20, 60);
  const r = await loadChatHistory(conv.id as string);
  return { loaded: r.loaded, found: r.found };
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
  if (!ctx.conv.prospect_id) throw new UserFacingError("This conversation isn't linked to a prospect");
  return { ...ctx, prospectId: ctx.conv.prospect_id as string };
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

export type AtlasStatus = {
  connected: boolean;
  /** The audience of the campaign that reached this person, if any. */
  suggested: CampaignAudience | null;
  item: { status: "pending" | "synced" | "failed" | "skipped"; audience: CampaignAudience | null; error: string | null; syncedAt: string | null; updatedAt: string } | null;
};

async function atlasStatus(workspaceId: string, prospectId: string, accountId: string): Promise<AtlasStatus> {
  const admin = createAdminClient();
  const [connected, campaign, { data: item }] = await Promise.all([
    atlasConnected(workspaceId),
    outreachCampaign(workspaceId, prospectId, accountId),
    admin.from("atlas_sync_items").select("status, audience, last_error, synced_at, updated_at").eq("workspace_id", workspaceId).eq("prospect_id", prospectId).maybeSingle(),
  ]);
  return {
    connected,
    suggested: campaign?.audience ?? null,
    item: item
      ? { status: item.status as NonNullable<AtlasStatus["item"]>["status"], audience: item.audience as CampaignAudience | null, error: item.last_error as string | null, syncedAt: item.synced_at as string | null, updatedAt: item.updated_at as string }
      : null,
  };
}

export const getAtlasStatus = action(z.object({ conversationId: z.string().uuid() }), async ({ conversationId }) => {
  const { conv } = await loadConversation(conversationId, "viewer");
  if (!conv.prospect_id) return null;
  return atlasStatus(conv.workspace_id as string, conv.prospect_id as string, conv.account_id as string);
});

/** Sends the person to Atlas now as a candidate or a contact (again, if already there: adds a fresh note). */
export const sendToAtlas = action(z.object({ conversationId: z.string().uuid(), audience: z.enum(CAMPAIGN_AUDIENCES) }), async ({ conversationId, audience }) => {
  const { conv, user, workspace } = await loadConversation(conversationId, "member");
  if (!conv.prospect_id) throw new UserFacingError("This person isn't a prospect yet");
  await enforceRateLimit(`atlas-send:${user.id}`, 60, 60);
  if (!(await atlasConnected(workspace.id))) throw new UserFacingError("Connect Atlas in Settings first");
  const campaign = await outreachCampaign(workspace.id, conv.prospect_id as string, conv.account_id as string);
  await queueAtlasManually({ workspaceId: workspace.id, prospectId: conv.prospect_id as string, conversationId: conv.id as string, audience, campaignId: campaign?.campaignId ?? null, userId: user.id });
  await audit({ workspaceId: workspace.id, actorId: user.id, action: "atlas.sync_requested", entityType: "prospect", entityId: conv.prospect_id as string, metadata: { audience } });
  return atlasStatus(workspace.id, conv.prospect_id as string, conv.account_id as string);
});
