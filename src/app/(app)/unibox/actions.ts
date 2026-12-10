"use server";
import { z } from "zod";
import { revalidatePath } from "next/cache";
import { action, check, UserFacingError } from "@/lib/actions";
import { requireWorkspace } from "@/lib/auth/context";
import { createClient } from "@/lib/supabase/server";
import { createAdminClient } from "@/lib/supabase/admin";
import { enforceRateLimit } from "@/lib/rate-limit";
import { audit } from "@/lib/audit";
import { getOwnerStatus, requestOwnerConnection } from "@/lib/campaigns/owners";
import { atlasConnected, outreachCampaign, queueAtlasManually } from "@/lib/atlas/queue";
import { CAMPAIGN_AUDIENCES, type CampaignAudience } from "@/lib/campaigns/audience";
import { loadChatHistory } from "@/lib/sync/inbox";
import { SendError, sendConversationReply } from "@/lib/inbox/send";
import { clearDraft, composeSoftReject, composeTemplate, conversationContext, quickReplies, saveDraft, type QuickReply } from "@/lib/inbox/templates";
import { aiBlockedReason, draftWithAi } from "@/lib/inbox/ai-draft";
import { refreshReplyAlert } from "@/lib/inbox/slack-alert";
import { refreshConversation } from "@/lib/instantly/inbox";
import { addConversationToDover, doverStatus } from "@/lib/inbox/dover-log";
import { queueManualHandoffs, sendToSuggestedRoute } from "@/lib/handoffs";
import { enrollmentFor, suggestedRoute } from "@/lib/handoffs/route";
import { loadHandoffTargets } from "@/lib/handoffs/targets";
import { updateReplyFollowUp } from "@/lib/campaigns/recruiter-brain-replies";
import { activeFacts, addFact, retractFact } from "@/lib/people/memory";
import { FACT_KINDS } from "@/lib/people/fact-kinds";

/** Loads a conversation and verifies the caller's role in ITS workspace. */
async function loadConversation(id: string, min: "viewer" | "member") {
  const supabase = await createClient();
  const { data: conv } = await supabase.from("conversations").select("id, workspace_id, account_id, attendee_provider_id, prospect_id").eq("id", id).maybeSingle();
  if (!conv) throw new UserFacingError("Conversation not found");
  const ctx = await requireWorkspace(min, conv.workspace_id as string);
  return { ...ctx, conv };
}

/**
 * Manual reply, on LinkedIn or by email (Instantly). LinkedIn goes through the
 * same safety gate as campaigns (account health, emergency stop, daily message
 * ceiling, audit log); email through Instantly with the workspace's CC list.
 * `nonce` is generated per compose in the browser: double submits are no-ops.
 */
export const sendReply = action(
  z.object({ conversationId: z.string().uuid(), text: z.string().trim().min(1, "Message is empty").max(8000), subject: z.string().trim().max(200).nullable().optional(), nonce: z.string().uuid() }),
  async ({ conversationId, text, subject, nonce }) => {
    const { conv, user } = await loadConversation(conversationId, "member");
    await enforceRateLimit(`reply:${user.id}`, 30, 60);
    try {
      const r = await sendConversationReply({ conversationId: conv.id as string, userId: user.id, userName: await displayName(user.id), text, subject: subject ?? null, nonce, via: "app" });
      revalidatePath("/unibox");
      return r;
    } catch (e) {
      if (e instanceof SendError) throw new UserFacingError(e.message);
      throw e;
    }
  },
);

async function displayName(userId: string) {
  const { data } = await createAdminClient().from("profiles").select("full_name, email").eq("id", userId).maybeSingle();
  return ((data?.full_name as string | null) || (data?.email as string | null)) ?? null;
}

