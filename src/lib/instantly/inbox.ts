import "server-only";
/**
 * Instantly email threads in the Unibox.
 *
 * A webhook delivery is stored first (instantly_events), then processed:
 * the reply is routed to a workspace by its Instantly workspace and mailbox
 * (instantly_routes), the whole thread is fetched from Instantly and stored as
 * messages, the latest reply is classified, and people are told (in the app
 * and on Slack). Processing is idempotent, so a redelivery or the
 * reconciliation in the sync cron never duplicates anything.
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";
import { notifyWorkspace, recordActivity } from "@/lib/audit";
import { classifyReply } from "@/lib/ai/reply-classifier";
import { INTENT_LABEL } from "@/lib/campaigns/intents";
import { normalizeEmail } from "@/lib/email/address";
import { fetchThread, instantlyCall, instantlyKey, listRecentReplies } from "./client";
import { leadDisplayName, parseEmail, parseWebhook, webhookIdempotencyKey, type InstantlyEmail, type InstantlyWebhook } from "./payload";
import { afterInboundReply } from "@/lib/inbox/after-reply";
import { onInstantlyReply } from "./reply-stop";

export type Route = { workspaceId: string; keyEnv: string; orgId: string };

/** The workspace a reply belongs to: the route for its mailbox, else the Instantly workspace's catch-all. */
export async function resolveRoute(orgId: string | null, mailbox: string | null): Promise<Route | null> {
  if (!orgId) return null;
  const admin = createAdminClient();
  const { data } = await admin.from("instantly_routes").select("workspace_id, key_env, org_id, mailbox").eq("org_id", orgId);
  const rows = data ?? [];
  const exact = mailbox ? rows.find((r) => r.mailbox === mailbox.toLowerCase()) : undefined;
  const pick = exact ?? rows.find((r) => r.mailbox === null);
  return pick ? { workspaceId: pick.workspace_id as string, keyEnv: pick.key_env as string, orgId } : null;
}

/** Stores a delivery (deduplicated). Returns its id, or null for a duplicate. */
export async function storeInstantlyEvent(raw: string, payload: unknown): Promise<{ id: string | null; duplicate: boolean; ignored?: string }> {
  const w = parseWebhook(payload);
  if (!w) return { id: null, duplicate: false, ignored: "unrecognized payload" };
  const admin = createAdminClient();
  const { data, error } = await admin
    .from("instantly_events")
    .upsert({ org_id: w.orgId, event_type: w.eventType, idempotency_key: webhookIdempotencyKey(w, raw), payload }, { onConflict: "idempotency_key", ignoreDuplicates: true })
    .select("id");
  if (error) throw new Error(`instantly event insert failed: ${error.message}`);
  const id = (data?.[0]?.id as string) ?? null;
  return { id, duplicate: !id };
}

/** Processes one stored delivery. Safe to call again for the same event. */
export async function processInstantlyEvent(id: string): Promise<void> {
  const admin = createAdminClient();
  const { data: ev } = await admin.from("instantly_events").select("id, payload, status, attempts").eq("id", id).maybeSingle();
  if (!ev || ev.status === "processed" || ev.status === "ignored") return;
  await admin.from("instantly_events").update({ attempts: (ev.attempts as number) + 1 }).eq("id", id);
  try {
    const w = parseWebhook(ev.payload);
    let outcome: { status: "processed" | "ignored"; reason?: string; workspaceId?: string | null } = { status: "ignored", reason: "unsupported event" };
    if (w?.eventType === "reply_received") {
      // Stops LinkedIn for leads an "Add to Instantly" step sent here, whatever workspace the thread is routed to.
      await onInstantlyReply({ campaignId: w.campaignId, leadEmail: w.leadEmail, at: w.at });
      outcome = await handleReplyEvent(w);
    }
    else if (w?.eventType === "lead_meeting_booked") outcome = await handleMeetingBooked(w);
    await admin
      .from("instantly_events")
      .update({ status: outcome.status, last_error: outcome.reason ?? null, workspace_id: outcome.workspaceId ?? null, processed_at: new Date().toISOString() })
      .eq("id", id);
  } catch (e) {
    const msg = (e as Error).message.slice(0, 500);
    logger.error("instantly.event_failed", { id, error: msg });
    await admin.from("instantly_events").update({ status: (ev.attempts as number) + 1 >= 5 ? "failed" : "pending", last_error: msg }).eq("id", id);
  }
}

