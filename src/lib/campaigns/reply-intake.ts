import "server-only";
/**
 * One entry point for "a prospect replied", on any channel:
 *   1. classify the reply once (Claude, or the dev stand-in; null when off or failing)
 *   2. record the classification (deduplicated by the message/email id)
 *   3. unsubscribe: mark the prospect do-not-contact and stop every campaign
 *   4. route each enrollment through the campaign's intent routes / reply trigger
 *   5. surface it: Unibox label and timeline entry, hot-lead notifications, referral prospect
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";
import { notifyWorkspace, recordActivity } from "@/lib/audit";
import { classifyReply, HISTORY_MESSAGES, type ReplyClassification, type ThreadMessage } from "@/lib/ai/reply-classifier";
import { stripQuotedReply } from "@/lib/ai/reply-text";
import { parseLinkedInProfileUrl } from "@/lib/prospects/linkedin-url";
import { normalizeEmail } from "@/lib/email/address";
import { applyReply, type ReplyOutcome } from "./transitions";
import { draftForReply } from "./drafts";
import { INTENT_LABEL } from "./intents";
import type { ReplyChannel } from "./triggers";

const OPEN_OR_DONE = ["pending", "in_progress", "waiting_connection", "completed"];
const HOT: readonly string[] = ["interested", "question", "referral"];
/** Replies that get an AI-suggested answer waiting in the Unibox. */
const DRAFT_FOR: readonly string[] = ["interested", "question"];
/** How sure the classifier must be that a reply needs no answer before it leaves "Needs reply". */
const CLEAR_NEEDS_REPLY_CONFIDENCE = 0.7;

export type ReplyIntake = {
  workspaceId: string;
  prospectId: string;
  channel: ReplyChannel;
  text: string;
  at: string;
  /** Unipile message / email id: a redelivered event is never classified or routed twice. */
  sourceRef?: string | null;
  conversationId?: string | null;
  /** Enrollments this reply can affect (the caller scopes them to the right sender / mailbox). */
  campaignProspectIds: string[];
};

