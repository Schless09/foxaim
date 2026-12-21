import "server-only";
/**
 * RecruiterBrain on replies (LinkedIn conversations).
 *
 * When a prospect replies, RecruiterBrain reads everything known about them
 * (profile and work history, company brief, the conversation, past replies and
 * plays, what has worked for the team) and makes two decisions:
 *
 *   1. respond now: a draft (pitch, check in, ask for referrals) that waits for
 *      a person in the Unibox and on the Drafts page, or no reply;
 *   2. a future action: what to do later if the conversation goes quiet, and when.
 *
 * Connections who accepted but never wrote back get the same two decisions
 * once the campaign's steps are done and our last message is a week old
 * (runQuietConnections): a nudge now or nothing, and when to try again.
 *
 * Both are stored as one reply_plans row. The daily signals job fires due
 * future actions: RecruiterBrain looks at the conversation again and writes the
 * follow-up draft (or plans another date). A new reply from them cancels the
 * scheduled action first, and RecruiterBrain decides again. Nothing is ever
 * sent without a person's approval.
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";
import { recordActivity } from "@/lib/audit";
import { askRecruiterBrainOnReply, REPLY_PLAY_LABEL, type QuietTrigger, type NextPlay, type ReplyBrainDecision, type ReplyBrainInput, type ReplyPlay } from "@/lib/ai/recruiter-brain";
import { buildProspectContext, renderProspectContext, type ProspectContext } from "@/lib/intel/context";
import { saveDraft } from "@/lib/inbox/templates";
import { insightsFor, knowledgeOf, loadHistory, notifyDraftsWaiting, REPLY_DRAFT_GUIDANCE, replyContextMissing, senderOf, supersede, withElsewhere } from "./drafts";
import { liveConversationElsewhere, liveNote, outreachRest } from "@/lib/people/policy";
import { memoryFor } from "@/lib/people/memory";
import { assessmentToRow } from "./recruiter-brain-assessment";
import type { Prospect } from "@/lib/db/types";

/** Intents RecruiterBrain doesn't answer: unsubscribe stops everything; an away message pauses the sequence. */
export const BRAIN_SKIPS_INTENTS: readonly string[] = ["unsubscribe", "out_of_office"];
/** Due future actions handled per run (each is a model call). */
export const FOLLOW_UPS_PER_RUN = 100;

export const FOLLOW_UP_GUIDANCE =
  "Follow up in this conversation. They haven't written since the last messages below: build on what was said, keep it short and natural, and don't repeat earlier messages.";

/** A quiet connection: our last message is at least this old... */
export const QUIET_AFTER_DAYS = 7;
/** ...and at most this old, so the first runs don't dig up long-cold conversations. */
export const QUIET_WITHIN_DAYS = 45;
/** Quiet connections looked at per run (each is a model call). */
export const QUIET_PER_RUN = 50;
/** Enrollment states where the campaign still has steps to run: RecruiterBrain waits for them. */
const RUNNING = ["pending", "in_progress", "waiting_connection", "unassigned"];

export const QUIET_GUIDANCE =
  "They accepted the invitation but never wrote back. If you write, it's one short nudge that brings something new and is easy to answer. Never repeat or bump earlier messages.";

export type ReplyPlanOutcome = "drafted" | "planned" | "nothing" | "skipped" | "off" | "failed";

export type ReplyPlanRow = {
  id: string; workspace_id: string; conversation_id: string; prospect_id: string; account_id: string | null; campaign_id: string | null;
  reply_classification_id: string | null; trigger: "reply" | "follow_up" | "quiet"; now_play: ReplyPlay; reason: string | null; draft_id: string | null;
  next_play: NextPlay | null; next_at: string | null; next_reason: string | null; status: "scheduled" | "done" | "fired" | "cancelled" | "replaced"; created_at: string;
  woken_by?: string | null;
};

const name = (p: { first_name?: string | null; last_name?: string | null } | null) => (p ? [p.first_name, p.last_name].filter(Boolean).join(" ") || null : null);
const shortDate = (iso: string) => new Date(iso).toLocaleDateString("en-US", { month: "short", day: "numeric", year: "numeric", timeZone: "UTC" });

