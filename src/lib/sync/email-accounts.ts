import "server-only";
/**
 * Mailboxes connected through Unipile (Google, Outlook, IMAP) for campaign
 * email steps: Hosted Auth completion, health, and the two inbound signals we
 * act on (replies stop the sequence, bounces are surfaced).
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { getUnipile, UnipileError } from "@/lib/unipile";
import { audit, notifyWorkspace, recordActivity } from "@/lib/audit";
import { logger } from "@/lib/logger";
import { escapeLike, firstAddress, normalizeEmail } from "@/lib/email/address";
import { processProspectReply } from "@/lib/campaigns/reply-intake";
import { INTENT_LABEL } from "@/lib/campaigns/intents";
import type { AccountStatus, EmailAccount } from "@/lib/db/types";
import { EMAIL_PROVIDERS, type UnipileAccount, type UnipileEmail } from "@/lib/unipile/types";

type AuthSession = { id: string; workspace_id: string; user_id: string; kind: string; target_email_account_id: string | null };
type AuthResult = { ok: true; workspaceId: string; accountId?: string; already?: boolean } | { ok: false; error: string };

export const isEmailProvider = (provider: string | null | undefined) => (EMAIL_PROVIDERS as readonly string[]).includes((provider ?? "").toLowerCase());

function toStatus(s: string | null | undefined): AccountStatus {
  return s === "running" || s === "errored" || s === "disconnected" || s === "degraded" || s === "partial" ? s : "errored";
}

async function finish(sessionId: string, unipileAccountId: string) {
  await createAdminClient()
    .from("unipile_auth_sessions")
    .update({ status: "completed", unipile_account_id: unipileAccountId, completed_at: new Date().toISOString() })
    .eq("id", sessionId);
}

/** The mailbox's own address: the primary sender when the provider lists them, else the account name. */
async function mailboxIdentity(remote: UnipileAccount): Promise<{ email_address: string | null; display_name: string | null }> {
  let email: string | null = null;
  let name: string | null = null;
  try {
    const senders = await getUnipile().listEmailSenders(remote.id);
    const main = senders.find((x) => x.is_primary) ?? senders.find((x) => x.is_default) ?? senders[0];
    email = normalizeEmail(main?.email);
    name = main?.display_name ?? null;
  } catch (e) {
    logger.warn("email_account.senders_failed", { error: (e as Error).message }); // IMAP: not supported
  }
  return { email_address: email ?? normalizeEmail(remote.name), display_name: name ?? remote.name ?? null };
}

