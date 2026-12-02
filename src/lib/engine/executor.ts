import "server-only";
/**
 * Job executor — the ONLY module allowed to call LinkedIn-mutating Unipile
 * methods (sendInvitation, startChat, sendMessage, visitProfile). A test
 * (tests/unit/architecture.test.ts) fails the build if any other module does.
 *
 * Flow for every job:
 *   1. safety.claimJob()  -> atomic DB gate (limits, pacing, hours, health)
 *   2. perform the action (or simulate it in workspace test mode)
 *   3. record outcome: succeeded | failed | unknown (never blindly retried)
 *   4. append to sending_logs (full audit: account, prospect, campaign, text, result)
 *   5. advance the campaign prospect
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { getUnipile, UnipileError, describeUnipileError } from "@/lib/unipile";
import { logger } from "@/lib/logger";
import { notifyWorkspace, recordActivity } from "@/lib/audit";
import type { CampaignProspect, CampaignStep, LinkedInAccount, Prospect, SendingJob } from "@/lib/db/types";
import { claimJob } from "./safety";
import { upsertConversation, storeMessage } from "@/lib/sync/inbox";
import { recordNewConnection } from "@/lib/sync/connections";
import { handOffProspect } from "@/lib/campaigns/handoff";

export type ExecResult = { jobId: string; outcome: "succeeded" | "simulated" | "failed" | "unknown" | "deferred" | "blocked"; detail?: string };

type Ctx = { job: SendingJob; account: LinkedInAccount; prospect: Prospect | null; testMode: boolean };

class SkipProspect extends Error {}

/** Enrollment states the engine never moves out of. */
const TERMINAL_CP_STATUSES: CampaignProspect["status"][] = ["replied", "completed", "failed", "skipped", "handed_off"];

export async function executeJob(jobId: string): Promise<ExecResult> {
  const claim = await claimJob(jobId);
  if (!claim.ok) {
    return { jobId, outcome: claim.final ? "blocked" : "deferred", detail: claim.reason };
  }

  const admin = createAdminClient();
  const { data: job } = await admin.from("sending_jobs").select("*").eq("id", jobId).single();
  const { data: account } = await admin.from("linkedin_accounts").select("*").eq("id", job.account_id).single();
  const { data: settings } = await admin.from("workspace_settings").select("test_mode").eq("workspace_id", job.workspace_id).single();
  let prospect: Prospect | null = null;
  if (job.prospect_id) {
    const { data } = await admin.from("prospects").select("*").eq("id", job.prospect_id).eq("workspace_id", job.workspace_id).single();
    prospect = data as Prospect;
  }
  const ctx: Ctx = { job: job as SendingJob, account: account as LinkedInAccount, prospect, testMode: Boolean(settings?.test_mode) };

  try {
    const result = ctx.testMode ? await simulate(ctx) : await perform(ctx);
    await markSucceeded(ctx, result);
    return { jobId, outcome: ctx.testMode ? "simulated" : "succeeded" };
  } catch (e) {
    return handleFailure(ctx, e);
  }
}

// ----------------------------------------------------------------------------- actions

type ActionResult = { chatId?: string | null; messageId?: string | null; invitationId?: string | null; alreadyConnected?: boolean; alreadyInvited?: boolean; providerId?: string | null; note?: string };

async function resolveTarget(ctx: Ctx) {
  const unipile = getUnipile();
  const ident = ctx.job.target_provider_id ?? ctx.prospect?.provider_id ?? ctx.prospect?.public_identifier;
  if (!ident) throw new SkipProspect("Prospect has no LinkedIn identifier");
  const profile = await unipile.getUserProfile(ctx.account.unipile_account_id, ident);
  const admin = createAdminClient();
  if (ctx.prospect && (!ctx.prospect.provider_id || !ctx.prospect.avatar_url)) {
    await admin
      .from("prospects")
      .update({ provider_id: profile.id, avatar_url: profile.public_picture_url ?? ctx.prospect.avatar_url, headline: profile.description?.slice(0, 300) ?? ctx.prospect.headline })
      .eq("id", ctx.prospect.id);
  }
  if (ctx.job.target_provider_id !== profile.id) {
    await admin.from("sending_jobs").update({ target_provider_id: profile.id }).eq("id", ctx.job.id);
    ctx.job.target_provider_id = profile.id;
  }
  if (profile.is_blocked) throw new SkipProspect("Profile is blocked");
  return profile;
}

