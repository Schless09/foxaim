import "server-only";
/**
 * Lifecycle of AI-drafted messages: create (campaign step or reply), approve,
 * discard, regenerate, supersede. An approved draft becomes an ordinary
 * sending_job, so the safety gate, limits and audit log apply unchanged.
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";
import { notifyWorkspace, recordActivity } from "@/lib/audit";
import { draftMessage, drafterMode, type Draft, type DraftInput, type HistoryItem } from "@/lib/ai/drafter";
import { askRecruiterBrain, type BrainDecision } from "@/lib/ai/recruiter-brain";
import { buildProspectContext, renderProspectContext, type ProspectContext } from "@/lib/intel/context";
import { loadInsights, renderInsights, PLAY_LABEL, type Play } from "@/lib/intel/insights";
import { normalizeEmail } from "@/lib/email/address";
import { handedOffNote, handoffDestinationName, ownerDestinationName, queueHandoff } from "@/lib/handoffs";
import { routesToOwner } from "@/lib/handoffs/shared";
import { hasWrittenToUs, suppressEverywhere } from "@/lib/people";
import { liveConversationElsewhere, liveNote } from "@/lib/people/policy";
import { memoryFor } from "@/lib/people/memory";
import { assessmentToRow } from "./recruiter-brain-assessment";
import type { Campaign, CampaignProspect, CampaignStep, Prospect } from "@/lib/db/types";

export const REPLY_DRAFT_GUIDANCE =
  "Answer their reply helpfully and briefly, using only what you know from the campaign and the conversation. If they're interested, suggest a short call. If they asked something you can't answer from the information given, say you'll follow up and set needs_review.";
/** Cap on drafts generated per engine tick, so model calls never eat the whole tick. */
export const MAX_DRAFTS_PER_TICK = 10;

export type DraftRow = {
  id: string; workspace_id: string; source: "step" | "reply"; channel: "linkedin" | "email"; action: string; account_id: string; email_account_id: string | null;
  conversation_id: string | null; prospect_id: string; campaign_id: string | null; campaign_prospect_id: string | null; step_id: string | null;
  reply_classification_id: string | null; subject: string | null; body: string; status: string; job_id: string | null;
  decision_id?: string | null; play?: string | null;
  /** RecruiterBrain reply drafts: the plan they belong to (reply_plans). */
  reply_plan_id?: string | null;
};

const name = (p: { first_name?: string | null; last_name?: string | null } | null) => (p ? [p.first_name, p.last_name].filter(Boolean).join(" ") || null : null);

/** The conversation so far, across LinkedIn and email, oldest first. */
export async function loadHistory(workspaceId: string, prospectId: string, accountId: string, conversationId?: string | null): Promise<HistoryItem[]> {
  const admin = createAdminClient();
  const items: HistoryItem[] = [];
  let convId = conversationId ?? null;
  if (!convId) {
    const { data: p } = await admin.from("prospects").select("provider_id").eq("id", prospectId).single();
    if (p?.provider_id) {
      const { data: c } = await admin.from("conversations").select("id").eq("account_id", accountId).eq("attendee_provider_id", p.provider_id).maybeSingle();
      convId = (c?.id as string) ?? null;
    }
  }
  if (convId) {
    const { data: msgs } = await admin.from("messages").select("direction, body, sent_at").eq("conversation_id", convId).order("sent_at", { ascending: false }).limit(30);
    for (const m of msgs ?? []) items.push({ direction: m.direction as "inbound" | "outbound", channel: "linkedin", text: m.body as string, at: m.sent_at as string });
    const { data: ev } = await admin.from("inbox_events").select("detail, occurred_at").eq("conversation_id", convId).eq("kind", "email_received").limit(20);
    for (const e of ev ?? []) {
      const d = e.detail as { subject?: string; snippet?: string };
      if (d.snippet) items.push({ direction: "inbound", channel: "email", text: d.snippet, subject: d.subject ?? null, at: e.occurred_at as string });
    }
  }
  // Emails we sent (the stored, final text). LinkedIn messages are already in `messages`.
  const { data: jobs } = await admin
    .from("sending_jobs")
    .select("rendered_subject, rendered_message, completed_at")
    .eq("workspace_id", workspaceId)
    .eq("prospect_id", prospectId)
    .eq("action", "email")
    .eq("status", "succeeded")
    .order("completed_at", { ascending: false })
    .limit(10);
  for (const j of jobs ?? []) if (j.rendered_message) items.push({ direction: "outbound", channel: "email", text: j.rendered_message as string, subject: j.rendered_subject as string | null, at: j.completed_at as string });
  return items.filter((i) => i.text?.trim()).sort((a, b) => a.at.localeCompare(b.at)).slice(-20);
}

/** The workspace's AI knowledge (Settings). */
export async function knowledgeOf(workspaceId: string): Promise<string | null> {
  const { data } = await createAdminClient().from("workspace_settings").select("ai_knowledge").eq("workspace_id", workspaceId).maybeSingle();
  return (data?.ai_knowledge as string) || null;
}