export type ComposerOptions = {
  quickReplies: QuickReply[];
  /** Why "Draft with AI" isn't offered for this conversation, or null when it is. */
  aiBlocked: string | null;
  campaign: { kind: "campaign" | "instantly"; id: string; name: string; audience: CampaignAudience | null; aiBrief: string; replyTemplateId: string | null; jobLink: string | null } | null;
  /** Every quick-reply template of the workspace (for the campaign's default picker). */
  templates: { id: string; name: string }[];
};

/** Quick replies, AI availability and the campaign's reply settings, for the composer and the side panel. */
export const getComposerOptions = action(z.object({ conversationId: z.string().uuid() }), async ({ conversationId }): Promise<ComposerOptions> => {
  const { conv } = await loadConversation(conversationId, "viewer");
  const ctx = await conversationContext(conv.id as string);
  if (!ctx) throw new UserFacingError("Conversation not found");
  const admin = createAdminClient();
  const { data: c } = await admin.from("conversations").select("campaign_id, external_campaign_id").eq("id", conv.id).single();
  const replies = await quickReplies(ctx);
  let campaign: ComposerOptions["campaign"] = null;
  if (c?.external_campaign_id) {
    const { data: e } = await admin.from("external_campaigns").select("id, name, audience, ai_brief, reply_template_id, job_link").eq("id", c.external_campaign_id).maybeSingle();
    if (e) campaign = { kind: "instantly", id: e.id as string, name: (e.name as string) || "Instantly campaign", audience: e.audience as CampaignAudience | null, aiBrief: (e.ai_brief as string) ?? "", replyTemplateId: e.reply_template_id as string | null, jobLink: e.job_link as string | null };
  } else if (c?.campaign_id) {
    const { data: k } = await admin.from("campaigns").select("id, name, audience, ai_brief, reply_template_id, job_link").eq("id", c.campaign_id).maybeSingle();
    if (k) campaign = { kind: "campaign", id: k.id as string, name: k.name as string, audience: k.audience as CampaignAudience | null, aiBrief: (k.ai_brief as string) ?? "", replyTemplateId: k.reply_template_id as string | null, jobLink: k.job_link as string | null };
  }
  return { quickReplies: replies, aiBlocked: await aiBlockedReason(ctx), campaign, templates: replies.map((r) => ({ id: r.id, name: r.name })) };
});

/** Puts a quick reply (or the soft reject) in the conversation's draft, shared with Slack. Returns the text for the composer. */
export const composeReply = action(z.object({ conversationId: z.string().uuid(), templateId: z.string().uuid().nullable(), softReject: z.boolean().default(false) }), async ({ conversationId, templateId, softReject }) => {
  const { conv } = await loadConversation(conversationId, "member");
  const ctx = await conversationContext(conv.id as string);
  if (!ctx) throw new UserFacingError("Conversation not found");
  const d = softReject ? await composeSoftReject(ctx) : templateId ? await composeTemplate(ctx, templateId) : null;
  if (!d) throw new UserFacingError("That template no longer exists");
  await saveDraft(conv.id as string, d);
  await refreshReplyAlert(conv.id as string).catch(() => undefined);
  return { body: d.body, subject: d.subject };
});

/** "Draft with AI" for an email thread (LinkedIn chats keep their suggestion card). */
export const draftConversationWithAi = action(z.object({ conversationId: z.string().uuid(), guidance: z.string().trim().max(500).nullable().optional() }), async ({ conversationId, guidance }) => {
  const { conv, user } = await loadConversation(conversationId, "member");
  await enforceRateLimit(`draft-regen:${user.id}`, 20, 600);
  const ctx = await conversationContext(conv.id as string);
  if (!ctx) throw new UserFacingError("Conversation not found");
  const r = await draftWithAi(ctx, guidance ?? null);
  if (!r.ok) throw new UserFacingError(r.error);
  await refreshReplyAlert(conv.id as string).catch(() => undefined);
  const { data } = await createAdminClient().from("conversations").select("draft_body, draft_subject").eq("id", conv.id).single();
  return { body: (data?.draft_body as string) ?? "", subject: (data?.draft_subject as string | null) ?? null };
});