async function perform(ctx: Ctx): Promise<ActionResult> {
  const unipile = getUnipile();
  const acc = ctx.account.unipile_account_id;
  const text = ctx.job.rendered_message ?? "";

  switch (ctx.job.action) {
    case "connection_request": {
      const profile = await resolveTarget(ctx);
      const distance = profile.specifics?.network_distance;
      if (distance === "FIRST_DEGREE") return { alreadyConnected: true, providerId: profile.id };
      if (profile.specifics?.relation_request_status === "PENDING") return { alreadyInvited: true, providerId: profile.id };
      const inv = await unipile.sendInvitation(acc, { userId: profile.id, message: text || undefined });
      return { invitationId: inv.id, providerId: profile.id };
    }
    case "profile_visit": {
      const profile = await resolveTarget(ctx);
      const token = profile.specifics?.notify_visit_token;
      if (!token) return { providerId: profile.id, note: "visit token unavailable; profile was viewed without notification" };
      await unipile.visitProfile(acc, token);
      return { providerId: profile.id };
    }
    case "message":
    case "inmail": {
      const profile = await resolveTarget(ctx);
      if (ctx.job.action === "message" && profile.specifics?.network_distance !== "FIRST_DEGREE") {
        throw new SkipProspect("Not a 1st-degree connection; LinkedIn messages require a connection");
      }
      if (ctx.job.action === "inmail" && profile.specifics?.can_send_inmail === false) {
        throw new SkipProspect("InMail is not available for this recipient");
      }
      const existing = await findChat(ctx, profile.id);
      if (existing && ctx.job.action === "message") {
        const r = await unipile.sendMessage(acc, existing, text);
        return { chatId: existing, messageId: r.message_id, providerId: profile.id };
      }
      const body = ctx.job.rendered_subject ? `${ctx.job.rendered_subject}\n\n${text}` : text;
      const r = await unipile.startChat(acc, { userId: profile.id, text: body, inmail: ctx.job.action === "inmail" });
      return { chatId: r.chat_id, messageId: r.message_id, providerId: profile.id };
    }
    case "manual_message": {
      const admin = createAdminClient();
      const { data: conv } = await admin.from("conversations").select("unipile_chat_id, attendee_provider_id").eq("id", ctx.job.conversation_id).single();
      if (conv?.unipile_chat_id) {
        const r = await unipile.sendMessage(acc, conv.unipile_chat_id, text);
        return { chatId: conv.unipile_chat_id, messageId: r.message_id, providerId: conv.attendee_provider_id };
      }
      const r = await unipile.startChat(acc, { userId: conv!.attendee_provider_id, text });
      return { chatId: r.chat_id, messageId: r.message_id, providerId: conv!.attendee_provider_id };
    }
  }
}

async function findChat(ctx: Ctx, providerId: string): Promise<string | null> {
  const admin = createAdminClient();
  const { data } = await admin
    .from("conversations")
    .select("unipile_chat_id")
    .eq("account_id", ctx.account.id)
    .eq("attendee_provider_id", providerId)
    .not("unipile_chat_id", "is", null)
    .maybeSingle();
  return (data?.unipile_chat_id as string) ?? null;
}

/** Test mode: no Unipile calls at all; state transitions mirror real sends. */
async function simulate(ctx: Ctx): Promise<ActionResult> {
  const providerId = ctx.job.target_provider_id ?? ctx.prospect?.provider_id ?? `sim_${ctx.prospect?.public_identifier ?? ctx.job.id}`;
  if (!ctx.job.target_provider_id) {
    await createAdminClient().from("sending_jobs").update({ target_provider_id: providerId }).eq("id", ctx.job.id);
    ctx.job.target_provider_id = providerId;
  }
  return { providerId, note: "simulated (test mode)" };
}

// ----------------------------------------------------------------------------- outcomes

async function log(ctx: Ctx, outcome: "success" | "failure" | "unknown" | "blocked" | "simulated", detail: Record<string, unknown>) {
  await createAdminClient().from("sending_logs").insert({
    workspace_id: ctx.job.workspace_id,
    job_id: ctx.job.id,
    account_id: ctx.job.account_id,
    campaign_id: ctx.job.campaign_id,
    prospect_id: ctx.job.prospect_id,
    action: ctx.job.action,
    outcome,
    message: ctx.job.rendered_message,
    detail,
  });
}