export async function senderOf(accountId: string, emailAccountId: string | null) {
  const admin = createAdminClient();
  const { data: a } = await admin.from("linkedin_accounts").select("display_name, headline").eq("id", accountId).single();
  let display = (a?.display_name as string) ?? null;
  if (!display && emailAccountId) {
    const { data: m } = await admin.from("email_accounts").select("display_name, email_address").eq("id", emailAccountId).single();
    display = (m?.display_name as string) ?? (m?.email_address as string) ?? null;
  }
  return { name: display, headline: (a?.headline as string) ?? null };
}

export const HANDOFF_CHECK_GUIDANCE =
  "They accepted the invitation and haven't replied. Hand them off for the pitch if the timing fits, for them and for their company. Otherwise ask who they'd recommend (best when they recently moved from a relevant team), check in with no ask, wait, or skip.";

/** What the AI is told this step is for: the step's instructions, or on a hand-off check its guidance. */
export const stepInstructions = (step: Pick<CampaignStep, "action" | "body" | "ai_instructions">) =>
  step.action === "handoff" ? step.ai_instructions?.trim() || HANDOFF_CHECK_GUIDANCE : step.body;

/** The action a step's AI draft is sent as: a hand-off check writes a LinkedIn message from the same sender. */
export const draftAction = (step: Pick<CampaignStep, "action">) => (step.action === "handoff" ? "message" : step.action);

/** Builds the drafter input for a campaign step. */
async function stepInput(c: Campaign, step: CampaignStep, cp: CampaignProspect, p: Prospect, extra?: string | null, profile?: string | null): Promise<DraftInput> {
  const { data: rc } = await createAdminClient().from("reply_classifications").select("intent, summary").eq("prospect_id", p.id).order("created_at", { ascending: false }).limit(1);
  return {
    kind: step.action === "email" ? "email" : step.action === "inmail" ? "inmail" : "message",
    channel: step.action === "email" ? "email" : "linkedin",
    instructions: stepInstructions(step),
    extra,
    sender: await senderOf(cp.assigned_account_id!, step.action === "email" ? c.email_account_id : null),
    prospect: { name: name(p), company: p.company, title: p.job_title, headline: p.headline },
    profile: profile ?? null,
    campaign: { name: c.name, description: c.description, brief: c.ai_brief },
    knowledge: await knowledgeOf(c.workspace_id),
    history: await loadHistory(c.workspace_id, p.id, cp.assigned_account_id!),
    reply: rc?.[0] ? { intent: rc[0].intent as string, summary: rc[0].summary as string | null } : null,
    today: new Date().toISOString().slice(0, 10),
  };
}

export type StepDraftOutcome = "waiting" | "drafted" | "retry" | "off" | "held" | "skipped" | "handed_off";

/** The prospect's context for a step; null if it couldn't be built (the draft goes ahead without it). */
async function contextFor(c: Campaign, step: Pick<CampaignStep, "action" | "body" | "ai_instructions">, cp: CampaignProspect, p: Prospect, refresh: boolean): Promise<ProspectContext | null> {
  try {
    return await buildProspectContext({ workspaceId: c.workspace_id, prospect: p, campaign: { id: c.id, name: c.name }, stepBodies: [stepInstructions(step)], accountId: cp.assigned_account_id, refresh });
  } catch (e) {
    logger.warn("drafts.context_failed", { cp: cp.id, error: (e as Error).message });
    return null;
  }
}

/**
 * The prospect context for the prompt, plus where a handed-off lead came from
 * and what the check there decided (so the relationship owner's AI builds on it).
 */
async function profileFor(ctx: ProspectContext | null, cp: Pick<CampaignProspect, "id">, now: Date): Promise<string | null> {
  const note = await handedOffNote(cp.id).catch((e) => {
    logger.warn("drafts.handoff_note_failed", { cp: cp.id, error: (e as Error).message });
    return null;
  });
  const rendered = ctx ? renderProspectContext(ctx, now) : null;
  return [rendered, note].filter(Boolean).join("\n") || null;
}

export async function insightsFor(workspaceId: string, ctx: ProspectContext | null): Promise<string | null> {
  try {
    return renderInsights(await loadInsights(createAdminClient(), workspaceId), ctx?.segment);
  } catch (e) {
    logger.warn("drafts.insights_failed", { workspace: workspaceId, error: (e as Error).message });
    return null;
  }
}

/** The sender sees the live conversation elsewhere on the draft, next to anything else worth checking. */
export const withElsewhere = (reviewReason: string | null | undefined, elsewhere: string | null | undefined) =>
  [elsewhere ? `Heads-up: ${elsewhere}.` : null, reviewReason?.trim() || null].filter(Boolean).join(" ") || null;

const shortDate = (iso: string) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });

/**
 * A step with ai_mode = 'smart': RecruiterBrain picks the play from the prospect's full
 * context (their profile is read again when missing or stale) and what has
 * worked, then writes the message for it. Message plays wait on the Drafts
 * page like any AI draft. "wait" parks the lead on this step until the revisit
 * date (a timing signal can wake them sooner); "skip" ends the lead in this
 * campaign. Nothing is ever sent without a person's approval.
 */