/** Fetches an email thread from Instantly again. */
export const refreshEmailThread = action(z.object({ conversationId: z.string().uuid() }), async ({ conversationId }) => {
  const { conv, user } = await loadConversation(conversationId, "member");
  await enforceRateLimit(`thread-refresh:${user.id}`, 10, 60);
  await refreshConversation(conv.id as string);
  return { ok: true };
});

/** The Instantly campaign's reply settings: audience, AI context, default quick reply and job link. */
export const updateInstantlyCampaign = action(
  z.object({
    id: z.string().uuid(),
    audience: z.enum(CAMPAIGN_AUDIENCES).nullable(),
    aiBrief: z.string().max(20000, "Keep it under 20,000 characters"),
    replyTemplateId: z.string().uuid().nullable(),
    jobLink: z.string().trim().max(500).nullable(),
  }),
  async ({ id, audience, aiBrief, replyTemplateId, jobLink }) => {
    const admin = createAdminClient();
    const { data: e } = await admin.from("external_campaigns").select("id, workspace_id").eq("id", id).maybeSingle();
    if (!e) throw new UserFacingError("Campaign not found");
    const { user, workspace } = await requireWorkspace("manager", e.workspace_id as string);
    if (replyTemplateId) {
      const { data: t } = await admin.from("templates").select("id").eq("id", replyTemplateId).eq("workspace_id", workspace.id).maybeSingle();
      if (!t) throw new UserFacingError("That template isn't in this workspace");
    }
    check(await admin.from("external_campaigns").update({ audience, ai_brief: aiBrief, reply_template_id: replyTemplateId, job_link: jobLink || null }).eq("id", id));
    await audit({ workspaceId: workspace.id, actorId: user.id, action: "instantly_campaign.updated", entityType: "external_campaign", entityId: id });
    return { ok: true };
  },
);

/** Default quick reply and job link of a foxaim campaign (set from the Unibox side panel). */
export const updateCampaignReplySettings = action(
  z.object({ id: z.string().uuid(), replyTemplateId: z.string().uuid().nullable(), jobLink: z.string().trim().max(500).nullable() }),
  async ({ id, replyTemplateId, jobLink }) => {
    const admin = createAdminClient();
    const { data: k } = await admin.from("campaigns").select("id, workspace_id").eq("id", id).maybeSingle();
    if (!k) throw new UserFacingError("Campaign not found");
    const { user, workspace } = await requireWorkspace("manager", k.workspace_id as string);
    if (replyTemplateId) {
      const { data: t } = await admin.from("templates").select("id").eq("id", replyTemplateId).eq("workspace_id", workspace.id).maybeSingle();
      if (!t) throw new UserFacingError("That template isn't in this workspace");
    }
    check(await admin.from("campaigns").update({ reply_template_id: replyTemplateId, job_link: jobLink || null }).eq("id", id));
    await audit({ workspaceId: workspace.id, actorId: user.id, action: "campaign.reply_settings_updated", entityType: "campaign", entityId: id });
    return { ok: true };
  },
);

/** Whether this person was added to Dover (workspaces with a Dover key). */
export const getDoverStatus = action(z.object({ conversationId: z.string().uuid() }), async ({ conversationId }) => {
  const { conv } = await loadConversation(conversationId, "viewer");
  return doverStatus(conv.id as string);
});