/** Retries deliveries that weren't processed (the response was sent before processing). */
export async function processPendingInstantlyEvents(limit = 25) {
  const { data } = await createAdminClient()
    .from("instantly_events")
    .select("id")
    .eq("status", "pending")
    .lt("created_at", new Date(Date.now() - 60_000).toISOString())
    .order("created_at")
    .limit(limit);
  for (const r of data ?? []) await processInstantlyEvent(r.id as string);
  return data?.length ?? 0;
}

async function handleReplyEvent(w: InstantlyWebhook) {
  const route = await resolveRoute(w.orgId, w.mailbox);
  if (!route) return { status: "ignored" as const, reason: `no route for ${w.mailbox ?? "?"} in Instantly workspace ${w.orgId ?? "?"}` };
  let threadId = w.threadId;
  if (!threadId && w.emailId) {
    const e = parseEmail(await instantlyCall(route.keyEnv, "GET", `/emails/${encodeURIComponent(w.emailId)}`));
    threadId = e?.threadId ?? null;
  }
  if (!threadId || !w.mailbox || !w.leadEmail) return { status: "ignored" as const, reason: "reply without thread, mailbox or lead", workspaceId: route.workspaceId };
  await syncThread(route, {
    threadId,
    mailbox: w.mailbox,
    leadEmail: w.leadEmail,
    campaignId: w.campaignId,
    campaignName: w.campaignName,
    lead: { name: leadDisplayName(w), realName: !!(w.firstName || w.lastName), company: w.companyName, title: w.jobTitle, linkedinUrl: w.linkedinUrl },
    fallback: w.emailId && w.text ? { id: w.emailId, text: w.text, subject: w.subject, at: w.at ?? new Date().toISOString() } : null,
  });
  return { status: "processed" as const, workspaceId: route.workspaceId };
}