export async function processProspectReply(r: ReplyIntake): Promise<{ classification: ReplyClassification | null; outcomes: { cpId: string; outcome: ReplyOutcome }[] }> {
  const admin = createAdminClient();
  const { data: prospect } = await admin
    .from("prospects")
    .select("id, first_name, last_name, company, job_title, linkedin_url")
    .eq("id", r.prospectId)
    .eq("workspace_id", r.workspaceId)
    .maybeSingle();
  if (!prospect) return { classification: null, outcomes: [] };
  const name = [prospect.first_name, prospect.last_name].filter(Boolean).join(" ") || null;

  const classification = await classifyReply({
    reply: stripQuotedReply(r.text),
    channel: r.channel,
    lastOutbound: await lastOutbound(r.workspaceId, r.prospectId),
    history: r.conversationId ? await threadHistory(r.workspaceId, r.conversationId, r.sourceRef ?? null) : null,
    prospect: { name, company: prospect.company as string | null, title: prospect.job_title as string | null },
    today: r.at.slice(0, 10),
  });

  let classificationId: string | null = null;
  if (classification) {
    const { data, error } = await admin
      .from("reply_classifications")
      .upsert(
        {
          workspace_id: r.workspaceId,
          prospect_id: r.prospectId,
          conversation_id: r.conversationId ?? null,
          channel: r.channel,
          source_ref: r.sourceRef ?? null,
          intent: classification.intent,
          confidence: Math.round(classification.confidence * 100) / 100,
          summary: classification.summary,
          follow_up_on: classification.follow_up_on,
          referral: classification.referral,
          model: classification.model,
        },
        { onConflict: "workspace_id,channel,source_ref", ignoreDuplicates: true },
      )
      .select("id");
    if (error) logger.warn("reply_intake.store_failed", { error: error.message });
    else if (!data?.length && r.sourceRef) return { classification, outcomes: [] }; // already handled
    classificationId = (data?.[0]?.id as string) ?? null;
  }

  if (classification?.intent === "unsubscribe") await markDoNotContact(r, name);

  const outcomes: { cpId: string; outcome: ReplyOutcome }[] = [];
  for (const cpId of r.campaignProspectIds) {
    try {
      outcomes.push({ cpId, outcome: await applyReply(cpId, r.channel, r.at, classification) });
    } catch (e) {
      logger.error("reply_intake.route_failed", { cp: cpId, error: (e as Error).message });
    }
  }
  if (classificationId) await admin.from("reply_classifications").update({ routed: outcomes }).eq("id", classificationId);
  if (!classification) return { classification, outcomes };

  if (r.conversationId) {
    await admin.from("conversations").update({ last_reply_intent: classification.intent }).eq("id", r.conversationId);
    if (!classification.needs_reply && classification.confidence >= CLEAR_NEEDS_REPLY_CONFIDENCE) await clearNeedsReply(r.conversationId, r.at, r.sourceRef ?? null);
    await admin.from("inbox_events").insert({
      workspace_id: r.workspaceId,
      conversation_id: r.conversationId,
      kind: "reply_classified",
      detail: { intent: classification.intent, confidence: classification.confidence, summary: classification.summary, needs_reply: classification.needs_reply, follow_up_on: classification.follow_up_on, channel: r.channel, model: classification.model, outcomes: outcomes.map((o) => o.outcome) },
      occurred_at: new Date(Date.parse(r.at) + 1).toISOString(), // right after the message it labels
    });
  }

  const who = name ?? "A prospect";
  if (HOT.includes(classification.intent)) {
    await notifyWorkspace(r.workspaceId, {
      kind: "hot_reply",
      title: classification.intent === "interested" ? `${who} is interested` : classification.intent === "question" ? `${who} has a question` : `${who} referred someone`,
      body: classification.summary,
      link: r.conversationId ? `/unibox?c=${r.conversationId}` : null,
    });
  }
  if (classification.intent === "referral" && classification.referral) await addReferral(r, classification.referral, who);
  // Hot reply on LinkedIn: prepare a suggested answer, unless the campaign already started its own follow-up steps.
  if (r.channel === "linkedin" && r.conversationId && DRAFT_FOR.includes(classification.intent) && !outcomes.some((o) => o.outcome === "branched")) {
    await draftForReply({ workspaceId: r.workspaceId, conversationId: r.conversationId, prospectId: r.prospectId, classificationId, intent: classification.intent, summary: classification.summary }).catch((e) =>
      logger.warn("reply_intake.draft_failed", { error: (e as Error).message }),
    );
  }
  await recordActivity({ workspaceId: r.workspaceId, kind: "reply_classified", title: `${who}: ${INTENT_LABEL[classification.intent]}. ${classification.summary}`.slice(0, 300), prospectId: r.prospectId, conversationId: r.conversationId ?? null });
  return { classification, outcomes };
}

/**
 * Every inbound message puts the conversation in "Needs reply" when it is stored.
 * A sign-off, thanks or decline doesn't, so move it back to open, unless a newer
 * inbound message has arrived since (that one gets its own verdict).
 */
async function clearNeedsReply(conversationId: string, at: string, sourceRef: string | null) {
  const admin = createAdminClient();
  // LinkedIn intake passes the processing time as `at`; the stored message knows when it was sent.
  if (sourceRef) {
    const { data: own } = await admin.from("messages").select("sent_at").eq("conversation_id", conversationId).eq("unipile_message_id", sourceRef).maybeSingle();
    if (own?.sent_at) at = own.sent_at as string;
  }
  const { data: newer } = await admin.from("messages").select("id").eq("conversation_id", conversationId).eq("direction", "inbound").gt("sent_at", at).limit(1);
  if (newer?.length) return;
  await admin.from("conversations").update({ status: "open" }).eq("id", conversationId).eq("status", "needs_reply");
}