export async function recruiterBrainForStep(c: Campaign, step: CampaignStep, cp: CampaignProspect, p: Prospect, opts: { forcedPlay?: Play | null; userId?: string | null; now?: Date } = {}): Promise<StepDraftOutcome> {
  const admin = createAdminClient();
  const now = opts.now ?? new Date();
  const handoff = step.action === "handoff" ? await handoffCheck(c, step, cp, p, opts) : null;
  if (handoff && "done" in handoff) return handoff.done;
  const { data: pending } = await admin.from("ai_drafts").select("id").eq("campaign_prospect_id", cp.id).eq("step_id", step.id).eq("status", "pending").maybeSingle();
  if (pending) {
    await admin.from("campaign_prospects").update({ next_action_at: null }).eq("id", cp.id);
    return "waiting";
  }
  // Back from a wait: that decision is history now.
  await admin.from("outreach_decisions").update({ status: "woken", woken_at: now.toISOString(), woken_by: "revisit" }).eq("campaign_prospect_id", cp.id).eq("step_id", step.id).eq("status", "waiting");

  const ctx = await contextFor(c, step, cp, p, true);
  if (ctx?.companyPending && !opts.forcedPlay) {
    // Their company is next in line for research: decide once the brief is in.
    await admin.from("campaign_prospects").update({ last_error: "Looking up their company before RecruiterBrain decides", next_action_at: new Date(now.getTime() + 2 * 60_000).toISOString() }).eq("id", cp.id);
    return "retry";
  }
  const live = await liveConversationElsewhere(p.id, c.workspace_id, now);
  const elsewhere = live ? liveNote(live) : null;
  const decision = await askRecruiterBrain({
    ...(await stepInput(c, step, cp, p, null, await profileFor(ctx, cp, now))),
    elsewhere,
    memory: await memoryFor(p.id, c.workspace_id, now),
    insights: await insightsFor(c.workspace_id, ctx),
    forcedPlay: opts.forcedPlay ?? null,
    monthsInRole: ctx?.facts.monthsAtCompany ?? ctx?.facts.monthsInRole ?? null,
    handoffTo: handoff?.destination ?? null,
    ownerTo: handoff?.owner ?? null,
  });
  if (!decision) {
    const off = drafterMode() === "off";
    await admin
      .from("campaign_prospects")
      .update(off ? { status: "paused", last_error: "AI drafting is not configured (OPENAI_API_KEY)", next_action_at: null } : { last_error: "RecruiterBrain couldn't pick a play, retrying", next_action_at: new Date(now.getTime() + 30 * 60_000).toISOString() })
      .eq("id", cp.id);
    return off ? "off" : "retry";
  }
  return applyBrainDecision(c, step, cp, p, decision, ctx, { forced: !!opts.forcedPlay, now, steps: handoff?.steps, elsewhere });
}

/**
 * A hand-off step with "RecruiterBrain checks first". Leads RecruiterBrain shouldn't judge go
 * straight to queueHandoff, which skips or queues them exactly as without the
 * check: a removed or do-not-contact lead, or one who replied. A person who
 * chose "Hand off" needs no AI call either. Otherwise returns where a pitch
 * would go and the campaign's steps (for queueing the hand-off).
 */
async function handoffCheck(c: Campaign, step: CampaignStep, cp: CampaignProspect, p: Prospect, opts: { forcedPlay?: Play | null; userId?: string | null; now?: Date }): Promise<{ done: StepDraftOutcome } | { destination: string; owner: string | null; steps: CampaignStep[] }> {
  const admin = createAdminClient();
  const { data } = await admin.from("campaign_steps").select("*").eq("campaign_id", c.id).order("position");
  const steps = (data ?? []) as CampaignStep[];
  if (p.deleted_at || p.do_not_contact || cp.replied_at) {
    await queueHandoff(c, steps, step, cp);
    return { done: "skipped" };
  }
  if (opts.forcedPlay === "pitch") {
    await admin.from("outreach_decisions").update({ status: "woken", woken_at: (opts.now ?? new Date()).toISOString(), woken_by: "revisit" }).eq("campaign_prospect_id", cp.id).eq("step_id", step.id).eq("status", "waiting");
    const d: BrainDecision = { play: "pitch", reason: "Chosen by a person.", revisitAfterDays: null, draft: null, model: "person" };
    return { done: await applyBrainDecision(c, step, cp, p, d, null, { forced: true, now: opts.now ?? new Date(), steps }) };
  }
  return { destination: await handoffDestinationName(step), owner: await ownerDestinationName(step), steps };
}