async function markSucceeded(ctx: Ctx, r: ActionResult) {
  const admin = createAdminClient();
  const now = new Date().toISOString();
  await admin
    .from("sending_jobs")
    .update({ status: "succeeded", completed_at: now, last_error: null, result: { ...r, simulated: ctx.testMode } })
    .eq("id", ctx.job.id);
  await admin.from("linkedin_accounts").update({ last_success_at: now }).eq("id", ctx.account.id);
  await log(ctx, ctx.testMode ? "simulated" : "success", { ...r });

  const isMessage = ["message", "inmail", "manual_message"].includes(ctx.job.action);
  if (isMessage && r.providerId) {
    const name = ctx.prospect ? [ctx.prospect.first_name, ctx.prospect.last_name].filter(Boolean).join(" ") || null : null;
    const conversation = await upsertConversation(
      ctx.account,
      { providerId: r.providerId, name, profileUrl: ctx.prospect?.linkedin_url ?? null, avatarUrl: ctx.prospect?.avatar_url ?? null, publicIdentifier: ctx.prospect?.public_identifier ?? null },
      r.chatId ?? null,
    );
    await storeMessage({
      account: ctx.account,
      conversation,
      unipileMessageId: r.messageId ?? null,
      direction: "outbound",
      body: ctx.job.rendered_subject ? `${ctx.job.rendered_subject}\n\n${ctx.job.rendered_message ?? ""}` : ctx.job.rendered_message ?? "",
      sentAt: now,
      jobId: ctx.job.id,
    });
    // A person wrote to the prospect from the Unibox: campaign automation stops.
    if (ctx.job.action === "manual_message" && conversation.prospect_id) {
      await handOffProspect(ctx.account.workspace_id, conversation.prospect_id);
    }
  }

  if (ctx.job.campaign_prospect_id) await advanceCampaignProspect(ctx, r);
  if (ctx.job.action === "connection_request" && r.alreadyConnected && r.providerId) {
    await recordNewConnection({
      account: ctx.account,
      user: { id: r.providerId, display_name: ctx.prospect ? [ctx.prospect.first_name, ctx.prospect.last_name].filter(Boolean).join(" ") : null, public_identifier: ctx.prospect?.public_identifier, profile_url: ctx.prospect?.linkedin_url },
      source: "reconcile_profile",
    }).catch((e) => logger.warn("executor.already_connected_record_failed", { error: (e as Error).message }));
  }
}

/** Moves a prospect to its next step after a successful action. */
export async function advanceCampaignProspect(ctx: Pick<Ctx, "job">, r: ActionResult) {
  const admin = createAdminClient();
  const { data: cp } = await admin.from("campaign_prospects").select("*").eq("id", ctx.job.campaign_prospect_id).single();
  if (!cp) return;
  const c = cp as CampaignProspect;
  const { data: steps } = await admin.from("campaign_steps").select("*").eq("campaign_id", c.campaign_id).order("position");
  const list = (steps ?? []) as CampaignStep[];
  const now = new Date();
  const patch: Record<string, unknown> = { last_error: null };

  if (ctx.job.action === "connection_request") {
    if (r.alreadyConnected) Object.assign(patch, { connection_status: "connected", connected_at: c.connected_at ?? now.toISOString() });
    else Object.assign(patch, { connection_status: "pending", invited_at: now.toISOString() });
  }
  const connection = (patch.connection_status as string) ?? c.connection_status;
  const nextIndex = c.current_step + 1;
  const next = list.find((s) => s.position === nextIndex) ?? list[nextIndex];
  patch.current_step = nextIndex;

  if (!next) {
    Object.assign(patch, { status: "completed", completed_at: now.toISOString(), next_action_at: null });
  } else if (next.action === "message" && connection !== "connected") {
    Object.assign(patch, { status: connection === "pending" ? "waiting_connection" : "in_progress", next_action_at: connection === "pending" ? null : new Date(now.getTime() + next.delay_minutes * 60_000).toISOString() });
  } else {
    Object.assign(patch, { status: "in_progress", next_action_at: new Date(now.getTime() + next.delay_minutes * 60_000).toISOString() });
  }
  if (TERMINAL_CP_STATUSES.includes(c.status)) return; // terminal; don't resurrect
  await admin.from("campaign_prospects").update(patch).eq("id", c.id);
}

