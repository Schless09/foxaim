"use server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { action, UserFacingError } from "@/lib/actions";
import { requireWorkspace } from "@/lib/auth/context";
import { createAdminClient } from "@/lib/supabase/admin";
import { enforceRateLimit } from "@/lib/rate-limit";
import { audit } from "@/lib/audit";
import { executeJob, advanceCampaignProspect } from "@/lib/engine/executor";
import { DEFER_REASON_LABELS } from "@/lib/engine/safety";
import { approve, draftForReply, loadDraft, recordDraftDecision, regenerate, rerunRecruiterBrain, replyContextMissing, supersede } from "@/lib/campaigns/drafts";
import { PLAYS, PLAY_LABEL } from "@/lib/intel/insights";
import { rerunReplyBrain } from "@/lib/campaigns/recruiter-brain-replies";
import type { ReplyPlay } from "@/lib/campaigns/recruiter-brain-plays";
import { unsuppressEverywhere } from "@/lib/people";
import type { SendingJob } from "@/lib/db/types";

/** Loads a draft and checks the caller's role in ITS workspace (members can review drafts, like Unibox replies). */
async function loadForReview(draftId: string) {
  const d = await loadDraft(draftId);
  if (!d) throw new UserFacingError("Draft not found");
  const ctx = await requireWorkspace("member", d.workspace_id);
  if (d.status !== "pending") throw new UserFacingError("This draft was already handled");
  return { ...ctx, d };
}

const refresh = () => {
  revalidatePath("/drafts");
  revalidatePath("/unibox");
};

export const approveDraft = action(
  z.object({ draftId: z.string().uuid(), subject: z.string().trim().max(200).nullable(), body: z.string().trim().min(1, "The message is empty").max(8000) }),
  async ({ draftId, subject, body }) => {
    const { d, user, workspace } = await loadForReview(draftId);
    await enforceRateLimit(`draft:${user.id}`, 60, 60);
    if (d.action === "email" && !subject) throw new UserFacingError("Add a subject");
    let r: { jobId: string; immediate: boolean };
    try {
      r = await approve(d, { subject: d.channel === "email" || d.action === "inmail" ? subject : null, body }, user.id);
    } catch (e) {
      throw new UserFacingError((e as Error).message);
    }
    await audit({ workspaceId: workspace.id, actorId: user.id, action: "ai_draft.approved", entityType: "ai_draft", entityId: d.id, metadata: { edited: body !== d.body || subject !== d.subject } });
    await recordDraftDecision(d, "approved", user.id);
    refresh();
    if (!r.immediate) return { outcome: "queued" as const };
    // Reply drafts go out now, through the same safety gate as a typed reply.
    const res = await executeJob(r.jobId);
    const admin = createAdminClient();
    if (res.outcome === "succeeded" || res.outcome === "simulated") {
      await admin.from("ai_drafts").update({ status: "sent" }).eq("id", d.id);
      return { outcome: res.outcome };
    }
    if (res.outcome === "unknown") return { outcome: "unknown" as const };
    await admin.from("ai_drafts").update({ status: "failed", error: res.detail ?? "not sent" }).eq("id", d.id);
    throw new UserFacingError(DEFER_REASON_LABELS[res.detail ?? ""] ?? res.detail ?? "Message not sent");
  },
);

/** Discarding a step draft skips that step for the prospect; the sequence continues. */
export const discardDraft = action(z.object({ draftId: z.string().uuid() }), async ({ draftId }) => {
  const { d, user, workspace } = await loadForReview(draftId);
  const admin = createAdminClient();
  const { data } = await admin.from("ai_drafts").update({ status: "discarded", decided_by: user.id, decided_at: new Date().toISOString() }).eq("id", d.id).eq("status", "pending").select("id");
  if (!data?.length) throw new UserFacingError("This draft was already handled");
  if (d.decision_id) await admin.from("outreach_decisions").update({ status: "replaced" }).eq("id", d.decision_id);
  if (d.source === "step" && d.campaign_prospect_id) {
    await admin.from("campaign_prospects").update({ last_error: null }).eq("id", d.campaign_prospect_id);
    await advanceCampaignProspect({ job: { campaign_prospect_id: d.campaign_prospect_id, action: d.action } as SendingJob }, {});
  }
  await audit({ workspaceId: workspace.id, actorId: user.id, action: "ai_draft.discarded", entityType: "ai_draft", entityId: d.id });
  await recordDraftDecision(d, "discarded", user.id);
  refresh();
  return { ok: true };
});