/** Cancels a conversation's scheduled future actions. Returns how many were cancelled. */
export async function cancelReplyPlans(conversationId: string, by: "new_reply" | "person"): Promise<number> {
  const { data } = await createAdminClient().from("reply_plans").update({ status: "cancelled", cancelled_by: by }).eq("conversation_id", conversationId).eq("status", "scheduled").select("id");
  return data?.length ?? 0;
}

/** Called by reply intake for every classified LinkedIn reply. */
export async function recruiterBrainOnReply(args: {
  workspaceId: string; conversationId: string; prospectId: string; classificationId: string | null;
  intent: string; summary: string | null; followUpOn: string | null; at: string;
}): Promise<ReplyPlanOutcome> {
  // Whatever was planned assumed they'd gone quiet: they haven't.
  await cancelReplyPlans(args.conversationId, "new_reply");
  if (BRAIN_SKIPS_INTENTS.includes(args.intent)) return "skipped";
  const r = await decideOnConversation({
    workspaceId: args.workspaceId, conversationId: args.conversationId, prospectId: args.prospectId,
    trigger: { kind: "reply" }, classificationId: args.classificationId, reply: { intent: args.intent, summary: args.summary }, followUpOn: args.followUpOn,
    // Right after the classification line it belongs to.
    eventAt: new Date(Date.parse(args.at) + 2).toISOString(),
  });
  return r.outcome;
}

/**
 * A person picked another way to respond (or asked for a rewrite) on a pending
 * RecruiterBrain reply draft: RecruiterBrain decides again with that play.
 */
export async function rerunReplyBrain(args: { planId: string; play: Exclude<ReplyPlay, "none">; extra?: string | null; draftId: string; userId: string }): Promise<ReplyPlanOutcome> {
  const admin = createAdminClient();
  const { data: plan } = await admin.from("reply_plans").select("*").eq("id", args.planId).maybeSingle();
  if (!plan) throw new Error("RecruiterBrain's plan for this reply no longer exists");
  const p = plan as ReplyPlanRow;
  const { data: rc } = p.reply_classification_id ? await admin.from("reply_classifications").select("intent, summary, follow_up_on").eq("id", p.reply_classification_id).maybeSingle() : { data: null };
  const { data: gone } = await admin.from("ai_drafts").update({ status: "superseded", decided_by: args.userId, decided_at: new Date().toISOString() }).eq("id", args.draftId).eq("status", "pending").select("id");
  if (!gone?.length) throw new Error("This draft was already handled");
  const r = await decideOnConversation({
    workspaceId: p.workspace_id, conversationId: p.conversation_id, prospectId: p.prospect_id,
    trigger: p.trigger === "follow_up"
      ? { kind: "follow_up", play: (p.now_play === "none" ? "check_in" : p.now_play) as NextPlay, reason: p.reason, plannedOn: p.created_at.slice(0, 10) }
      : p.trigger === "quiet" ? ((await quietTrigger(p.conversation_id)) ?? { kind: "quiet", sentCount: 1, lastSentOn: p.created_at.slice(0, 10), connectedOn: null }) : { kind: "reply" },
    classificationId: p.reply_classification_id, reply: rc ? { intent: rc.intent as string, summary: (rc.summary as string | null) ?? null } : null,
    followUpOn: (rc?.follow_up_on as string | null) ?? null, forcedPlay: args.play, extra: args.extra ?? null, replacing: p.id,
  });
  if (r.outcome === "off" || r.outcome === "failed") {
    // Keep the person's draft rather than leave them with nothing.
    await admin.from("ai_drafts").update({ status: "pending", decided_by: null, decided_at: null }).eq("id", args.draftId);
  }
  return r.outcome;
}