async function handleFailure(ctx: Ctx, e: unknown): Promise<ExecResult> {
  const admin = createAdminClient();
  const now = new Date();
  const message = describeUnipileError(e);
  const jobId = ctx.job.id;

  if (e instanceof SkipProspect) {
    await admin.from("sending_jobs").update({ status: "failed", last_error: e.message, completed_at: now.toISOString() }).eq("id", jobId);
    if (ctx.job.campaign_prospect_id) {
      await admin.from("campaign_prospects").update({ status: "skipped", last_error: e.message, next_action_at: null }).eq("id", ctx.job.campaign_prospect_id).neq("status", "handed_off");
    }
    await log(ctx, "failure", { error: e.message, skipped: true });
    return { jobId, outcome: "failed", detail: e.message };
  }

  if (!(e instanceof UnipileError)) {
    // Unexpected local error after the claim: we cannot prove nothing was sent.
    await admin.from("sending_jobs").update({ status: "unknown", last_error: message }).eq("id", jobId);
    await log(ctx, "unknown", { error: message });
    logger.error("executor.unexpected", { job: jobId, error: message });
    return { jobId, outcome: "unknown", detail: message };
  }

  if (e.outcome === "unknown") {
    await admin.from("sending_jobs").update({ status: "unknown", last_error: message }).eq("id", jobId);
    await log(ctx, "unknown", { error: message, type: e.type, status: e.status });
    return { jobId, outcome: "unknown", detail: message };
  }

  // From here the action definitely did NOT happen.
  await log(ctx, "failure", { error: message, type: e.type, status: e.status });

  if (e.isAuthError || e.isAccountBlocked) {
    const status = e.isAuthError ? "disconnected" : "errored";
    await admin
      .from("linkedin_accounts")
      .update({ status, status_reason: e.type, status_changed_at: now.toISOString(), last_error: message, last_error_at: now.toISOString(), is_locked: e.type === "api/inactive_subscription" })
      .eq("id", ctx.account.id);
    await requeue(ctx, 60 * 60, message);
    await admin.rpc("engine_cancel_account_jobs", { p_account_id: ctx.account.id, p_reason: "account_" + status });
    await notifyWorkspace(ctx.account.workspace_id, {
      kind: "auth_issue",
      title: `${ctx.account.display_name ?? "LinkedIn account"} needs attention`,
      body: e.isAuthError ? "Authentication expired. Reconnect the account to resume sending." : `Unipile reported: ${e.type}`,
      link: "/accounts",
    }, "manager");
    await recordActivity({ workspaceId: ctx.account.workspace_id, kind: "account_error", title: `${ctx.account.display_name ?? "Account"} ${status}`, accountId: ctx.account.id });
    return { jobId, outcome: "failed", detail: message };
  }

  if (e.isProviderThrottle) {
    // LinkedIn says slow down: pause the account and tell the user.
    await admin
      .from("linkedin_accounts")
      .update({ is_paused: true, paused_reason: `LinkedIn limit reached (${e.type})`, paused_at: now.toISOString(), last_error: message, last_error_at: now.toISOString() })
      .eq("id", ctx.account.id);
    await requeue(ctx, 24 * 3600, message);
    await notifyWorkspace(ctx.account.workspace_id, {
      kind: "limit_reached",
      title: `LinkedIn limit reached on ${ctx.account.display_name ?? "an account"}`,
      body: "Sending was paused for this account. Review its limits before resuming.",
      link: "/accounts",
    }, "manager");
    return { jobId, outcome: "deferred", detail: message };
  }

  if (e.isUnipileThrottle) {
    await requeue(ctx, e.retryAfterSeconds ?? 120, message);
    return { jobId, outcome: "deferred", detail: message };
  }

  if (e.isNotFound && ctx.job.campaign_prospect_id) {
    await admin.from("sending_jobs").update({ status: "failed", last_error: message, completed_at: now.toISOString() }).eq("id", jobId);
    await admin.from("campaign_prospects").update({ status: "failed", last_error: "LinkedIn profile not found", next_action_at: null }).eq("id", ctx.job.campaign_prospect_id).neq("status", "handed_off");
    return { jobId, outcome: "failed", detail: message };
  }

  // Other definite failures: limited retries, then dead-letter.
  const attempts = ctx.job.attempts + 1;
  if (attempts < ctx.job.max_attempts && e.isTransient) {
    await requeue(ctx, 10 * 60 * attempts, message);
    return { jobId, outcome: "deferred", detail: message };
  }
  await admin.from("sending_jobs").update({ status: attempts >= ctx.job.max_attempts ? "dead" : "failed", last_error: message, completed_at: now.toISOString() }).eq("id", jobId);
  if (ctx.job.campaign_prospect_id) {
    await admin.from("campaign_prospects").update({ status: "failed", last_error: message.slice(0, 300), next_action_at: null }).eq("id", ctx.job.campaign_prospect_id).neq("status", "handed_off");
  }
  if (ctx.job.campaign_id) {
    await notifyWorkspace(ctx.account.workspace_id, { kind: "campaign_error", title: "A campaign action failed", body: message.slice(0, 200), link: `/campaigns/${ctx.job.campaign_id}` }, "manager");
  }
  return { jobId, outcome: "failed", detail: message };
}

/** Puts a not-sent job back in the queue, keeping its already-rendered message. */
async function requeue(ctx: Ctx, delaySeconds: number, reason: string) {
  await createAdminClient()
    .from("sending_jobs")
    .update({ status: ctx.job.action === "manual_message" ? "failed" : "scheduled", scheduled_at: new Date(Date.now() + delaySeconds * 1000).toISOString(), last_error: reason, defer_reason: "error_backoff" })
    .eq("id", ctx.job.id);
}