export const regenerateDraft = action(z.object({ draftId: z.string().uuid(), guidance: z.string().trim().max(500).nullable() }), async ({ draftId, guidance }) => {
  const { d, user } = await loadForReview(draftId);
  await enforceRateLimit(`draft-regen:${user.id}`, 20, 600);
  try {
    // A RecruiterBrain reply draft keeps its play: only the wording changes.
    if (d.reply_plan_id && d.play && d.play !== "wait" && d.play !== "skip") {
      const out = await rerunReplyBrain({ planId: d.reply_plan_id, play: d.play as Exclude<ReplyPlay, "none">, extra: guidance || null, draftId: d.id, userId: user.id });
      if (out !== "drafted") throw new Error("RecruiterBrain couldn't write it right now. Try again in a minute.");
    } else await regenerate(d, guidance || null);
  } catch (e) {
    throw new UserFacingError((e as Error).message);
  }
  refresh();
  return { ok: true };
});

const playOutcome = (o: string) =>
  o === "drafted" ? "New draft ready" : o === "held" ? "The AI will look again on the date it set" : o === "skipped" ? "Skipped for this campaign" : o === "handed_off" ? "Queued on the Hand-offs page for approval" : o === "off" ? "AI drafting is off on this deployment" : "The AI couldn't write it right now: it retries shortly";

/** A person picks another play for a pending "RecruiterBrain picks the play" draft. */
export const changeDraftPlay = action(z.object({ draftId: z.string().uuid(), play: z.enum(PLAYS) }), async ({ draftId, play }) => {
  const { d, user, workspace } = await loadForReview(draftId);
  if (play === "suppress") throw new UserFacingError("Suppression comes from the person asking to stop, not from a draft");
  if (d.play === play) throw new UserFacingError(`This draft is already a ${PLAY_LABEL[play].toLowerCase()}`);
  if (d.source === "reply" && d.reply_plan_id) {
    // A RecruiterBrain reply: rewrite it for another play (the future action is planned again with it).
    if (play === "wait" || play === "skip") throw new UserFacingError("To not reply, discard the draft: the planned follow-up stays.");
    await enforceRateLimit(`draft-regen:${user.id}`, 20, 600);
    let out: string;
    try {
      out = await rerunReplyBrain({ planId: d.reply_plan_id, play, draftId: d.id, userId: user.id });
    } catch (e) {
      throw new UserFacingError((e as Error).message);
    }
    await audit({ workspaceId: workspace.id, actorId: user.id, action: "ai_draft.play_changed", entityType: "ai_draft", entityId: d.id, metadata: { from: d.play ?? null, to: play } });
    refresh();
    return { message: out === "drafted" ? "New draft ready" : "RecruiterBrain couldn't write it right now. Try again in a minute." };
  }
  if (d.source !== "step" || !d.campaign_prospect_id || !d.step_id) throw new UserFacingError("Only campaign step drafts have a play");
  await enforceRateLimit(`draft-regen:${user.id}`, 20, 600);
  let out: string;
  try {
    out = await rerunRecruiterBrain({ workspaceId: d.workspace_id, campaignProspectId: d.campaign_prospect_id, stepId: d.step_id, play, userId: user.id, replacing: { draftId: d.id, decisionId: d.decision_id ?? null } });
  } catch (e) {
    throw new UserFacingError((e as Error).message);
  }
  await audit({ workspaceId: workspace.id, actorId: user.id, action: "ai_draft.play_changed", entityType: "ai_draft", entityId: d.id, metadata: { from: d.play ?? null, to: play } });
  refresh();
  return { message: playOutcome(out) };
});