/** Called by completeHostedAuth for sessions started from “Connect email”. The account was re-fetched with our API key. */
export async function completeEmailHostedAuth(session: AuthSession, remote: UnipileAccount): Promise<AuthResult> {
  const admin = createAdminClient();
  const fail = async (error: string, code: string) => {
    await admin.from("unipile_auth_sessions").update({ status: "failed", error: code }).eq("id", session.id);
    return { ok: false as const, error };
  };
  if (!isEmailProvider(remote.provider)) return fail("That account isn't a mailbox. Connect a Google, Outlook or IMAP email account.", "not_email_provider");

  const workspaceId = session.workspace_id;
  const status = toStatus(remote.status);
  const identity = await mailboxIdentity(remote);
  const now = new Date().toISOString();

  if (session.kind === "reconnect") {
    const { data: target } = await admin.from("email_accounts").select("*").eq("id", session.target_email_account_id).single();
    if (!target || target.unipile_account_id !== remote.id) return fail("A different mailbox was used to reconnect", "account_mismatch");
    await admin.from("email_accounts").update({ status, status_reason: null, status_changed_at: now, last_error: null, ...identity }).eq("id", target.id);
    await finish(session.id, remote.id);
    await audit({ workspaceId, actorId: session.user_id, action: "email_account.reconnected", entityType: "email_account", entityId: target.id });
    await recordActivity({ workspaceId, kind: "account_reconnected", title: `${identity.email_address ?? "Email account"} reconnected` });
    return { ok: true, workspaceId, accountId: target.id as string };
  }

  let { data: existing } = await admin.from("email_accounts").select("id, workspace_id, deleted_at").eq("unipile_account_id", remote.id).maybeSingle();
  if (existing && existing.workspace_id !== workspaceId && !existing.deleted_at) return fail("This mailbox is already connected to another workspace", "account_in_other_workspace");
  // Removing a mailbox deletes it in Unipile, so reconnecting it makes a new Unipile
  // account. Bring back the removed row (and its history) for the same address.
  if (!existing && identity.email_address) {
    const { data: removed } = await admin
      .from("email_accounts")
      .select("id, workspace_id, deleted_at")
      .eq("workspace_id", workspaceId)
      .eq("email_address", identity.email_address)
      .not("deleted_at", "is", null)
      .order("deleted_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (removed) existing = removed;
  }

  const { data: ws } = await admin.from("workspace_settings").select("default_timezone").eq("workspace_id", workspaceId).maybeSingle();
  const row = {
    workspace_id: workspaceId,
    unipile_account_id: remote.id,
    provider: (remote.provider ?? "imap").toLowerCase(),
    status,
    status_changed_at: now,
    connected_by: session.user_id,
    deleted_at: null,
    is_paused: false,
    timezone: (ws?.default_timezone as string) ?? "UTC",
    ...identity,
  };
  let accountId: string;
  if (existing) {
    await admin.from("email_accounts").update(row).eq("id", existing.id);
    accountId = existing.id as string;
  } else {
    const { data, error } = await admin.from("email_accounts").insert(row).select("id").single();
    if (error) {
      if (error.code === "23505") return { ok: false, error: "This mailbox is already connected" };
      throw new Error(error.message);
    }
    accountId = data.id as string;
  }
  await finish(session.id, remote.id);
  await audit({ workspaceId, actorId: session.user_id, action: "email_account.connected", entityType: "email_account", entityId: accountId });
  await recordActivity({ workspaceId, kind: "account_connected", title: `${identity.email_address ?? "Email account"} connected` });
  return { ok: true, workspaceId, accountId };
}

export async function loadEmailAccount(unipileAccountId: string | null): Promise<EmailAccount | null> {
  if (!unipileAccountId) return null;
  const { data } = await createAdminClient().from("email_accounts").select("*").eq("unipile_account_id", unipileAccountId).maybeSingle();
  return (data as EmailAccount) ?? null;
}

/**
 * Status change from a webhook or the periodic check. Pending email jobs don't
 * need cancelling: the email gate defers them while the mailbox is unhealthy.
 */
export async function applyEmailAccountStatus(account: EmailAccount, next: AccountStatus, reason?: string | null) {
  const changed = account.status !== next;
  await createAdminClient()
    .from("email_accounts")
    .update({ status: next, status_reason: reason ?? null, ...(changed ? { status_changed_at: new Date().toISOString() } : {}) })
    .eq("id", account.id);
  if (!changed) return;
  const name = account.email_address ?? account.display_name ?? "Email account";
  if (next === "disconnected" || next === "errored" || next === "removed") {
    await notifyWorkspace(account.workspace_id, {
      kind: next === "disconnected" ? "account_disconnected" : "auth_issue",
      title: next === "disconnected" ? `${name} was disconnected` : next === "removed" ? `${name} was removed from Unipile` : `${name} has an error`,
      body: "Campaign emails from this mailbox are on hold until it's reconnected.",
      link: "/accounts",
    }, "manager");
    await recordActivity({ workspaceId: account.workspace_id, kind: next === "disconnected" ? "account_disconnected" : "account_error", title: `${name} ${next}` });
  } else if (next === "running" && (account.status === "disconnected" || account.status === "errored")) {
    await recordActivity({ workspaceId: account.workspace_id, kind: "account_reconnected", title: `${name} is running again` });
  }
}

export async function refreshEmailAccountStatus(account: EmailAccount) {
  try {
    const remote = await getUnipile().getAccount(account.unipile_account_id);
    await applyEmailAccountStatus(account, toStatus(remote.status));
  } catch (e) {
    if (e instanceof UnipileError && e.isNotFound) await applyEmailAccountStatus(account, "removed", "not found in Unipile");
    else logger.warn("email_account.refresh_failed", { account: account.id, error: (e as Error).message });
  }
}

/** Webhook routing for events that belong to a mailbox. */
export async function routeEmailAccountEvent(type: string, account: EmailAccount, p: Record<string, unknown>): Promise<"processed" | "ignored"> {
  const admin = createAdminClient();
  if (type.startsWith("account.status.")) {
    await applyEmailAccountStatus(account, toStatus(type.replace("account.status.", "")), (p.reason as string) ?? null);
    return "processed";
  }
  if (type === "account.remove") {
    await applyEmailAccountStatus(account, "removed", "removed in Unipile");
    return "processed";
  }
  if (type === "email.new") return (await handleInboundEmail(account, (p.email ?? {}) as UnipileEmail)) ? "processed" : "ignored";
  if (type === "email.new.bounce") {
    const original = (p.email ?? {}) as { id?: string };
    if (!original.id) return "ignored";
    const { data: job } = await admin
      .from("sending_jobs")
      .select("id, workspace_id, account_id, campaign_id, campaign_prospect_id, prospect_id, target_provider_id, target_email, result")
      .eq("email_account_id", account.id)
      .eq("action", "email")
      .eq("result->>emailId", original.id)
      .maybeSingle();
    if (!job) return "ignored";
    const reason = [p.type, p.code, p.reason].filter(Boolean).join(" · ") || "bounced";
    await admin.from("sending_jobs").update({ result: { ...((job.result as object) ?? {}), bounced: true, bounce_reason: reason } }).eq("id", job.id);
    await admin.from("sending_logs").insert({ workspace_id: job.workspace_id, job_id: job.id, account_id: job.account_id, email_account_id: account.id, campaign_id: job.campaign_id, prospect_id: job.prospect_id, action: "email", outcome: "failure", detail: { bounced: true, reason } });
    if (job.campaign_prospect_id) await admin.from("campaign_prospects").update({ last_error: `Email bounced (${String(reason).slice(0, 120)})` }).eq("id", job.campaign_prospect_id);
    const conv = job.target_provider_id
      ? (await admin.from("conversations").select("id").eq("account_id", job.account_id).eq("attendee_provider_id", job.target_provider_id).maybeSingle()).data
      : null;
    if (conv) await admin.from("inbox_events").insert({ workspace_id: job.workspace_id, conversation_id: conv.id, kind: "email_bounced", detail: { to: job.target_email, reason } });
    await recordActivity({ workspaceId: job.workspace_id, kind: "email_bounced", title: `Email to ${job.target_email ?? "a prospect"} bounced`, campaignId: job.campaign_id, prospectId: job.prospect_id });
    return "processed";
  }
  return "ignored";
}

/**
 * A message from a prospect arriving in a campaign mailbox is a reply: stop the
 * sequence (when the campaign says so), surface it in the Unibox, notify.
 */
async function handleInboundEmail(account: EmailAccount, email: UnipileEmail): Promise<boolean> {
  const from = firstAddress(email.from);
  if (!from || from === normalizeEmail(account.email_address)) return false; // our own outbound copy
  const admin = createAdminClient();
  const { data: prospects } = await admin
    .from("prospects")
    .select("id, first_name, last_name, provider_id")
    .eq("workspace_id", account.workspace_id)
    .ilike("email", escapeLike(from))
    .is("deleted_at", null)
    .limit(20);
  if (!prospects?.length) return false;

  const { data: cps } = await admin
    .from("campaign_prospects")
    .select("id, campaign_id, prospect_id, assigned_account_id, status, campaigns!inner(name, email_account_id)")
    .in("prospect_id", prospects.map((x) => x.id as string))
    .eq("campaigns.email_account_id", account.id)
    .in("status", ["pending", "in_progress", "waiting_connection", "completed"]);
  if (!cps?.length) return false;

  const at = email.date ?? new Date().toISOString();
  const text = await emailText(account, email);
  for (const p of prospects) {
    const mine = cps.filter((cp) => cp.prospect_id === p.id);
    if (!mine.length) continue;
    const who = [p.first_name, p.last_name].filter(Boolean).join(" ") || from;
    let conversationId: string | null = null;
    for (const cp of mine) {
      if (conversationId || !cp.assigned_account_id || !p.provider_id) continue;
      const { data: conv } = await admin.from("conversations").select("id, status").eq("account_id", cp.assigned_account_id).eq("attendee_provider_id", p.provider_id).maybeSingle();
      if (!conv) continue;
      conversationId = conv.id as string;
      await admin.from("inbox_events").insert({ workspace_id: account.workspace_id, conversation_id: conv.id, kind: "email_received", detail: { from, subject: email.subject ?? null, snippet: (email.snippet ?? "").slice(0, 300), mailbox: account.email_address }, occurred_at: at });
      await admin.from("conversations").update({ last_activity_at: at, ...(conv.status === "archived" ? {} : { status: "needs_reply" }) }).eq("id", conv.id);
    }
    const { classification, outcomes } = await processProspectReply({
      workspaceId: account.workspace_id,
      prospectId: p.id as string,
      channel: "email",
      text,
      at,
      sourceRef: email.id,
      conversationId,
      campaignProspectIds: mine.map((cp) => cp.id as string),
    });
    const names = [...new Set(mine.map((cp) => (cp.campaigns as unknown as { name: string }).name))].join(", ");
    const did = outcomes.some((o) => o.outcome === "branched") ? " · follow-up steps started" : outcomes.some((o) => o.outcome === "stopped") ? " · sequence stopped" : "";
    await notifyWorkspace(account.workspace_id, {
      kind: "email_reply",
      title: `${who} replied by email${classification ? ` (${INTENT_LABEL[classification.intent]})` : ""}`,
      body: `${email.subject ? `“${email.subject.slice(0, 120)}” · ` : ""}Campaign: ${names}${did}`,
      link: conversationId ? `/unibox?c=${conversationId}` : `/campaigns/${mine[0].campaign_id}`,
    });
    await recordActivity({ workspaceId: account.workspace_id, kind: "email_reply", title: `${who} replied by email`, campaignId: mine[0].campaign_id as string, prospectId: p.id as string, conversationId });
  }
  return true;
}

/** The reply's text for classification: the full plain-text body when Unipile returns it (not stored), else the snippet. */
async function emailText(account: EmailAccount, email: UnipileEmail): Promise<string> {
  try {
    const full = await getUnipile().getEmail(account.unipile_account_id, email.id);
    const body = full.body_plain?.trim();
    if (body) return body;
  } catch (e) {
    logger.warn("email_account.fetch_body_failed", { account: account.id, error: (e as Error).message });
  }
  return [email.subject, email.snippet].filter(Boolean).join("\n\n");
}