/** Fires due future actions (daily signals job). */
export async function runDueReplyFollowUps(opts: { now?: Date; deadline?: number } = {}): Promise<{ due: number; drafted: number; planned: number; nothing: number; failed: number; rested: number }> {
  const admin = createAdminClient();
  const now = opts.now ?? new Date();
  const deadline = opts.deadline ?? Date.now() + 120_000;
  const { data, error } = await admin.from("reply_plans").select("*").eq("status", "scheduled").lte("next_at", now.toISOString()).order("next_at", { ascending: true }).limit(FOLLOW_UPS_PER_RUN);
  if (error) throw new Error(`due follow-ups failed: ${error.message}`);
  const due = (data ?? []) as ReplyPlanRow[];
  const out = { due: due.length, drafted: 0, planned: 0, nothing: 0, failed: 0, rested: 0 };
  for (const plan of due) {
    if (Date.now() > deadline) break;
    // Rules before RecruiterBrain: several unanswered messages from this sender, or a no to anyone, push the follow-up back.
    const rest = await outreachRest(plan.prospect_id, now, plan.account_id);
    if (rest.resting) {
      await admin.from("reply_plans").update({ next_at: rest.until }).eq("id", plan.id).eq("status", "scheduled");
      out.rested++;
      continue;
    }
    const { data: claimed } = await admin.from("reply_plans").update({ status: "fired", fired_at: now.toISOString() }).eq("id", plan.id).eq("status", "scheduled").select("id");
    if (!claimed?.length) continue;
    let r: { outcome: ReplyPlanOutcome };
    try {
      r = await decideOnConversation({
        workspaceId: plan.workspace_id, conversationId: plan.conversation_id, prospectId: plan.prospect_id,
        trigger: { kind: "follow_up", play: plan.next_play!, reason: plan.next_reason, plannedOn: plan.created_at.slice(0, 10), wokenBy: plan.woken_by ?? null },
        classificationId: null, reply: null, followUpOn: null, surface: true,
      });
    } catch (e) {
      logger.warn("recruiter_brain.follow_up_failed", { plan: plan.id, error: (e as Error).message });
      r = { outcome: "failed" };
    }
    if (r.outcome === "off" || r.outcome === "failed") {
      // Try again tomorrow; with RecruiterBrain off, stop for this run.
      await admin.from("reply_plans").update({ status: "scheduled", fired_at: null, next_at: new Date(now.getTime() + 86400_000).toISOString() }).eq("id", plan.id);
      out.failed++;
      if (r.outcome === "off") break;
      continue;
    }
    if (r.outcome === "drafted") out.drafted++;
    else if (r.outcome === "planned") out.planned++;
    else out.nothing++;
  }
  if (out.due) logger.info("recruiter_brain.follow_ups", out);
  return out;
}

/** How a never-answered conversation stands: our messages, the last one, when they connected. Null if they ever wrote. */
async function quietTrigger(conversationId: string): Promise<QuietTrigger | null> {
  const admin = createAdminClient();
  const [{ data: msgs }, { data: conv }] = await Promise.all([
    admin.from("messages").select("direction, sent_at, status").eq("conversation_id", conversationId),
    admin.from("conversations").select("new_connection_at").eq("id", conversationId).maybeSingle(),
  ]);
  const rows = (msgs ?? []) as { direction: string; sent_at: string; status: string | null }[];
  if (rows.some((m) => m.direction === "inbound")) return null;
  const sent = rows.filter((m) => m.direction === "outbound" && m.status !== "failed").map((m) => m.sent_at).sort();
  if (!sent.length) return null;
  const connected = (conv?.new_connection_at as string | null | undefined) ?? null;
  return { kind: "quiet", sentCount: sent.length, lastSentOn: sent[sent.length - 1].slice(0, 10), connectedOn: connected ? connected.slice(0, 10) : null };
}

/**
 * Quiet connections (daily signals job): LinkedIn conversations where they
 * accepted, we wrote, they never answered, the campaign's steps are done and
 * our last message is QUIET_AFTER_DAYS to QUIET_WITHIN_DAYS old. RecruiterBrain
 * decides a nudge now (a draft for review) or nothing, and when to try again.
 * Each silence is looked at once: a plan made after our last message, a
 * scheduled plan or a pending draft means it's already handled. Unanswered
 * messages count toward the outreach rest, which skips resting people.
 */