/** Pure: a re-engage for someone who never wrote to the team becomes a flagged check in. */
export function reengageWithoutHistory(d: BrainDecision): BrainDecision {
  const flag = "Check: written as a re-engage, but they've never written to the team. Remove anything implying an earlier conversation";
  return {
    ...d,
    play: "check_in",
    reason: `Check in, not a re-engage (they haven't written to us): ${d.reason}`.slice(0, 500),
    draft: d.draft ? { ...d.draft, needsReview: true, reviewReason: [flag, d.draft.reviewReason].filter(Boolean).join(". ").slice(0, 500) } : d.draft,
  };
}

async function applyBrainDecision(c: Campaign, step: CampaignStep, cp: CampaignProspect, p: Prospect, d: BrainDecision, ctx: ProspectContext | null, o: { forced: boolean; now: Date; steps?: CampaignStep[]; elsewhere?: string | null }): Promise<StepDraftOutcome> {
  const admin = createAdminClient();
  // Suppression must come from the person: without anything they wrote to us, it's only a skip here.
  if (d.play === "suppress" && !(await hasWrittenToUs(p.id))) d = { ...d, play: "skip", reason: `Not suppressed (they haven't written to us): ${d.reason}`.slice(0, 500) };
  // Re-engaging picks up a conversation: with no word from them ever, it's a check in, and the
  // draft is flagged so a person removes any "since we last spoke". A person choosing it may know better.
  if (d.play === "reengage" && !o.forced && !(await hasWrittenToUs(p.id))) d = reengageWithoutHistory(d);
  const handsOff = step.action === "handoff" && d.play === "pitch";
  // Kept warm on a hand-off check with a relationship owner: the owner campaign takes the lead.
  const routes = routesToOwner(step, d.play);
  const revisitAt = d.play === "wait" ? new Date(o.now.getTime() + (d.revisitAfterDays ?? 90) * 86400_000).toISOString() : null;
  const { data: row, error } = await admin
    .from("outreach_decisions")
    .insert({
      workspace_id: c.workspace_id, campaign_id: c.id, campaign_prospect_id: cp.id, step_id: step.id, prospect_id: p.id, account_id: cp.assigned_account_id,
      play: d.play, reason: d.reason, revisit_at: revisitAt, status: handsOff ? "handed_off" : routes ? "routed" : d.draft ? "drafted" : d.play === "wait" ? "waiting" : "skipped",
      segment: { tenure: ctx?.segment.tenure ?? "unknown", seniority: ctx?.segment.seniority ?? "unknown", months_in_role: ctx?.facts.monthsInRole ?? null, months_at_company: ctx?.facts.monthsAtCompany ?? null, raise: ctx?.segment.raise ?? "unknown" },
      company: ctx?.company ? { ...ctx.company, openRoles: ctx.openRoles ?? null } : null,
      forced: o.forced, model: d.model, assessment: assessmentToRow(d.assessment ?? null),
    })
    .select("id")
    .single();
  if (error) throw new Error(`decision insert failed: ${error.message}`);
  const decisionId = (row as { id: string }).id;
  const who = name(p) ?? "A prospect";

  if (handsOff) {
    await queueHandoff(c, o.steps ?? [], step, cp, { decisionId, reason: o.forced ? null : d.reason });
    return "handed_off";
  }
  if (routes) {
    const why = `${PLAY_LABEL[d.play]}${d.play === "wait" && revisitAt ? ` (until ${shortDate(revisitAt)})` : ""}: ${o.forced ? "chosen by a person" : d.reason}`;
    await queueHandoff(c, o.steps ?? [], step, cp, { decisionId, reason: why, toOwner: true });
    return "handed_off";
  }
  if (d.play === "wait") {
    await admin.from("campaign_prospects").update({ status: "in_progress", next_action_at: revisitAt, last_error: `RecruiterBrain is waiting until ${shortDate(revisitAt!)}: ${d.reason}`.slice(0, 500) }).eq("id", cp.id);
    await recordActivity({ workspaceId: c.workspace_id, kind: "ai_play_wait", title: `RecruiterBrain holds off on ${who} until ${shortDate(revisitAt!)} (${c.name}): ${d.reason}`.slice(0, 300), campaignId: c.id, prospectId: p.id });
    return "held";
  }
  if (d.play === "suppress") {
    await suppressEverywhere({ workspaceId: c.workspace_id, prospectId: p.id, reason: `RecruiterBrain: ${d.reason}`, except: [cp.id], name: who });
    await admin.from("campaign_prospects").update({ status: "skipped", next_action_at: null, last_error: `Suppressed everywhere by RecruiterBrain: ${d.reason}`.slice(0, 500) }).eq("id", cp.id);
    return "skipped";
  }
  if (d.play === "skip") {
    await admin.from("campaign_prospects").update({ status: "skipped", next_action_at: null, last_error: `Skipped by RecruiterBrain: ${d.reason}`.slice(0, 500) }).eq("id", cp.id);
    await recordActivity({ workspaceId: c.workspace_id, kind: "ai_play_skip", title: `RecruiterBrain skipped ${who} (${c.name}): ${d.reason}`.slice(0, 300), campaignId: c.id, prospectId: p.id });
    return "skipped";
  }
  const draft = d.draft!;
  const { data: inserted, error: draftErr } = await admin
    .from("ai_drafts")
    .insert({
      workspace_id: c.workspace_id, source: "step", channel: step.action === "email" ? "email" : "linkedin", action: draftAction(step), account_id: cp.assigned_account_id,
      email_account_id: step.action === "email" ? c.email_account_id : null, prospect_id: p.id, campaign_id: c.id, campaign_prospect_id: cp.id, step_id: step.id,
      subject: draft.subject, body: draft.body, ai_subject: draft.subject, ai_body: draft.body, review_reason: withElsewhere(draft.reviewReason, o.elsewhere), model: draft.model,
      status: "pending", decision_id: decisionId, play: d.play,
    })
    .select("id")
    .maybeSingle();
  if (draftErr && draftErr.code !== "23505") throw new Error(`draft insert failed: ${draftErr.message}`);
  if (inserted) await admin.from("outreach_decisions").update({ draft_id: (inserted as { id: string }).id }).eq("id", decisionId);
  await admin.from("campaign_prospects").update({ status: "in_progress", next_action_at: null, last_error: `AI draft (${PLAY_LABEL[d.play]}) waiting for review` }).eq("id", cp.id);
  return "drafted";
}