async function handleMeetingBooked(w: InstantlyWebhook) {
  if (!w.orgId || !w.leadEmail) return { status: "ignored" as const, reason: "meeting without lead" };
  const admin = createAdminClient();
  const { data: conv } = await admin
    .from("conversations")
    .select("id, workspace_id")
    .eq("channel", "instantly")
    .eq("instantly_org_id", w.orgId)
    .eq("lead_email", w.leadEmail)
    .order("last_activity_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!conv) return { status: "ignored" as const, reason: "no conversation for this lead" };
  await admin.from("inbox_events").insert({ workspace_id: conv.workspace_id, conversation_id: conv.id, kind: "meeting_booked", detail: { campaign: w.campaignName } });
  return { status: "processed" as const, workspaceId: conv.workspace_id as string };
}

type ThreadSeed = {
  threadId: string;
  mailbox: string;
  leadEmail: string;
  campaignId: string | null;
  campaignName: string | null;
  /** realName: the name came from Instantly's lead record (else it's derived from the address). */
  lead: { name: string; realName?: boolean; company?: string | null; title?: string | null; linkedinUrl?: string | null };
  /** The reply from the webhook, used when the thread can't be fetched. */
  fallback?: { id: string; text: string; subject: string | null; at: string } | null;
};

/**
 * Creates or refreshes the conversation for an Instantly thread: stores every
 * message, and when there's a new reply from the lead, classifies it and
 * tells people. Returns the conversation id.
 */
export async function syncThread(route: Route, seed: ThreadSeed): Promise<string> {
  const admin = createAdminClient();
  const externalCampaignId = seed.campaignId ? await upsertExternalCampaign(route.workspaceId, seed.campaignId, seed.campaignName) : null;

  let emails: InstantlyEmail[] = [];
  try {
    emails = await fetchThread(route.keyEnv, seed.threadId);
  } catch (e) {
    logger.warn("instantly.thread_fetch_failed", { thread: seed.threadId, error: (e as Error).message });
  }
  if (!emails.length && seed.fallback) {
    emails = [{ id: seed.fallback.id, threadId: seed.threadId, orgId: route.orgId, campaignId: seed.campaignId, mailbox: seed.mailbox, lead: seed.leadEmail, fromLead: true, subject: seed.fallback.subject, text: seed.fallback.text, at: seed.fallback.at, isAutoReply: false, senderLabel: seed.leadEmail }];
  }
  const latest = emails.at(-1) ?? null;
  const latestInbound = [...emails].reverse().find((e) => e.fromLead) ?? null;
  const subject = [...emails].reverse().find((e) => e.subject)?.subject ?? seed.fallback?.subject ?? null;

  const { data: existing } = await admin
    .from("conversations")
    .select("id, workspace_id, status, last_message_at, reply_to_email_id, attendee_name, attendee_headline, attendee_profile_url, external_campaign_id, external_campaign_name")
    .eq("channel", "instantly")
    .eq("instantly_org_id", route.orgId)
    .eq("thread_id", seed.threadId)
    .maybeSingle();
  const prospectId = await matchProspect(route.workspaceId, seed.leadEmail);
  const newInbound = !!latestInbound && latestInbound.id !== existing?.reply_to_email_id;

  const row = {
    workspace_id: existing?.workspace_id ?? route.workspaceId,
    channel: "instantly",
    instantly_key_env: route.keyEnv,
    instantly_org_id: route.orgId,
    mailbox: seed.mailbox,
    thread_id: seed.threadId,
    lead_email: seed.leadEmail,
    // Known details are never replaced with blanks (reconciliation and refreshes know less than the webhook).
    attendee_name: seed.lead.realName ? seed.lead.name : ((existing?.attendee_name as string | null) ?? seed.lead.name),
    attendee_headline: [seed.lead.title, seed.lead.company].filter(Boolean).join(" at ") || ((existing?.attendee_headline as string | null) ?? null),
    attendee_profile_url: seed.lead.linkedinUrl ?? ((existing?.attendee_profile_url as string | null) ?? null),
    subject,
    external_campaign_id: externalCampaignId ?? ((existing?.external_campaign_id as string | null) ?? null),
    external_campaign_name: seed.campaignName ?? ((existing?.external_campaign_name as string | null) ?? null),
    ...(prospectId ? { prospect_id: prospectId } : {}),
    ...(latestInbound ? { reply_to_email_id: latestInbound.id } : {}),
    ...(latest
      ? {
          last_message_at: latest.at,
          last_message_preview: latest.text.slice(0, 280),
          last_message_direction: latest.fromLead ? "inbound" : "outbound",
          last_activity_at: latest.at,
        }
      : {}),
    ...(newInbound ? { unread_count: 1, status: "needs_reply" } : {}),
  };

  let conversationId: string;
  if (existing) {
    conversationId = existing.id as string;
    const { workspace_id: _ws, ...patch } = row;
    void _ws;
    await admin.from("conversations").update(patch).eq("id", conversationId);
  } else {
    const { data, error } = await admin.from("conversations").insert(row).select("id").single();
    if (error) {
      // A concurrent delivery created it first.
      const { data: again } = await admin.from("conversations").select("id").eq("channel", "instantly").eq("instantly_org_id", route.orgId).eq("thread_id", seed.threadId).maybeSingle();
      if (!again) throw new Error(`conversation insert failed: ${error.message}`);
      conversationId = again.id as string;
    } else conversationId = data.id as string;
  }

  if (emails.length) {
    const msgs = emails.map((e) => ({
      workspace_id: row.workspace_id,
      conversation_id: conversationId,
      account_id: null,
      external_id: e.id,
      direction: e.fromLead ? "inbound" : "outbound",
      body: e.text,
      subject: e.subject,
      sender_label: e.senderLabel,
      sent_at: e.at,
      status: "sent",
    }));
    const { error } = await admin.from("messages").upsert(msgs, { onConflict: "conversation_id,external_id", ignoreDuplicates: false });
    if (error) logger.warn("instantly.messages_upsert_failed", { conversationId, error: error.message });
    await dropSentPlaceholders(conversationId, emails);
  }

  if (newInbound && latestInbound && !latestInbound.isAutoReply) {
    await onNewReply(row.workspace_id, conversationId, latestInbound, emails, seed, prospectId);
  }
  return conversationId;
}

async function onNewReply(workspaceId: string, conversationId: string, reply: InstantlyEmail, thread: InstantlyEmail[], seed: ThreadSeed, prospectId: string | null) {
  const admin = createAdminClient();
  const before = thread.filter((e) => e.at < reply.at).slice(-8);
  const classification = await classifyReply({
    reply: reply.text,
    channel: "email",
    lastOutbound: [...before].reverse().find((e) => !e.fromLead)?.text ?? null,
    history: before.map((e) => ({ from: e.fromLead ? ("them" as const) : ("us" as const), text: e.text, at: e.at })),
    prospect: { name: seed.lead.name, company: seed.lead.company ?? null, title: seed.lead.title ?? null },
    today: reply.at.slice(0, 10),
  }).catch((e) => {
    logger.warn("instantly.classify_failed", { error: (e as Error).message });
    return null;
  });
  if (classification) {
    const { data } = await admin
      .from("reply_classifications")
      .upsert(
        { workspace_id: workspaceId, prospect_id: prospectId, conversation_id: conversationId, channel: "email", source_ref: reply.id, intent: classification.intent, confidence: Math.round(classification.confidence * 100) / 100, summary: classification.summary, follow_up_on: classification.follow_up_on, referral: classification.referral, model: classification.model },
        { onConflict: "workspace_id,channel,source_ref", ignoreDuplicates: true },
      )
      .select("id");
    if (data?.length) {
      await admin.from("conversations").update({ last_reply_intent: classification.intent }).eq("id", conversationId);
      await admin.from("inbox_events").insert({
        workspace_id: workspaceId,
        conversation_id: conversationId,
        kind: "reply_classified",
        detail: { intent: classification.intent, confidence: classification.confidence, summary: classification.summary, follow_up_on: classification.follow_up_on, channel: "email", model: classification.model, outcomes: [] },
        occurred_at: new Date(Date.parse(reply.at) + 1).toISOString(),
      });
    }
  }
  const who = seed.lead.name;
  const label = classification ? ` (${INTENT_LABEL[classification.intent]})` : "";
  await notifyWorkspace(workspaceId, { kind: "email_reply", title: `${who} replied by email${label}`, body: classification?.summary ?? reply.text.slice(0, 200), link: `/unibox?c=${conversationId}` });
  await recordActivity({ workspaceId, kind: "email_reply", title: `${who} replied by email${label}`, prospectId, conversationId });
  await afterInboundReply({ conversationId, intent: classification?.intent ?? null, messageId: reply.id, text: reply.text, at: reply.at });
}

/** Links an email thread to a prospect with that address, when there's exactly one. */
async function matchProspect(workspaceId: string, email: string): Promise<string | null> {
  const e = normalizeEmail(email);
  if (!e) return null;
  const { data } = await createAdminClient().from("prospects").select("id").eq("workspace_id", workspaceId).eq("email", e).is("deleted_at", null).limit(2);
  return data?.length === 1 ? (data[0].id as string) : null;
}

/** The workspace's record of an Instantly campaign (created on its first reply). */
async function upsertExternalCampaign(workspaceId: string, externalId: string, name: string | null): Promise<string | null> {
  const admin = createAdminClient();
  const { data: found } = await admin.from("external_campaigns").select("id, name").eq("workspace_id", workspaceId).eq("provider", "instantly").eq("external_id", externalId).maybeSingle();
  if (found) {
    if (name && name !== found.name) await admin.from("external_campaigns").update({ name }).eq("id", found.id);
    return found.id as string;
  }
  const { data, error } = await admin
    .from("external_campaigns")
    .upsert({ workspace_id: workspaceId, provider: "instantly", external_id: externalId, name: name ?? "" }, { onConflict: "workspace_id,provider,external_id" })
    .select("id")
    .single();
  if (error) {
    logger.warn("instantly.campaign_upsert_failed", { error: error.message });
    return null;
  }
  return data.id as string;
}

/** Fetches a conversation's thread again (after sending, or when opened). */
export async function refreshConversation(conversationId: string): Promise<void> {
  const admin = createAdminClient();
  const { data: c } = await admin
    .from("conversations")
    .select("workspace_id, instantly_key_env, instantly_org_id, thread_id, mailbox, lead_email, external_campaign_name, attendee_name, attendee_headline, attendee_profile_url, external_campaign_id, external_campaigns(external_id)")
    .eq("id", conversationId)
    .eq("channel", "instantly")
    .maybeSingle();
  if (!c) return;
  await syncThread(
    { workspaceId: c.workspace_id as string, keyEnv: c.instantly_key_env as string, orgId: c.instantly_org_id as string },
    {
      threadId: c.thread_id as string,
      mailbox: c.mailbox as string,
      leadEmail: c.lead_email as string,
      campaignId: (c.external_campaigns as unknown as { external_id: string } | null)?.external_id ?? null,
      campaignName: (c.external_campaign_name as string | null) ?? null,
      lead: { name: (c.attendee_name as string) ?? (c.lead_email as string), linkedinUrl: c.attendee_profile_url as string | null },
    },
  );
}

/**
 * Safety net for missed webhooks: for every routed Instantly workspace, looks
 * at threads with activity since `sinceIso` and syncs the routed ones whose
 * latest email we haven't stored yet.
 */
export async function reconcileInstantly(sinceIso: string, maxPerKey = 100): Promise<{ checked: number; synced: number }> {
  const admin = createAdminClient();
  const { data: routes } = await admin.from("instantly_routes").select("key_env, org_id");
  const keys = [...new Map((routes ?? []).map((r) => [r.org_id as string, r.key_env as string])).entries()];
  let checked = 0;
  let synced = 0;
  for (const [orgId, keyEnv] of keys) {
    if (!instantlyKey(keyEnv)) continue;
    let recent: InstantlyEmail[] = [];
    try {
      recent = await listRecentReplies(keyEnv, sinceIso, maxPerKey);
    } catch (e) {
      logger.warn("instantly.reconcile_list_failed", { keyEnv, error: (e as Error).message });
      continue;
    }
    for (const e of recent) {
      checked++;
      // Missed webhook: still stop LinkedIn for leads an "Add to Instantly" step sent (idempotent).
      if (e.fromLead && !e.isAutoReply) await onInstantlyReply({ campaignId: e.campaignId, leadEmail: e.lead, at: e.at }).catch((err) => logger.warn("instantly.reconcile_reply_stop_failed", { error: (err as Error).message }));
      if (!e.threadId || !e.lead || !e.mailbox) continue;
      const { data: have } = await admin.from("messages").select("id, conversations!inner(instantly_org_id, thread_id)").eq("external_id", e.id).eq("conversations.instantly_org_id", orgId).limit(1);
      if (have?.length) continue;
      const route = await resolveRoute(orgId, e.mailbox);
      if (!route) continue;
      try {
        await syncThread(route, { threadId: e.threadId, mailbox: e.mailbox, leadEmail: e.lead, campaignId: e.campaignId, campaignName: null, lead: { name: leadDisplayName({ leadEmail: e.lead }) } });
        synced++;
      } catch (err) {
        logger.warn("instantly.reconcile_thread_failed", { thread: e.threadId, error: (err as Error).message });
      }
    }
  }
  return { checked, synced };
}

/**
 * A reply sent from foxaim is shown right away as a local placeholder
 * (external_id "sent:<nonce>"). Once Instantly's own copy is in the thread,
 * the placeholder goes.
 */
async function dropSentPlaceholders(conversationId: string, emails: InstantlyEmail[]) {
  const ours = emails.filter((e) => !e.fromLead);
  if (!ours.length) return;
  const admin = createAdminClient();
  const { data: placeholders } = await admin.from("messages").select("id, sent_at").eq("conversation_id", conversationId).like("external_id", "sent:%");
  const drop = (placeholders ?? []).filter((p) => ours.some((e) => Date.parse(e.at) >= Date.parse(p.sent_at as string) - 120_000)).map((p) => p.id as string);
  if (drop.length) await admin.from("messages").delete().in("id", drop);
}