export async function runQuietConnections(opts: { now?: Date; deadline?: number } = {}): Promise<{ candidates: number; drafted: number; planned: number; nothing: number; failed: number; rested: number }> {
  const admin = createAdminClient();
  const now = opts.now ?? new Date();
  const deadline = opts.deadline ?? Date.now() + 120_000;
  const out = { candidates: 0, drafted: 0, planned: 0, nothing: 0, failed: 0, rested: 0 };
  const { data, error } = await admin
    .from("conversations")
    .select("id, workspace_id, prospect_id, account_id, status, last_message_at, last_message_direction")
    .eq("channel", "linkedin")
    .eq("last_message_direction", "outbound")
    .neq("status", "archived")
    .not("prospect_id", "is", null)
    .not("account_id", "is", null)
    .lte("last_message_at", new Date(now.getTime() - QUIET_AFTER_DAYS * 86400_000).toISOString())
    .gte("last_message_at", new Date(now.getTime() - QUIET_WITHIN_DAYS * 86400_000).toISOString())
    .order("last_message_at", { ascending: false })
    .limit(500);
  if (error) throw new Error(`quiet connections failed: ${error.message}`);
  type Row = { id: string; workspace_id: string; prospect_id: string; account_id: string; last_message_at: string };
  let convs = (data ?? []) as Row[];
  if (!convs.length) return out;
  const ids = convs.map((c) => c.id);
  const [{ data: inbound }, { data: plans }, { data: drafts }, { data: running }] = await Promise.all([
    admin.from("messages").select("conversation_id").in("conversation_id", ids).eq("direction", "inbound"),
    admin.from("reply_plans").select("conversation_id, status, created_at").in("conversation_id", ids),
    admin.from("ai_drafts").select("conversation_id").in("conversation_id", ids).eq("status", "pending"),
    admin.from("campaign_prospects").select("prospect_id").in("prospect_id", convs.map((c) => c.prospect_id)).in("status", RUNNING),
  ]);
  const wrote = new Set((inbound ?? []).map((m) => m.conversation_id as string));
  const pending = new Set((drafts ?? []).map((d) => d.conversation_id as string));
  const busy = new Set((running ?? []).map((r) => r.prospect_id as string));
  const handled = (c: Row) => (plans ?? []).some((p) => p.conversation_id === c.id && (p.status === "scheduled" || (p.created_at as string) > c.last_message_at));
  convs = convs.filter((c) => !wrote.has(c.id) && !pending.has(c.id) && !busy.has(c.prospect_id) && !handled(c)).slice(0, QUIET_PER_RUN);
  out.candidates = convs.length;

  for (const c of convs) {
    if (Date.now() > deadline) break;
    // Rules before RecruiterBrain: someone resting from unanswered outreach isn't nudged.
    if ((await outreachRest(c.prospect_id, now, c.account_id)).resting) {
      out.rested++;
      continue;
    }
    const trigger = await quietTrigger(c.id);
    if (!trigger) continue;
    let r: { outcome: ReplyPlanOutcome };
    try {
      r = await decideOnConversation({ workspaceId: c.workspace_id, conversationId: c.id, prospectId: c.prospect_id, trigger, classificationId: null, reply: null, followUpOn: null, surface: true });
    } catch (e) {
      logger.warn("recruiter_brain.quiet_failed", { conversation: c.id, error: (e as Error).message });
      r = { outcome: "failed" };
    }
    // Failures are picked up again next run (nothing was stored); with RecruiterBrain off, stop.
    if (r.outcome === "off" || r.outcome === "failed") {
      out.failed++;
      if (r.outcome === "off") break;
      continue;
    }
    if (r.outcome === "drafted") out.drafted++;
    else if (r.outcome === "planned") out.planned++;
    else if (r.outcome !== "skipped") out.nothing++;
  }
  if (out.candidates) logger.info("recruiter_brain.quiet_connections", out);
  return out;
}

/**
 * The core: decide on one conversation and apply the decision. With
 * `surface`, a follow-up draft also lands in the conversation's composer and
 * the conversation moves to Needs reply (a reply already did both).
 */