/**
 * A person picked another play for a pending RecruiterBrain draft, or overrode a wait
 * or skip: the old decision is replaced and RecruiterBrain decides again with that
 * play forced (a message play gives a new draft; wait or skip apply as usual).
 */
export async function rerunRecruiterBrain(args: { workspaceId: string; campaignProspectId: string; stepId: string; play: Play; userId: string; replacing: { draftId?: string | null; decisionId?: string | null } }): Promise<StepDraftOutcome> {
  const admin = createAdminClient();
  const [{ data: cp }, { data: step }] = await Promise.all([
    admin.from("campaign_prospects").select("*").eq("id", args.campaignProspectId).eq("workspace_id", args.workspaceId).single(),
    admin.from("campaign_steps").select("*").eq("id", args.stepId).eq("workspace_id", args.workspaceId).single(),
  ]);
  if (!cp || !step) throw new Error("The campaign step no longer exists");
  const [{ data: c }, { data: p }] = await Promise.all([
    admin.from("campaigns").select("*").eq("id", (cp as CampaignProspect).campaign_id).single(),
    admin.from("prospects").select("*").eq("id", (cp as CampaignProspect).prospect_id).single(),
  ]);
  if (!c || !p) throw new Error("The campaign step no longer exists");
  if ((p as Prospect).do_not_contact) throw new Error("This prospect is marked do not contact");
  const status = (cp as CampaignProspect).status;
  const fromSkip = status === "skipped" && !!args.replacing.decisionId;
  if (!fromSkip && !["pending", "in_progress"].includes(status)) throw new Error("This prospect is no longer active in the campaign");

  if (args.replacing.draftId) {
    const { data: gone } = await admin.from("ai_drafts").update({ status: "superseded", decided_by: args.userId, decided_at: new Date().toISOString() }).eq("id", args.replacing.draftId).eq("status", "pending").select("id");
    if (!gone?.length) throw new Error("This draft was already handled");
  }
  if (args.replacing.decisionId) await admin.from("outreach_decisions").update({ status: "replaced" }).eq("id", args.replacing.decisionId);
  if (fromSkip) await admin.from("campaign_prospects").update({ status: "in_progress", completed_at: null }).eq("id", args.campaignProspectId);
  return recruiterBrainForStep(c as Campaign, step as CampaignStep, { ...(cp as CampaignProspect), status: "in_progress" }, p as Prospect, { forcedPlay: args.play, userId: args.userId });
}

/**
 * Called by the scheduler for a due step with ai_mode. The draft always waits
 * for a person: nothing AI-written is sent without review.
 */
export async function draftForStep(c: Campaign, step: CampaignStep, cp: CampaignProspect, p: Prospect): Promise<StepDraftOutcome> {
  if (step.ai_mode === "smart") return recruiterBrainForStep(c, step, cp, p);
  const admin = createAdminClient();
  const { data: pending } = await admin.from("ai_drafts").select("id").eq("campaign_prospect_id", cp.id).eq("step_id", step.id).eq("status", "pending").maybeSingle();
  if (pending) {
    await admin.from("campaign_prospects").update({ next_action_at: null }).eq("id", cp.id);
    return "waiting";
  }
  // What's on record about them (no extra profile read for plain AI steps).
  const ctx = await contextFor(c, step, cp, p, false);
  const draft = await draftMessage(await stepInput(c, step, cp, p, null, await profileFor(ctx, cp, new Date())));
  if (!draft) {
    const off = drafterMode() === "off";
    await admin
      .from("campaign_prospects")
      .update(off ? { status: "paused", last_error: "AI drafting is not configured (OPENAI_API_KEY)", next_action_at: null } : { last_error: "AI draft failed, retrying", next_action_at: new Date(Date.now() + 30 * 60_000).toISOString() })
      .eq("id", cp.id);
    return off ? "off" : "retry";
  }
  const base = {
    workspace_id: c.workspace_id, source: "step", channel: step.action === "email" ? "email" : "linkedin", action: step.action, account_id: cp.assigned_account_id,
    email_account_id: step.action === "email" ? c.email_account_id : null, prospect_id: p.id, campaign_id: c.id, campaign_prospect_id: cp.id, step_id: step.id,
    subject: draft.subject, body: draft.body, ai_subject: draft.subject, ai_body: draft.body, review_reason: draft.reviewReason, model: draft.model,
  };

  const { error } = await admin.from("ai_drafts").insert({ ...base, status: "pending" });
  if (error && error.code !== "23505") throw new Error(`draft insert failed: ${error.message}`);
  await admin.from("campaign_prospects").update({ status: "in_progress", next_action_at: null, last_error: "AI draft waiting for review" }).eq("id", cp.id);
  return "drafted";
}