/** Finds or adds the person in Dover (the job in their campaign's job link), with the conversation as a note. */
export const addToDover = action(z.object({ conversationId: z.string().uuid() }), async ({ conversationId }) => {
  const { conv, user, workspace } = await loadConversation(conversationId, "member");
  await enforceRateLimit(`dover:${user.id}`, 10, 60);
  const r = await addConversationToDover(conv.id as string);
  if (!r.connected) throw new UserFacingError("Dover isn't connected for this workspace (Settings → Replies)");
  await audit({ workspaceId: workspace.id, actorId: user.id, action: "conversation.dover_add", entityType: "conversation", entityId: conv.id as string, metadata: { status: r.status } });
  return r;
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
  const { supabase, conv, user } = await loadConversation(conversationId, "member");
  check(await supabase.from("conversations").update(status === "archived" ? { status, unread_count: 0 } : { status }).eq("id", conv.id));
  // Archiving is "acknowledge": handled without a reply. The Slack message says so.
  if (status === "archived") {
    await clearDraft(conv.id as string);
    await refreshReplyAlert(conv.id as string, "acknowledged", await displayName(user.id)).catch(() => undefined);
  }
  revalidatePath("/unibox");
  return { ok: true };
});

/** Moves RecruiterBrain's planned follow-up on this conversation to another date (YYYY-MM-DD), or clears it (null). */
export const setReplyFollowUp = action(z.object({ conversationId: z.string().uuid(), on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Pick a date").nullable() }), async ({ conversationId, on }) => {
  const { conv, user, workspace } = await loadConversation(conversationId, "member");
  let changed: boolean;
  try {
    changed = await updateReplyFollowUp({ workspaceId: workspace.id, conversationId: conv.id as string, on });
  } catch (e) {
    throw new UserFacingError((e as Error).message);
  }
  if (!changed) throw new UserFacingError("Nothing is planned for this conversation anymore");
  await audit({ workspaceId: workspace.id, actorId: user.id, action: on ? "reply_plan.rescheduled" : "reply_plan.cleared", entityType: "conversation", entityId: conv.id as string, metadata: { on } });
  revalidatePath("/unibox");
  return { ok: true };
});

/**
 * Relationship memory on this conversation's person: the facts learned in this
 * workspace, and how many more RecruiterBrain knows from other workspaces.
 */
export const listMemory = action(z.object({ conversationId: z.string().uuid() }), async ({ conversationId }) => {
  const { conv, workspace } = await loadConversation(conversationId, "viewer");
  if (!conv.prospect_id) return { facts: [], elsewhere: 0 };
  const all = await activeFacts(conv.prospect_id as string);
  const facts = all.filter((f) => f.workspace_id === workspace.id).map((f) => ({ id: f.id, kind: f.kind, statement: f.statement, certainty: f.certainty, source: f.source, quote: f.quote, observed_at: f.observed_at, expires_at: f.expires_at }));
  return { facts, elsewhere: all.length - facts.length };
});

/** A teammate writes down something they learned about the person, for RecruiterBrain. */
export const addMemoryFact = action(
  z.object({ conversationId: z.string().uuid(), kind: z.enum(FACT_KINDS), statement: z.string().trim().min(3, "Write what you learned").max(300), expiresOn: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullable().optional() }),
  async ({ conversationId, kind, statement, expiresOn }) => {
    const { conv, user, workspace } = await loadConversation(conversationId, "member");
    if (!conv.prospect_id) throw new UserFacingError("This conversation isn't linked to a prospect");
    let id: string;
    try {
      id = await addFact({ workspaceId: workspace.id, prospectId: conv.prospect_id as string, kind, statement, userId: user.id, expiresOn: expiresOn ?? null });
    } catch (e) {
      throw new UserFacingError((e as Error).message);
    }
    await audit({ workspaceId: workspace.id, actorId: user.id, action: "memory.fact_added", entityType: "prospect", entityId: conv.prospect_id as string, metadata: { fact: id, kind } });
    return { id };
  },
);

/** Removes a wrong fact (learned in this workspace) from RecruiterBrain's memory. */
export const forgetMemoryFact = action(z.object({ conversationId: z.string().uuid(), factId: z.string().uuid() }), async ({ conversationId, factId }) => {
  const { conv, user, workspace } = await loadConversation(conversationId, "member");
  if (!(await retractFact({ workspaceId: workspace.id, factId, userId: user.id }))) throw new UserFacingError("That fact is already gone");
  await audit({ workspaceId: workspace.id, actorId: user.id, action: "memory.fact_retracted", entityType: "prospect", entityId: (conv.prospect_id as string | null) ?? factId, metadata: { fact: factId } });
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

/** The enrollment a move from the Unibox starts from (see enrollmentFor). */
const moveSource = enrollmentFor;

const moveTarget = z.object({ conversationId: z.string().uuid() });

/** What the Unibox's "Move to campaign" dialog needs: the campaign they'd leave and the campaigns they can go to. */
export const loadMoveOptions = action(moveTarget, async ({ conversationId }) => {
  const { workspace, conv } = await loadConversation(conversationId, "member");
  if (!conv.prospect_id) return { source: null, targets: [] };
  const source = await moveSource(workspace.id, conv.prospect_id as string, conv.account_id as string | null);
  const [targets, route] = source ? await Promise.all([loadHandoffTargets(workspace.company_id, source.campaignId), suggestedRoute(source.campaignId)]) : [[], []];
  return { source: source ? { campaignName: source.campaignName } : null, targets, route };
});

/**
 * Sends the person in this conversation down their campaign's suggested route
 * (the hand-off step's campaign plus its relationship owner, e.g. Andy intro),
 * right away: pressing the button is the approval.
 */
export const handOffConversation = action(moveTarget, async ({ conversationId }) => {
  const { workspace, user, conv } = await loadConversation(conversationId, "member");
  if (!conv.prospect_id) throw new UserFacingError("This conversation isn't linked to a lead");
  const source = await moveSource(workspace.id, conv.prospect_id as string, conv.account_id as string | null);
  if (!source) throw new UserFacingError("This person isn't in a campaign yet");
  await enforceRateLimit(`handoff-move:${user.id}`, 60, 60);
  const r = await sendToSuggestedRoute({ workspaceId: workspace.id, userId: user.id, campaignProspectId: source.campaignProspectId });
  if (!r.sent.length) throw new UserFacingError(r.errors.join("; ") || "Nothing was sent");
  revalidatePath("/handoffs");
  return { sent: r.sent, errors: r.errors };
});

/**
 * Moves the person in this conversation to one or more other campaigns. Each
 * target is queued on the Hand-offs page for approval, like moves from a
 * campaign's Prospects tab.
 */
export const moveConversationLead = action(
  moveTarget.extend({ targetIds: z.array(z.string().uuid()).min(1, "Choose at least one campaign").max(5), note: z.string().trim().max(500).optional() }),
  async ({ conversationId, targetIds, note }) => {
    const { workspace, user, conv } = await loadConversation(conversationId, "member");
    if (!conv.prospect_id) throw new UserFacingError("This conversation isn't linked to a lead");
    const source = await moveSource(workspace.id, conv.prospect_id as string, conv.account_id as string | null);
    if (!source) throw new UserFacingError("This person isn't in a campaign yet. Add them to one from Prospects instead.");
    const allowed = new Set((await loadHandoffTargets(workspace.company_id, source.campaignId)).map((t) => t.id));
    if (!targetIds.every((t) => allowed.has(t))) throw new UserFacingError("You can only move leads to open campaigns you manage in this company");
    await enforceRateLimit(`handoff-move:${user.id}`, 60, 60);
    const r = await queueManualHandoffs({ workspaceId: workspace.id, userId: user.id, campaignProspectIds: [source.campaignProspectId], targetIds, note });
    await audit({ workspaceId: workspace.id, actorId: user.id, action: "handoff.move_requested", entityType: "campaign", entityId: source.campaignId, metadata: { targets: targetIds, queued: r.queued, already: r.alreadyQueued, skipped: r.skipped, conversation_id: conversationId } });
    revalidatePath("/handoffs");
    return { queued: r.queued, alreadyQueued: r.alreadyQueued, skipped: r.skipped, from: source.campaignName };
  },
);