/** Overrides RecruiterBrain's "wait", "skip" or "suppress" for one lead: it decides again with the chosen play. */
export const overrideHeldPlay = action(z.object({ decisionId: z.string().uuid(), play: z.enum(PLAYS) }), async ({ decisionId, play }) => {
  const admin = createAdminClient();
  const { data: dec } = await admin.from("outreach_decisions").select("id, workspace_id, campaign_prospect_id, step_id, prospect_id, play, status").eq("id", decisionId).maybeSingle();
  if (!dec) throw new UserFacingError("Decision not found");
  const { user, workspace } = await requireWorkspace("member", dec.workspace_id as string);
  if (play === "suppress") throw new UserFacingError("Suppression comes from the person asking to stop");
  if (!["waiting", "skipped"].includes(dec.status as string)) throw new UserFacingError("RecruiterBrain already looked at this lead again");
  await enforceRateLimit(`draft-regen:${user.id}`, 20, 600);
  if (dec.play === "suppress") {
    // A person decided RecruiterBrain was wrong: they never asked to stop. Lift it everywhere first.
    await unsuppressEverywhere(dec.prospect_id as string);
    await audit({ workspaceId: workspace.id, actorId: user.id, action: "prospect.unsuppressed", entityType: "prospect", entityId: dec.prospect_id as string, metadata: { decisionId } });
  }
  let out: string;
  try {
    out = await rerunRecruiterBrain({ workspaceId: workspace.id, campaignProspectId: dec.campaign_prospect_id as string, stepId: dec.step_id as string, play, userId: user.id, replacing: { decisionId } });
  } catch (e) {
    throw new UserFacingError((e as Error).message);
  }
  await audit({ workspaceId: workspace.id, actorId: user.id, action: "ai_play.overridden", entityType: "outreach_decision", entityId: decisionId, metadata: { to: play } });
  refresh();
  return { message: playOutcome(out) };
});

/** "Draft with AI" in the Unibox: a suggested answer to the conversation, on demand. */
export const draftReplyNow = action(z.object({ conversationId: z.string().uuid(), guidance: z.string().trim().max(500).nullable().optional() }), async ({ conversationId, guidance }) => {
  const admin = createAdminClient();
  const { data: conv } = await admin.from("conversations").select("id, workspace_id, prospect_id, campaign_id").eq("id", conversationId).maybeSingle();
  if (!conv) throw new UserFacingError("Conversation not found");
  const { user } = await requireWorkspace("member", conv.workspace_id as string);
  if (!conv.prospect_id) throw new UserFacingError("AI drafts need a prospect linked to this conversation");
  const blocked = await replyContextMissing(conv.workspace_id as string, (conv.campaign_id as string | null) ?? null);
  if (blocked) throw new UserFacingError(blocked);
  await enforceRateLimit(`draft-regen:${user.id}`, 20, 600);
  const { data: rc } = await admin.from("reply_classifications").select("id, intent, summary").eq("conversation_id", conv.id).order("created_at", { ascending: false }).limit(1);
  const id = await draftForReply({ workspaceId: conv.workspace_id as string, conversationId: conv.id as string, prospectId: conv.prospect_id as string, classificationId: (rc?.[0]?.id as string) ?? null, intent: (rc?.[0]?.intent as string) ?? null, summary: (rc?.[0]?.summary as string) ?? null, extra: guidance ?? null });
  if (!id) throw new UserFacingError("The AI couldn't write a draft right now. Check that drafting is configured, then try again.");
  refresh();
  return { draftId: id };
});

/** Dismisses the pending suggestion for a conversation (no message is sent). */
export const dismissReplyDrafts = action(z.object({ conversationId: z.string().uuid() }), async ({ conversationId }) => {
  const admin = createAdminClient();
  const { data: conv } = await admin.from("conversations").select("id, workspace_id").eq("id", conversationId).maybeSingle();
  if (!conv) throw new UserFacingError("Conversation not found");
  await requireWorkspace("member", conv.workspace_id as string);
  await supersede({ conversationId, source: "reply" });
  refresh();
  return { ok: true };
});