async function insertStepJob(c: Pick<Campaign, "id" | "workspace_id" | "email_account_id">, step: Pick<CampaignStep, "id" | "action" | "body" | "ai_instructions">, cp: Pick<CampaignProspect, "id" | "assigned_account_id">, p: Pick<Prospect, "id" | "provider_id" | "email">, key: string, subject: string | null, body: string): Promise<string | null> {
  const action = draftAction(step);
  const { data, error } = await createAdminClient()
    .from("sending_jobs")
    .insert({
      workspace_id: c.workspace_id, account_id: cp.assigned_account_id, action, idempotency_key: key, campaign_id: c.id, campaign_prospect_id: cp.id, step_id: step.id,
      prospect_id: p.id, target_provider_id: p.provider_id, template_body: `[AI instructions] ${stepInstructions(step)}`.slice(0, 8000), rendered_message: body, rendered_subject: subject,
      ...(action === "email" ? { email_account_id: c.email_account_id, target_email: normalizeEmail(p.email) } : {}),
      scheduled_at: new Date().toISOString(),
    })
    .select("id")
    .single();
  if (error) {
    if (error.code === "23505") return null; // already queued for this step
    throw new Error(`job insert failed: ${error.message}`);
  }
  return data.id as string;
}

/**
 * Suggested replies need something to answer from. A chat in a campaign needs the campaign's
 * AI context (the role, the pitch, the FAQs); a chat outside any campaign needs the workspace's
 * AI knowledge. Without it the model can only produce filler, so no reply is drafted.
 * Returns why drafting is blocked, or null when it may go ahead.
 */
export async function replyContextMissing(workspaceId: string, campaignId: string | null): Promise<string | null> {
  const admin = createAdminClient();
  if (campaignId) {
    const { data: camp } = await admin.from("campaigns").select("name, ai_brief").eq("id", campaignId).maybeSingle();
    if (camp && !(camp.ai_brief as string | null)?.trim())
      return `AI replies are off for "${camp.name}" until it has AI context. Add it on the campaign (Edit, "Campaign context for AI").`;
    if (camp) return null;
  }
  if (!(await knowledgeOf(workspaceId))?.trim())
    return "AI replies need context to answer from. This chat isn't in a campaign, so add AI knowledge in Settings first.";
  return null;
}

/** Their profile and history for a reply draft: what's on record, no extra read. */
async function replyProfile(workspaceId: string, p: Prospect, campaign: { id: string; name: string } | null): Promise<string | null> {
  try {
    return renderProspectContext(await buildProspectContext({ workspaceId, prospect: p, campaign }), new Date());
  } catch (e) {
    logger.warn("drafts.context_failed", { prospect: p.id, error: (e as Error).message });
    return null;
  }
}

/** A suggested answer to a hot reply, for review in the Unibox / Drafts page. */
export async function draftForReply(args: { workspaceId: string; conversationId: string; prospectId: string; classificationId: string | null; intent: string | null; summary: string | null; extra?: string | null }) {
  const admin = createAdminClient();
  const { data: conv } = await admin.from("conversations").select("id, account_id, campaign_id").eq("id", args.conversationId).single();
  const { data: p } = await admin.from("prospects").select("*").eq("id", args.prospectId).single();
  if (!conv || !p || (p as Prospect).do_not_contact) return null;
  const blocked = await replyContextMissing(args.workspaceId, (conv.campaign_id as string | null) ?? null);
  if (blocked) {
    logger.info("drafts.reply_blocked_no_context", { conversationId: conv.id, campaignId: conv.campaign_id });
    return null;
  }
  const { data: camp } = conv.campaign_id ? await admin.from("campaigns").select("name, description, ai_brief").eq("id", conv.campaign_id).maybeSingle() : { data: null };
  const draft = await draftMessage({
    kind: "reply",
    channel: "linkedin",
    instructions: REPLY_DRAFT_GUIDANCE,
    sender: await senderOf(conv.account_id as string, null),
    prospect: { name: name(p as Prospect), company: p.company, title: p.job_title, headline: p.headline },
    profile: await replyProfile(args.workspaceId, p as Prospect, conv.campaign_id ? { id: conv.campaign_id as string, name: (camp?.name as string) ?? "" } : null),
    campaign: camp ? { name: camp.name as string, description: camp.description as string | null, brief: camp.ai_brief as string | null } : null,
    knowledge: await knowledgeOf(args.workspaceId),
    history: await loadHistory(args.workspaceId, args.prospectId, conv.account_id as string, conv.id as string),
    reply: args.intent ? { intent: args.intent, summary: args.summary } : null,
    extra: args.extra,
    today: new Date().toISOString().slice(0, 10),
  });
  if (!draft) return null;
  await supersede({ conversationId: conv.id as string, source: "reply" });
  const { data, error } = await admin
    .from("ai_drafts")
    .insert({
      workspace_id: args.workspaceId, source: "reply", channel: "linkedin", action: "manual_message", account_id: conv.account_id, conversation_id: conv.id, prospect_id: args.prospectId,
      campaign_id: conv.campaign_id, reply_classification_id: args.classificationId, subject: null, body: draft.body, ai_body: draft.body, review_reason: draft.reviewReason, model: draft.model, status: "pending",
    })
    .select("id")
    .single();
  if (error) {
    logger.warn("drafts.reply_insert_failed", { error: error.message });
    return null;
  }
  return data.id as string;
}