/** The conversation before this reply (oldest first), so a short reply is read in context. */
export async function threadHistory(workspaceId: string, conversationId: string, sourceRef: string | null): Promise<ThreadMessage[]> {
  try {
    const { data, error } = await createAdminClient()
      .from("messages")
      .select("direction, body, sent_at, unipile_message_id")
      .eq("workspace_id", workspaceId)
      .eq("conversation_id", conversationId)
      .order("sent_at", { ascending: false })
      .limit(HISTORY_MESSAGES + 1);
    if (error) throw new Error(error.message);
    return (data ?? [])
      .filter((m) => !sourceRef || m.unipile_message_id !== sourceRef) // the reply itself goes in <reply>
      .slice(0, HISTORY_MESSAGES)
      .reverse()
      .map((m) => ({ from: m.direction === "outbound" ? "us" : "them", text: stripQuotedReply(String(m.body ?? "")), at: (m.sent_at as string) ?? null }));
  } catch (e) {
    // Context only: without it the reply is still classified.
    logger.warn("reply_intake.history_failed", { error: (e as Error).message });
    return [];
  }
}

/** Our most recent message to this prospect (any channel), for the classifier's context. */
async function lastOutbound(workspaceId: string, prospectId: string): Promise<string | null> {
  const { data } = await createAdminClient()
    .from("sending_jobs")
    .select("rendered_subject, rendered_message, completed_at")
    .eq("workspace_id", workspaceId)
    .eq("prospect_id", prospectId)
    .eq("status", "succeeded")
    .order("completed_at", { ascending: false })
    .limit(1);
  const j = data?.[0];
  if (!j?.rendered_message) return null;
  return j.rendered_subject ? `Subject: ${j.rendered_subject}\n\n${j.rendered_message}` : (j.rendered_message as string);
}

/** Unsubscribe: never contact again, in any campaign, from any account. */
async function markDoNotContact(r: ReplyIntake, name: string | null) {
  const admin = createAdminClient();
  const now = new Date().toISOString();
  await admin.from("prospects").update({ do_not_contact: true, do_not_contact_at: now, do_not_contact_reason: `Asked to stop (${r.channel} reply)` }).eq("id", r.prospectId).eq("workspace_id", r.workspaceId);
  const { data: cps } = await admin.from("campaign_prospects").select("id").eq("prospect_id", r.prospectId).in("status", OPEN_OR_DONE);
  const others = (cps ?? []).map((c) => c.id as string).filter((id) => !r.campaignProspectIds.includes(id));
  if (others.length) {
    await admin.from("sending_jobs").update({ status: "cancelled", last_error: "prospect_unsubscribed", completed_at: now }).in("campaign_prospect_id", others).eq("status", "scheduled");
    await admin.from("campaign_prospects").update({ status: "skipped", last_error: "Do not contact (unsubscribed)", next_action_at: null }).in("id", others).in("status", ["pending", "in_progress", "waiting_connection"]);
  }
  await recordActivity({ workspaceId: r.workspaceId, kind: "do_not_contact", title: `${name ?? "A prospect"} asked to stop: marked do not contact everywhere`, prospectId: r.prospectId });
}

/** A referral with a LinkedIn profile becomes a prospect (not enrolled anywhere); the details are noted on the referrer either way. */
async function addReferral(r: ReplyIntake, ref: NonNullable<ReplyClassification["referral"]>, referrer: string) {
  const admin = createAdminClient();
  const parts = [ref.name, ref.title, normalizeEmail(ref.email), ref.linkedin_url].filter(Boolean).join(" · ");
  await admin.from("internal_notes").insert({ workspace_id: r.workspaceId, prospect_id: r.prospectId, body: `Referred to: ${parts || "someone (no details)"} (detected in a ${r.channel} reply)`.slice(0, 5000) });
  const url = parseLinkedInProfileUrl(ref.linkedin_url);
  if (!url.ok) return;
  const [first, ...rest] = (ref.name ?? "").trim().split(/\s+/);
  const { data } = await admin
    .from("prospects")
    .upsert(
      {
        workspace_id: r.workspaceId,
        linkedin_url: url.normalized,
        linkedin_url_normalized: url.normalized,
        public_identifier: url.publicIdentifier,
        first_name: first || null,
        last_name: rest.join(" ") || null,
        job_title: ref.title,
        email: normalizeEmail(ref.email),
        source: "referral",
      },
      { onConflict: "workspace_id,linkedin_url_normalized", ignoreDuplicates: true },
    )
    .select("id");
  if (data?.length) await recordActivity({ workspaceId: r.workspaceId, kind: "referral_added", title: `${ref.name ?? "A referral"} added as a prospect (referred by ${referrer})`, prospectId: data[0].id as string });
}
