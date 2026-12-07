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
import { normalizeEmail } from "@/lib/email/address";
import type { Campaign, CampaignProspect, CampaignStep, Prospect } from "@/lib/db/types";

export const REPLY_DRAFT_GUIDANCE =
  "Answer their reply helpfully and briefly, using only what you know from the campaign and the conversation. If they're interested, suggest a short call. If they asked something you can't answer from the information given, say you'll follow up and set needs_review.";
/** Cap on drafts generated per engine tick, so model calls never eat the whole tick. */
export const MAX_DRAFTS_PER_TICK = 10;

export type DraftRow = {
  id: string; workspace_id: string; source: "step" | "reply"; channel: "linkedin" | "email"; action: string; account_id: string; email_account_id: string | null;
  conversation_id: string | null; prospect_id: string; campaign_id: string | null; campaign_prospect_id: string | null; step_id: string | null;
  reply_classification_id: string | null; subject: string | null; body: string; status: string; job_id: string | null;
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
async function knowledgeOf(workspaceId: string): Promise<string | null> {
  const { data } = await createAdminClient().from("workspace_settings").select("ai_knowledge").eq("workspace_id", workspaceId).maybeSingle();
  return (data?.ai_knowledge as string) || null;
}

async function senderOf(accountId: string, emailAccountId: string | null) {
  const admin = createAdminClient();
  const { data: a } = await admin.from("linkedin_accounts").select("display_name, headline").eq("id", accountId).single();
  let display = (a?.display_name as string) ?? null;
  if (!display && emailAccountId) {
    const { data: m } = await admin.from("email_accounts").select("display_name, email_address").eq("id", emailAccountId).single();
    display = (m?.display_name as string) ?? (m?.email_address as string) ?? null;
  }
  return { name: display, headline: (a?.headline as string) ?? null };
}

/** Builds the drafter input for a campaign step. */
async function stepInput(c: Campaign, step: CampaignStep, cp: CampaignProspect, p: Prospect, extra?: string | null): Promise<DraftInput> {
  const { data: rc } = await createAdminClient().from("reply_classifications").select("intent, summary").eq("prospect_id", p.id).order("created_at", { ascending: false }).limit(1);
  return {
    kind: step.action === "email" ? "email" : step.action === "inmail" ? "inmail" : "message",
    channel: step.action === "email" ? "email" : "linkedin",
    instructions: step.body,
    extra,
    sender: await senderOf(cp.assigned_account_id!, step.action === "email" ? c.email_account_id : null),
    prospect: { name: name(p), company: p.company, title: p.job_title, headline: p.headline },
    campaign: { name: c.name, description: c.description, brief: c.ai_brief },
    knowledge: await knowledgeOf(c.workspace_id),
    history: await loadHistory(c.workspace_id, p.id, cp.assigned_account_id!),
    reply: rc?.[0] ? { intent: rc[0].intent as string, summary: rc[0].summary as string | null } : null,
    today: new Date().toISOString().slice(0, 10),
  };
}

export type StepDraftOutcome = "waiting" | "drafted" | "retry" | "off";

/**
 * Called by the scheduler for a due step with ai_mode. The draft always waits
 * for a person: nothing AI-written is sent without review.
 */
export async function draftForStep(c: Campaign, step: CampaignStep, cp: CampaignProspect, p: Prospect): Promise<StepDraftOutcome> {
  const admin = createAdminClient();
  const { data: pending } = await admin.from("ai_drafts").select("id").eq("campaign_prospect_id", cp.id).eq("step_id", step.id).eq("status", "pending").maybeSingle();
  if (pending) {
    await admin.from("campaign_prospects").update({ next_action_at: null }).eq("id", cp.id);
    return "waiting";
  }
  const draft = await draftMessage(await stepInput(c, step, cp, p));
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

async function insertStepJob(c: Pick<Campaign, "id" | "workspace_id" | "email_account_id">, step: Pick<CampaignStep, "id" | "action" | "body">, cp: Pick<CampaignProspect, "id" | "assigned_account_id">, p: Pick<Prospect, "id" | "provider_id" | "email">, key: string, subject: string | null, body: string): Promise<string | null> {
  const { data, error } = await createAdminClient()
    .from("sending_jobs")
    .insert({
      workspace_id: c.workspace_id, account_id: cp.assigned_account_id, action: step.action, idempotency_key: key, campaign_id: c.id, campaign_prospect_id: cp.id, step_id: step.id,
      prospect_id: p.id, target_provider_id: p.provider_id, template_body: `[AI instructions] ${step.body}`.slice(0, 8000), rendered_message: body, rendered_subject: subject,
      ...(step.action === "email" ? { email_account_id: c.email_account_id, target_email: normalizeEmail(p.email) } : {}),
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
        admin.from("campaign_steps").select("id, action, body").eq("id", d.step_id).single(),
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
    draft = await draftMessage(await stepInput(c as Campaign, step as CampaignStep, cp as CampaignProspect, p as Prospect, extra));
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