/** Retires pending drafts that no longer make sense (the prospect replied, moved track, or someone replied by hand). */
export async function supersede(where: { campaignProspectId?: string; conversationId?: string; source?: "step" | "reply" }) {
  let q = createAdminClient().from("ai_drafts").update({ status: "superseded", decided_at: new Date().toISOString() }).eq("status", "pending");
  if (where.campaignProspectId) q = q.eq("campaign_prospect_id", where.campaignProspectId);
  if (where.conversationId) q = q.eq("conversation_id", where.conversationId);
  if (where.source) q = q.eq("source", where.source);
  if (!where.campaignProspectId && !where.conversationId) return;
  await q;
}

export async function loadDraft(id: string): Promise<DraftRow | null> {
  const { data } = await createAdminClient().from("ai_drafts").select("*").eq("id", id).maybeSingle();
  return (data as DraftRow) ?? null;
}

/**
 * Approves a pending draft (optionally edited). Step drafts become the step's
 * job (sent by the next engine tick); reply drafts are queued as a manual reply
 * and returned to the caller to execute right away.
 */
export async function approve(d: DraftRow, edit: { subject: string | null; body: string }, userId: string): Promise<{ jobId: string; immediate: boolean }> {
  const admin = createAdminClient();
  const claim = await admin.from("ai_drafts").update({ status: "approved", subject: edit.subject, body: edit.body, decided_by: userId, decided_at: new Date().toISOString() }).eq("id", d.id).eq("status", "pending").select("id");
  if (!claim.data?.length) throw new Error("This draft was already handled");
  try {
    if (d.source === "step") {
      const [{ data: c }, { data: step }, { data: cp }, { data: p }] = await Promise.all([
        admin.from("campaigns").select("id, workspace_id, email_account_id").eq("id", d.campaign_id).single(),
        admin.from("campaign_steps").select("id, action, body, ai_instructions").eq("id", d.step_id).single(),
        admin.from("campaign_prospects").select("id, assigned_account_id, status").eq("id", d.campaign_prospect_id).single(),
        admin.from("prospects").select("id, provider_id, email, do_not_contact").eq("id", d.prospect_id).single(),
      ]);
      if (!c || !step || !cp || !p) throw new Error("The campaign step no longer exists");
      if (p.do_not_contact) throw new Error("This prospect is marked do not contact");
      if (!["pending", "in_progress", "waiting_connection"].includes(cp.status as string)) throw new Error("This prospect is no longer active in the campaign");
      const jobId = await insertStepJob(c as Campaign, step as CampaignStep, cp as CampaignProspect, p as Prospect, `cp:${cp.id}:step:${step.id}`, edit.subject, edit.body);
      if (!jobId) throw new Error("This step was already sent");
      await admin.from("campaign_prospects").update({ last_error: null, next_action_at: null }).eq("id", cp.id);
      await admin.from("ai_drafts").update({ job_id: jobId }).eq("id", d.id);
      return { jobId, immediate: false };
    }
    const { data: conv } = await admin.from("conversations").select("id, account_id, attendee_provider_id").eq("id", d.conversation_id).single();
    if (!conv) throw new Error("The conversation no longer exists");
    const { data: job, error } = await admin
      .from("sending_jobs")
      .insert({ workspace_id: d.workspace_id, account_id: conv.account_id, action: "manual_message", idempotency_key: `draft:${d.id}`, conversation_id: conv.id, target_provider_id: conv.attendee_provider_id, rendered_message: edit.body, template_body: edit.body, max_attempts: 1, created_by: userId })
      .select("id")
      .single();
    if (error) throw new Error("Could not queue the message");
    await admin.from("ai_drafts").update({ job_id: job.id }).eq("id", d.id);
    return { jobId: job.id as string, immediate: true };
  } catch (e) {
    await admin.from("ai_drafts").update({ status: "pending", decided_by: null, decided_at: null, error: (e as Error).message.slice(0, 300) }).eq("id", d.id);
    throw e;
  }
}