async function decideOnConversation(args: {
  workspaceId: string; conversationId: string; prospectId: string;
  trigger: ReplyBrainInput["trigger"]; classificationId: string | null;
  reply: { intent: string; summary: string | null } | null; followUpOn: string | null;
  forcedPlay?: Exclude<ReplyPlay, "none"> | null; extra?: string | null; replacing?: string | null;
  eventAt?: string; surface?: boolean;
}): Promise<{ outcome: ReplyPlanOutcome; planId?: string }> {
  const admin = createAdminClient();
  const now = new Date();
  const [{ data: conv }, { data: prospect }] = await Promise.all([
    admin.from("conversations").select("id, workspace_id, channel, account_id, campaign_id, status").eq("id", args.conversationId).eq("workspace_id", args.workspaceId).maybeSingle(),
    admin.from("prospects").select("*").eq("id", args.prospectId).eq("workspace_id", args.workspaceId).maybeSingle(),
  ]);
  const p = prospect as Prospect | null;
  if (!conv || conv.channel !== "linkedin" || !conv.account_id || !p || p.do_not_contact || p.deleted_at) return { outcome: "skipped" };
  const accountId = conv.account_id as string;
  const campaignId = (conv.campaign_id as string | null) ?? null;

  const noOffer = !!(await replyContextMissing(args.workspaceId, campaignId));
  const { data: camp } = campaignId ? await admin.from("campaigns").select("name, description, ai_brief").eq("id", campaignId).maybeSingle() : { data: null };
  let ctx: ProspectContext | null = null;
  try {
    ctx = await buildProspectContext({ workspaceId: args.workspaceId, prospect: p, campaign: campaignId ? { id: campaignId, name: (camp?.name as string) ?? "" } : null, accountId });
  } catch (e) {
    logger.warn("recruiter_brain.context_failed", { conversation: conv.id, error: (e as Error).message });
  }
  const followUp = args.trigger.kind !== "reply";
  const quiet = args.trigger.kind === "quiet";
  const live = await liveConversationElsewhere(p.id, args.workspaceId, now);
  const elsewhere = live ? liveNote(live) : null;
  const decision: ReplyBrainDecision | null = await askRecruiterBrainOnReply({
    elsewhere,
    memory: await memoryFor(p.id, args.workspaceId, now),
    kind: followUp ? "message" : "reply",
    channel: "linkedin",
    instructions: quiet ? QUIET_GUIDANCE : followUp ? FOLLOW_UP_GUIDANCE : REPLY_DRAFT_GUIDANCE,
    extra: args.extra ?? null,
    sender: await senderOf(accountId, null),
    prospect: { name: name(p), company: p.company, title: p.job_title, headline: p.headline },
    profile: ctx ? renderProspectContext(ctx, now) : null,
    campaign: camp ? { name: camp.name as string, description: (camp.description as string | null) ?? null, brief: (camp.ai_brief as string | null) ?? null } : null,
    knowledge: await knowledgeOf(args.workspaceId),
    history: await loadHistory(args.workspaceId, p.id, accountId, conv.id as string),
    reply: args.reply,
    today: now.toISOString().slice(0, 10),
    insights: await insightsFor(args.workspaceId, ctx),
    trigger: args.trigger,
    followUpOn: args.followUpOn,
    noOffer,
    forcedPlay: args.forcedPlay ?? null,
  });
  if (!decision) {
    logger.info("recruiter_brain.reply_no_decision", { conversation: conv.id });
    return { outcome: "failed" };
  }

  const nextAt = decision.next ? new Date(now.getTime() + decision.next.afterDays * 86400_000).toISOString() : null;
  const { data: row, error } = await admin
    .from("reply_plans")
    .insert({
      workspace_id: args.workspaceId, conversation_id: conv.id, prospect_id: p.id, account_id: accountId, campaign_id: campaignId,
      reply_classification_id: args.classificationId, trigger: args.trigger.kind, now_play: decision.play, reason: decision.reason, assessment: assessmentToRow(decision.assessment ?? null),
      next_play: decision.next?.play ?? null, next_at: nextAt, next_reason: decision.next?.reason ?? null,
      status: decision.next ? "scheduled" : "done", forced: !!args.forcedPlay, model: decision.model, created_at: now.toISOString(),
      company: ctx?.company ? { ...ctx.company, openRoles: ctx.openRoles ?? null } : null,
    })
    .select("id")
    .single();
  if (error) throw new Error(`reply plan insert failed: ${error.message}`);
  const planId = (row as { id: string }).id;
  if (args.replacing) await admin.from("reply_plans").update({ status: "replaced" }).eq("id", args.replacing).neq("id", planId);

  let draftId: string | null = null;
  if (decision.draft) {
    await supersede({ conversationId: conv.id as string, source: "reply" });
    const { data: d, error: draftErr } = await admin
      .from("ai_drafts")
      .insert({
        workspace_id: args.workspaceId, source: "reply", channel: "linkedin", action: "manual_message", account_id: accountId, conversation_id: conv.id, prospect_id: p.id,
        campaign_id: campaignId, reply_classification_id: args.classificationId, subject: null, body: decision.draft.body, ai_body: decision.draft.body,
        review_reason: withElsewhere(decision.draft.reviewReason, elsewhere), model: decision.draft.model, status: "pending", play: decision.play, reply_plan_id: planId,
      })
      .select("id")
      .single();
    if (draftErr) logger.warn("recruiter_brain.draft_insert_failed", { conversation: conv.id, error: draftErr.message });
    else {
      draftId = (d as { id: string }).id;
      await admin.from("reply_plans").update({ draft_id: draftId }).eq("id", planId);
      if (args.surface || args.replacing) await saveDraft(conv.id as string, { body: decision.draft.body, subject: null, source: "ai" });
      if (args.surface && conv.status !== "needs_reply") await admin.from("conversations").update({ status: "needs_reply", last_activity_at: now.toISOString() }).eq("id", conv.id);
      await notifyDraftsWaiting(args.workspaceId);
    }
  }

  await admin.from("inbox_events").insert({
    workspace_id: args.workspaceId,
    conversation_id: conv.id,
    kind: "recruiter_brain",
    detail: { trigger: args.trigger.kind, sent_count: args.trigger.kind === "quiet" ? args.trigger.sentCount : null, woken_by: args.trigger.kind === "follow_up" ? args.trigger.wokenBy ?? null : null, play: decision.play, reason: decision.reason, next_play: decision.next?.play ?? null, next_at: nextAt, next_reason: decision.next?.reason ?? null, forced: !!args.forcedPlay, model: decision.model, assessment: assessmentToRow(decision.assessment ?? null) },
    occurred_at: args.eventAt ?? now.toISOString(),
  });
  const who = name(p) ?? "A prospect";
  const nextText = decision.next && nextAt ? ` Then ${REPLY_PLAY_LABEL[decision.next.play].toLowerCase()} on ${shortDate(nextAt)}.` : "";
  await recordActivity({
    workspaceId: args.workspaceId, kind: "recruiter_brain_reply",
    title: `RecruiterBrain on ${who}: ${decision.play === "none" ? "no reply now" : `${REPLY_PLAY_LABEL[decision.play].toLowerCase()} now`}.${nextText} ${decision.reason}`.slice(0, 300),
    prospectId: p.id, conversationId: conv.id as string, campaignId,
  });
  return { outcome: draftId ? "drafted" : decision.next ? "planned" : "nothing", planId };
}

/** Moves a scheduled future action to another date, or clears it. */
export async function updateReplyFollowUp(args: { workspaceId: string; conversationId: string; on: string | null }): Promise<boolean> {
  const admin = createAdminClient();
  if (args.on === null) return (await cancelReplyPlans(args.conversationId, "person")) > 0;
  const at = new Date(`${args.on}T15:00:00Z`);
  if (!Number.isFinite(at.getTime()) || at.getTime() < Date.now()) throw new Error("Pick a date in the future");
  const { data } = await admin.from("reply_plans").update({ next_at: at.toISOString() }).eq("workspace_id", args.workspaceId).eq("conversation_id", args.conversationId).eq("status", "scheduled").select("id");
  return !!data?.length;
}