/** Notifies once per workspace and hour that drafts are waiting (avoids one notification per prospect). */
export async function notifyDraftsWaiting(workspaceId: string) {
  const admin = createAdminClient();
  const since = new Date(Date.now() - 3600_000).toISOString();
  const { count } = await admin.from("notifications").select("id", { count: "exact", head: true }).eq("workspace_id", workspaceId).eq("kind", "drafts_waiting").gt("created_at", since);
  if ((count ?? 0) > 0) return;
  await notifyWorkspace(workspaceId, { kind: "drafts_waiting", title: "AI drafts are waiting for review", body: "Approve, edit or discard them on the Drafts page.", link: "/drafts" }, "member");
}

export async function recordDraftDecision(d: DraftRow, decision: "approved" | "discarded", userId: string) {
  await recordActivity({ workspaceId: d.workspace_id, kind: `draft_${decision}`, title: `AI draft ${decision}`, campaignId: d.campaign_id, prospectId: d.prospect_id, conversationId: d.conversation_id });
  void userId;
}

/** Rewrites a pending draft, optionally with a person's extra guidance ("shorter", "mention X"). */
export async function regenerate(d: DraftRow, extra: string | null): Promise<void> {
  const admin = createAdminClient();
  let draft: Draft | null = null;
  if (d.source === "step") {
    const [{ data: c }, { data: step }, { data: cp }, { data: p }] = await Promise.all([
      admin.from("campaigns").select("*").eq("id", d.campaign_id).single(),
      admin.from("campaign_steps").select("*").eq("id", d.step_id).single(),
      admin.from("campaign_prospects").select("*").eq("id", d.campaign_prospect_id).single(),
      admin.from("prospects").select("*").eq("id", d.prospect_id).single(),
    ]);
    if (!c || !step || !cp || !p) throw new Error("The campaign step no longer exists");
    const ctx = await contextFor(c as Campaign, step as CampaignStep, cp as CampaignProspect, p as Prospect, false);
    const input = await stepInput(c as Campaign, step as CampaignStep, cp as CampaignProspect, p as Prospect, extra, ctx ? renderProspectContext(ctx, new Date()) : null);
    if (d.play) {
      // A RecruiterBrain draft keeps its play: only the wording changes.
      const decision = await askRecruiterBrain({
        ...input, forcedPlay: d.play as Play, monthsInRole: ctx?.facts.monthsAtCompany ?? ctx?.facts.monthsInRole ?? null,
        handoffTo: (step as CampaignStep).action === "handoff" ? await handoffDestinationName(step as CampaignStep) : null,
      });
      draft = decision?.draft ?? null;
    } else draft = await draftMessage(input);
  } else {
    const { data: rc } = d.reply_classification_id ? await admin.from("reply_classifications").select("intent, summary").eq("id", d.reply_classification_id).maybeSingle() : { data: null };
    const { data: conv } = await admin.from("conversations").select("account_id, campaign_id").eq("id", d.conversation_id).single();
    const { data: p } = await admin.from("prospects").select("*").eq("id", d.prospect_id).single();
    if (!conv || !p) throw new Error("The conversation no longer exists");
    const blocked = await replyContextMissing(d.workspace_id, (conv.campaign_id as string | null) ?? null);
    if (blocked) throw new Error(blocked);
    const { data: camp } = conv.campaign_id ? await admin.from("campaigns").select("name, description, ai_brief").eq("id", conv.campaign_id).maybeSingle() : { data: null };
    draft = await draftMessage({
      kind: "reply", channel: "linkedin", instructions: REPLY_DRAFT_GUIDANCE, extra,
      sender: await senderOf(conv.account_id as string, null),
      prospect: { name: name(p as Prospect), company: p.company, title: p.job_title, headline: p.headline },
      profile: await replyProfile(d.workspace_id, p as Prospect, conv.campaign_id ? { id: conv.campaign_id as string, name: (camp?.name as string) ?? "" } : null),
      campaign: camp ? { name: camp.name as string, description: camp.description as string | null, brief: camp.ai_brief as string | null } : null,
      knowledge: await knowledgeOf(d.workspace_id),
      history: await loadHistory(d.workspace_id, d.prospect_id, conv.account_id as string, d.conversation_id),
      reply: rc ? { intent: rc.intent as string, summary: rc.summary as string | null } : null,
      today: new Date().toISOString().slice(0, 10),
    });
  }
  if (!draft) throw new Error("The AI couldn't write a draft right now. Try again in a minute.");
  await admin.from("ai_drafts").update({ subject: draft.subject, body: draft.body, ai_subject: draft.subject, ai_body: draft.body, review_reason: draft.reviewReason, model: draft.model, error: null }).eq("id", d.id).eq("status", "pending");
}

export type { Draft };
