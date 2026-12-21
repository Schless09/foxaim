import "server-only";
/**
 * Job executor — the ONLY module allowed to call mutating Unipile methods
 * (sendInvitation, startChat, sendMessage, visitProfile, sendEmail). A test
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
import type { Campaign, CampaignProspect, CampaignStep, EmailAccount, LinkedInAccount, Prospect, SendingJob } from "@/lib/db/types";
import { stepsForTrack, trackOf, triggersOf, waitsForConnection } from "@/lib/campaigns/triggers";
import { advanceFor } from "@/lib/campaigns/step-senders";
import { applyAccept } from "@/lib/campaigns/transitions";
import { normalizeEmail } from "@/lib/email/address";
import { claimJob } from "./safety";
import { CONNECTION_SYNC_RETRY_NOTE, connectionSyncRetryDelay } from "./connection-retry";
import { emailHtmlFromText, prospectVariables, renderStep } from "./render";
import { cleanProfileName } from "./profile-names";
import { NO_EMAIL_ACCOUNT } from "./scheduler";
import { upsertConversation, storeMessage } from "@/lib/sync/inbox";
import { logReplyToAts } from "@/lib/inbox/ats-log";
import { recordExistingConnection } from "@/lib/sync/connections";
import { handOffProspect } from "@/lib/campaigns/handoff";
import { saveProfilePosition } from "@/lib/companies/profile-positions";
import { saveUnipileRead } from "@/lib/intel/profiles";
import { headsUpLiveConversation, outreachRest, restNote } from "@/lib/people/policy";
import type { UnipileUserProfile } from "@/lib/unipile/types";

export type ExecResult = { jobId: string; outcome: "succeeded" | "simulated" | "failed" | "unknown" | "deferred" | "blocked"; detail?: string };

type Ctx = { job: SendingJob; account: LinkedInAccount; emailAccount: EmailAccount | null; prospect: Prospect | null; testMode: boolean };

/** The prospect can't continue the sequence (ends it for them). */
class SkipProspect extends Error {}
/** Only this step can't run for the prospect (e.g. no email address): move on to the next step. */
class SkipStep extends Error {}
/** Nothing was sent; try the same job again later (e.g. LinkedIn hasn't caught up with an accepted invitation). */
class RetryLater extends Error {
  constructor(message: string, readonly delayMinutes: number, readonly note: string) {
    super(message);
  }
}

/** A campaign step that reaches the person (owner requests and Unibox replies are a person's own choice). */
function isCampaignOutreach(j: { action: unknown; campaign_prospect_id: unknown; prospect_id: unknown; is_owner_request: unknown }): boolean {
  return !!j.campaign_prospect_id && !!j.prospect_id && !j.is_owner_request && ["connection_request", "message", "inmail", "email"].includes(j.action as string);
}

/** Enrollment states the engine never moves out of. */
const TERMINAL_CP_STATUSES: CampaignProspect["status"][] = ["replied", "completed", "failed", "skipped", "handed_off"];

export async function executeJob(jobId: string): Promise<ExecResult> {
  const admin = createAdminClient();
  const { data: pre } = await admin.from("sending_jobs").select("action, account_id, campaign_prospect_id, prospect_id, is_owner_request, invitation_id").eq("id", jobId).maybeSingle();
  if (pre && isCampaignOutreach(pre)) {
    // Rules before RecruiterBrain: they left several of this sender's messages unanswered, or said
    // no to anyone, so they rest. The job comes back when the rest ends (the scheduler revives it, same message).
    const rest = await outreachRest(pre.prospect_id as string, new Date(), pre.account_id as string | null);
    if (rest.resting) {
      const { data: held } = await admin.from("sending_jobs").update({ status: "cancelled", last_error: "outreach_rest", completed_at: new Date().toISOString() }).eq("id", jobId).eq("status", "scheduled").select("id");
      if (held?.length) {
        await admin.from("campaign_prospects").update({ status: "in_progress", next_action_at: rest.until, last_error: restNote(rest) }).eq("id", pre.campaign_prospect_id as string).in("status", ["pending", "in_progress"]);
        return { jobId, outcome: "blocked", detail: "outreach_rest" };
      }
    }
  }
  if (pre?.action === "withdraw_invite" && !pre.invitation_id) {
    // Don't spend a LinkedIn action on a withdrawal that no longer applies.
    // (Account-level withdrawals carry their invitation id and were just read from LinkedIn.)
    const moot = await withdrawalMoot(pre.campaign_prospect_id as string | null);
    if (moot) {
      await admin.from("sending_jobs").update({ status: "cancelled", last_error: moot, completed_at: new Date().toISOString() }).eq("id", jobId).eq("status", "scheduled");
      return { jobId, outcome: "blocked", detail: moot };
    }
  }
  const claim = await claimJob(jobId, pre?.action as string | undefined);
  if (!claim.ok) {
    if (claim.final && pre?.action === "email" && pre.campaign_prospect_id) {
      // The mailbox is gone: hold the prospect until a new email account is chosen.
      await admin
        .from("campaign_prospects")
        .update({ status: "paused", last_error: NO_EMAIL_ACCOUNT, next_action_at: null })
        .eq("id", pre.campaign_prospect_id)
        .in("status", ["pending", "in_progress"]);
    }
    return { jobId, outcome: claim.final ? "blocked" : "deferred", detail: claim.reason };
  }

  const { data: job } = await admin.from("sending_jobs").select("*").eq("id", jobId).single();
  const { data: account } = await admin.from("linkedin_accounts").select("*").eq("id", job.account_id).single();
  const { data: settings } = await admin.from("workspace_settings").select("test_mode").eq("workspace_id", job.workspace_id).single();
  let prospect: Prospect | null = null;
  if (job.prospect_id) {
    const { data } = await admin.from("prospects").select("*").eq("id", job.prospect_id).eq("workspace_id", job.workspace_id).single();
    prospect = data as Prospect;
  }
  let emailAccount: EmailAccount | null = null;
  if (job.email_account_id) {
    const { data } = await admin.from("email_accounts").select("*").eq("id", job.email_account_id).eq("workspace_id", job.workspace_id).single();
    emailAccount = data as EmailAccount;
  }
  const ctx: Ctx = { job: job as SendingJob, account: account as LinkedInAccount, emailAccount, prospect, testMode: Boolean(settings?.test_mode) };

  try {
    // Never contact someone who asked to stop (manual Unibox replies are the user's own choice).
    // Withdrawing an invitation contacts no one, so it goes ahead for them too.
    const contacts = ctx.job.action !== "manual_message" && ctx.job.action !== "withdraw_invite";
    if (ctx.prospect?.do_not_contact && contacts) throw new SkipProspect("Do not contact");
    // A deleted prospect is never contacted by a campaign (the DB trigger also cancels their jobs on delete).
    if (ctx.prospect?.deleted_at && contacts) throw new SkipProspect("Prospect deleted");
    const result = ctx.testMode ? await simulate(ctx) : await perform(ctx);
    await markSucceeded(ctx, result);
    if (!ctx.testMode && isCampaignOutreach(ctx.job) && ctx.prospect) {
      // Never held back, but the workspace that's talking with them hears about it.
      const name = [ctx.prospect.first_name, ctx.prospect.last_name].filter(Boolean).join(" ") || null;
      await headsUpLiveConversation({ workspaceId: ctx.job.workspace_id, prospectId: ctx.prospect.id, name }).catch((e) =>
        logger.warn("executor.heads_up_failed", { job: ctx.job.id, error: e instanceof Error ? e.message : String(e) }),
      );
    }
    return { jobId, outcome: ctx.testMode ? "simulated" : "succeeded" };
  } catch (e) {
    return handleFailure(ctx, e);
  }
}

// ----------------------------------------------------------------------------- actions

type ActionResult = {
  chatId?: string | null;
  messageId?: string | null;
  invitationId?: string | null;
  /** withdraw_invite: the invitation is no longer pending on LinkedIn. */
  withdrawn?: boolean;
  alreadyConnected?: boolean;
  alreadyInvited?: boolean;
  providerId?: string | null;
  note?: string;
  emailId?: string | null;
  emailMessageId?: string | null;
  to?: string;
};

/**
 * The experience section rides along on the profile read (no extra LinkedIn
 * request). If Unipile rejects the section parameter (400/422), read the
 * profile without it (and stop asking for the rest of this process) so the
 * send is never blocked by the extra section.
 */
let experienceSectionRejected = false;
async function readTargetProfile(accountId: string, ident: string) {
  const unipile = getUnipile();
  if (experienceSectionRejected) return unipile.getUserProfile(accountId, ident);
  try {
    return await unipile.getUserProfile(accountId, ident, { withExperience: true });
  } catch (e) {
    if (e instanceof UnipileError && (e.status === 400 || e.status === 422)) {
      logger.warn("executor.experience_section_rejected", { status: e.status, error: describeUnipileError(e) });
      experienceSectionRejected = true; // don't spend a second call on every send in this process
      return unipile.getUserProfile(accountId, ident);
    }
    throw e;
  }
}

/**
 * For prospects imported without names: fill them from the profile the action
 * just read (no extra LinkedIn request), then render the step's message once and
 * store it on the job, like the scheduler does for everyone else.
 */
async function renderWithProfileNames(ctx: Ctx, profile: UnipileUserProfile): Promise<string> {
  const admin = createAdminClient();
  if (ctx.prospect) {
    const patch: Partial<Prospect> = {};
    const first = cleanProfileName(profile.first_name);
    const last = cleanProfileName(profile.last_name);
    if (!ctx.prospect.first_name?.trim() && first) patch.first_name = first;
    if (!ctx.prospect.last_name?.trim() && last) patch.last_name = last;
    if (Object.keys(patch).length) {
      await admin.from("prospects").update(patch).eq("id", ctx.prospect.id).eq("workspace_id", ctx.job.workspace_id);
      Object.assign(ctx.prospect, patch);
    }
  }
  const [{ data: step }, { data: campaign }, { data: customRows }] = await Promise.all([
    admin.from("campaign_steps").select("id, action, body, subject").eq("id", ctx.job.step_id!).single(),
    admin.from("campaigns").select("missing_variable_policy, variable_fallbacks").eq("id", ctx.job.campaign_id!).single(),
    ctx.prospect ? admin.from("prospect_custom_fields").select("key, value").eq("prospect_id", ctx.prospect.id) : Promise.resolve({ data: [] }),
  ]);
  if (!step || !campaign || !ctx.prospect) throw new SkipProspect("Campaign step no longer exists");
  const custom = Object.fromEntries((customRows ?? []).map((r) => [r.key as string, (r.value as string) ?? ""]));
  // The template stored on the job is what was scheduled; later edits to the step don't change it.
  const r = renderStep({
    step: { ...(step as Pick<CampaignStep, "id" | "action" | "body" | "subject">), body: ctx.job.template_body ?? (step.body as string) },
    campaign: campaign as Pick<Campaign, "missing_variable_policy" | "variable_fallbacks">,
    campaignProspectId: ctx.job.campaign_prospect_id!,
    vars: prospectVariables(ctx.prospect, custom),
  });
  if (!r.ok) throw new SkipProspect(r.error);
  ctx.job.rendered_message = r.message;
  ctx.job.rendered_subject = r.subject;
  ctx.job.render_pending = false;
  await admin.from("sending_jobs").update({ rendered_message: r.message, rendered_subject: r.subject, render_pending: false }).eq("id", ctx.job.id);
  return r.message ?? "";
}

async function resolveTarget(ctx: Ctx) {
  const ident = ctx.job.target_provider_id ?? ctx.prospect?.provider_id ?? ctx.prospect?.public_identifier;
  if (!ident) throw new SkipProspect("Prospect has no LinkedIn identifier");
  const profile = await readTargetProfile(ctx.account.unipile_account_id, ident);
  const admin = createAdminClient();
  // Best effort: the lead's current employer for company matching. Never blocks the send.
  await saveProfilePosition(admin, ctx.job.workspace_id, profile).catch((e) =>
    logger.warn("executor.profile_position_failed", { job: ctx.job.id, error: e instanceof Error ? e.message : String(e) }),
  );
  // Best effort: the whole profile (work history with dates) for the AI's context. Never blocks the send.
  await saveUnipileRead(ctx.job.workspace_id, ctx.prospect?.id, profile).catch((e) =>
    logger.warn("executor.profile_save_failed", { job: ctx.job.id, error: e instanceof Error ? e.message : String(e) }),
  );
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
  let text = ctx.job.rendered_message ?? "";

  switch (ctx.job.action) {
    case "withdraw_invite":
      return withdrawInvitation(ctx);
    case "connection_request": {
      const profile = await resolveTarget(ctx);
      if (ctx.job.render_pending) text = await renderWithProfileNames(ctx, profile);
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
      if (ctx.job.render_pending) text = await renderWithProfileNames(ctx, profile);
      if (ctx.job.action === "message" && profile.specifics?.network_distance !== "FIRST_DEGREE") {
        const delay = connectionSyncRetryDelay({ attempt: ctx.job.attempts, knownConnected: await knownConnected(ctx) });
        if (delay !== null) {
          throw new RetryLater(`LinkedIn still shows ${profile.specifics?.network_distance ?? "no connection"} after the invitation was accepted`, delay, CONNECTION_SYNC_RETRY_NOTE);
        }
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
    case "email": {
      if (!ctx.emailAccount) throw new SkipStep("No email account for this job");
      const to = await resolveRecipientEmail(ctx, { allowLinkedInLookup: true });
      if (!to) throw new SkipStep("No email address for this prospect");
      const name = prospectName(ctx);
      const r = await unipile.sendEmail(ctx.emailAccount.unipile_account_id, {
        to: [{ email: to, display_name: name }],
        subject: ctx.job.rendered_subject ?? "",
        plainText: text,
        html: emailHtmlFromText(text),
      });
      return { emailId: r.id, emailMessageId: r.message_id, to, providerId: ctx.job.target_provider_id ?? ctx.prospect?.provider_id ?? null };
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

const prospectName = (ctx: Pick<Ctx, "prospect">) => (ctx.prospect ? [ctx.prospect.first_name, ctx.prospect.last_name].filter(Boolean).join(" ") || null : null);

/**
 * Recipient for an email step: the address stored on the job, then the
 * prospect's, then (live mode only, best effort) the email a 1st-degree
 * connection shares on LinkedIn, read through the prospect's LinkedIn sender.
 * A found address is saved on the prospect so it's only looked up once.
 */
async function resolveRecipientEmail(ctx: Ctx, opts: { allowLinkedInLookup: boolean }): Promise<string | null> {
  const known = normalizeEmail(ctx.job.target_email) ?? normalizeEmail(ctx.prospect?.email);
  if (known) return known;
  if (!opts.allowLinkedInLookup || !ctx.prospect || ctx.account.status !== "running") return null;
  const ident = ctx.prospect.provider_id ?? ctx.prospect.public_identifier;
  if (!ident) return null;
  try {
    const profile = await getUnipile().getUserProfile(ctx.account.unipile_account_id, ident);
    const found = linkedInContactEmail(profile);
    if (!found) return null;
    const admin = createAdminClient();
    await admin.from("prospects").update({ email: found }).eq("id", ctx.prospect.id).is("email", null);
    await admin.from("sending_jobs").update({ target_email: found }).eq("id", ctx.job.id);
    return found;
  } catch (e) {
    logger.warn("executor.contact_email_lookup_failed", { job: ctx.job.id, error: describeUnipileError(e) });
    return null;
  }
}

/** LinkedIn only exposes contact info to 1st-degree connections who chose to share it. Field names vary, so read defensively. */
export function linkedInContactEmail(profile: unknown): string | null {
  const ci = (profile as { contact_info?: { emails?: unknown; email?: unknown } } | null)?.contact_info;
  if (!ci) return null;
  const list = Array.isArray(ci.emails) ? ci.emails : ci.email ? [ci.email] : [];
  for (const item of list) {
    const v = typeof item === "string" ? item : (item as { email?: unknown; address?: unknown })?.email ?? (item as { address?: unknown })?.address;
    const n = typeof v === "string" ? normalizeEmail(v) : null;
    if (n) return n;
  }
  return null;
}

/** We have our own evidence (webhook, inbox or relations sync) that the prospect is connected to this sender. */
async function knownConnected(ctx: Ctx): Promise<boolean> {
  if (!ctx.job.campaign_prospect_id) return false;
  const { data } = await createAdminClient().from("campaign_prospects").select("connection_status").eq("id", ctx.job.campaign_prospect_id).maybeSingle();
  return data?.connection_status === "connected";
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
// ----------------------------------------------------------------------------- withdrawals

/**
 * An account-level withdrawal may have cancelled an invitation a campaign sent:
 * its enrollments on this account stop waiting for it, and the campaign won't
 * queue a withdrawal of its own.
 */
async function markAccountWithdrawal(ctx: Ctx, providerId: string, at: string) {
  const admin = createAdminClient();
  const { data: people } = await admin.from("prospects").select("id").eq("workspace_id", ctx.job.workspace_id).eq("provider_id", providerId);
  const ids = (people ?? []).map((p) => p.id as string);
  if (!ids.length) return;
  const { error } = await admin
    .from("campaign_prospects")
    .update({ connection_status: "not_connected", invite_withdrawn_at: at })
    .in("prospect_id", ids)
    .eq("assigned_account_id", ctx.account.id)
    .eq("connection_status", "pending");
  if (error) logger.warn("executor.account_withdrawal_mark_failed", { job: ctx.job.id, error: error.message });
}

/** Why a queued withdrawal no longer applies (they accepted or replied), or null. */
async function withdrawalMoot(cpId: string | null): Promise<string | null> {
  if (!cpId) return "No campaign enrollment";
  const { data: cp } = await createAdminClient().from("campaign_prospects").select("connection_status, replied_at, status").eq("id", cpId).maybeSingle();
  if (!cp) return "Enrollment removed";
  if (cp.connection_status === "connected") return "Invitation accepted";
  if (cp.connection_status !== "pending") return "No pending invitation";
  if (cp.replied_at || cp.status === "replied") return "Prospect replied";
  return null;
}

/**
 * Withdraws the pending invitation. Its id is the one Unipile returned when
 * it was sent; if that wasn't recorded (e.g. it was sent outside a campaign),
 * the account's sent invitations are searched for this person.
 */
async function withdrawInvitation(ctx: Ctx): Promise<ActionResult> {
  const admin = createAdminClient();
  const acc = ctx.account.unipile_account_id;
  const providerId = ctx.job.target_provider_id ?? ctx.prospect?.provider_id ?? null;
  if (ctx.job.invitation_id) {
    // Account-level withdrawal (auto-withdraw of old invitations): the id was read from LinkedIn.
    await getUnipile().cancelInvitation(acc, ctx.job.invitation_id);
    return { withdrawn: true, invitationId: ctx.job.invitation_id, providerId };
  }
  const { data: sent } = await admin
    .from("sending_jobs")
    .select("result")
    .eq("campaign_prospect_id", ctx.job.campaign_prospect_id!)
    .eq("account_id", ctx.job.account_id)
    .eq("action", "connection_request")
    .eq("status", "succeeded")
    .order("completed_at", { ascending: false })
    .limit(1)
    .maybeSingle();
  let invitationId = ((sent?.result ?? null) as { invitationId?: string | null } | null)?.invitationId ?? null;

  if (!invitationId) {
    const ident = ctx.prospect?.public_identifier?.toLowerCase() ?? null;
    const unipile = getUnipile();
    for (let page = 0; page < 5 && !invitationId; page++) {
      const r = await unipile.listSentInvitations(acc, { offset: page * 100, limit: 100 });
      const hit = (r.data ?? []).find((i) => i.type === "sent" && ((providerId && i.user?.id === providerId) || (ident && i.user?.public_identifier?.toLowerCase() === ident)));
      if (hit) invitationId = hit.id;
      if ((r.data ?? []).length < 100) break;
    }
    if (!invitationId) return { withdrawn: false, providerId, note: "No pending invitation found on LinkedIn (already answered or withdrawn)" };
  }

  await getUnipile().cancelInvitation(acc, invitationId);
  return { withdrawn: true, invitationId, providerId };
}

async function simulate(ctx: Ctx): Promise<ActionResult> {
  if (ctx.job.action === "withdraw_invite") return { withdrawn: true, providerId: ctx.job.target_provider_id, note: "simulated (test mode)" };
  if (ctx.job.action === "email") {
    // Mirrors the real send: without an address the step is skipped. Test mode never reads LinkedIn.
    const to = await resolveRecipientEmail(ctx, { allowLinkedInLookup: false });
    if (!to) throw new SkipStep("No email address for this prospect");
    return { to, providerId: ctx.job.target_provider_id ?? ctx.prospect?.provider_id ?? null, note: "simulated (test mode)" };
  }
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
    email_account_id: ctx.job.email_account_id ?? null,
    campaign_id: ctx.job.campaign_id,
    prospect_id: ctx.job.prospect_id,
    action: ctx.job.action,
    outcome,
    message: ctx.job.rendered_message,
    detail: ctx.job.action === "email" ? { ...detail, subject: ctx.job.rendered_subject } : detail,
  });
}

async function markSucceeded(ctx: Ctx, r: ActionResult) {
  const admin = createAdminClient();
  const now = new Date().toISOString();
  await admin
    .from("sending_jobs")
    .update({ status: "succeeded", completed_at: now, last_error: null, result: { ...r, simulated: ctx.testMode } })
    .eq("id", ctx.job.id);
  if (ctx.job.action === "email" && ctx.emailAccount) {
    await admin.from("email_accounts").update({ last_success_at: now, last_error: null }).eq("id", ctx.emailAccount.id);
  } else {
    await admin.from("linkedin_accounts").update({ last_success_at: now }).eq("id", ctx.account.id);
  }
  await log(ctx, ctx.testMode ? "simulated" : "success", { ...r });
  // Keep the account's pending-invitation count current between reads (it drives the send cap).
  const pendingDelta = ctx.testMode ? 0 : ctx.job.action === "connection_request" && !r.alreadyConnected && !r.alreadyInvited ? 1 : ctx.job.action === "withdraw_invite" && r.withdrawn ? -1 : 0;
  if (pendingDelta) {
    // Best effort: the next read from LinkedIn corrects the count anyway.
    try {
      const { error } = await admin.rpc("engine_adjust_pending_invites", { p_account_id: ctx.account.id, p_delta: pendingDelta });
      if (error) throw new Error(error.message);
    } catch (e) {
      logger.warn("executor.pending_invites_adjust_failed", { account: ctx.account.id, error: (e as Error).message });
    }
  }
  const { data: sentDrafts } = await admin.from("ai_drafts").update({ status: "sent" }).eq("job_id", ctx.job.id).eq("status", "approved").select("source, conversation_id, decided_by");
  // An approved reply draft: clear the conversation's draft and mark its Slack alert as sent.
  for (const d of sentDrafts ?? []) {
    if (d.source !== "reply" || !d.conversation_id) continue;
    await import("@/lib/inbox/draft-sent")
      .then((m) => m.closeConversationAfterDraftSent({ conversationId: d.conversation_id as string, decidedBy: (d.decided_by as string | null) ?? null, simulated: ctx.testMode }))
      .catch((e) => logger.warn("executor.draft_sent_followup_failed", { job: ctx.job.id, error: e instanceof Error ? e.message : String(e) }));
  }
  if (ctx.job.action === "email") await recordEmailTimeline(ctx, r, now);

  const isMessage = ["message", "inmail", "manual_message"].includes(ctx.job.action);
  if (isMessage && r.providerId) {
    const name = ctx.prospect ? [ctx.prospect.first_name, ctx.prospect.last_name].filter(Boolean).join(" ") || null : null;
    const conversation = await upsertConversation(
      ctx.account,
      { providerId: r.providerId, name, profileUrl: ctx.prospect?.linkedin_url ?? null, avatarUrl: ctx.prospect?.avatar_url ?? null, publicIdentifier: ctx.prospect?.public_identifier ?? null },
      r.chatId ?? null,
    );
    const body = ctx.job.rendered_subject ? `${ctx.job.rendered_subject}\n\n${ctx.job.rendered_message ?? ""}` : ctx.job.rendered_message ?? "";
    const stored = await storeMessage({
      account: ctx.account,
      conversation,
      unipileMessageId: r.messageId ?? null,
      direction: "outbound",
      body,
      sentAt: now,
      jobId: ctx.job.id,
    });
    // An answer to someone who replied (from the Unibox or Slack) goes to the ATS and Atlas,
    // like one written in LinkedIn itself. Stored here, the webhook won't see it as new, so log it now.
    // Keyed by the LinkedIn message id, as the webhook would, so it's never noted twice.
    if (stored.inserted) {
      const { count: inbound } = await admin.from("messages").select("id", { count: "exact", head: true }).eq("conversation_id", conversation.id).eq("direction", "inbound");
      if ((inbound ?? 0) > 0) {
        await logReplyToAts({ conversationId: conversation.id, direction: "outbound", messageKey: r.messageId ?? `job:${ctx.job.id}`, text: body, at: now }).catch((e) =>
          logger.warn("executor.ats_log_failed", { job: ctx.job.id, error: (e as Error).message }),
        );
      }
    }
    // A person wrote to the prospect from the Unibox: campaign automation stops.
    if (ctx.job.action === "manual_message" && conversation.prospect_id) {
      await handOffProspect(ctx.account.workspace_id, conversation.prospect_id);
    }
  }

  if (ctx.job.action === "withdraw_invite") {
    // Not a sequence step: the prospect's steps are where the timeout left them.
    if (r.withdrawn && ctx.job.campaign_prospect_id) {
      await admin.from("campaign_prospects").update({ connection_status: "not_connected" }).eq("id", ctx.job.campaign_prospect_id).eq("connection_status", "pending");
    } else if (r.withdrawn && r.providerId) {
      await markAccountWithdrawal(ctx, r.providerId, now);
    }
    return;
  }
  if (ctx.job.campaign_prospect_id) await advanceCampaignProspect(ctx, r);
  // Already connected is not an acceptance: no "new connection" event, badge or
  // notification (the campaign's own accept trigger is handled above).
  if (ctx.job.action === "connection_request" && r.alreadyConnected && r.providerId) {
    await recordExistingConnection(ctx.account, {
      id: r.providerId,
      display_name: ctx.prospect ? [ctx.prospect.first_name, ctx.prospect.last_name].filter(Boolean).join(" ") : null,
      public_identifier: ctx.prospect?.public_identifier,
      profile_url: ctx.prospect?.linkedin_url,
    }).catch((e) => logger.warn("executor.already_connected_record_failed", { error: (e as Error).message }));
  }
}

/** Shows the sent email in the prospect's Unibox conversation (when one exists for the LinkedIn sender). */
async function recordEmailTimeline(ctx: Ctx, r: ActionResult, at: string) {
  const providerId = r.providerId ?? ctx.job.target_provider_id;
  if (!providerId) return;
  const admin = createAdminClient();
  const { data: conv } = await admin.from("conversations").select("id").eq("account_id", ctx.account.id).eq("attendee_provider_id", providerId).maybeSingle();
  if (!conv) return;
  await admin.from("inbox_events").insert({
    workspace_id: ctx.job.workspace_id,
    conversation_id: conv.id,
    kind: "email_sent",
    detail: { to: r.to, subject: ctx.job.rendered_subject, from: ctx.emailAccount?.email_address ?? null, job_id: ctx.job.id, simulated: ctx.testMode },
    occurred_at: at,
  });
}

/** Moves a prospect to its next step after a successful action. */
export async function advanceCampaignProspect(ctx: Pick<Ctx, "job">, r: ActionResult) {
  const admin = createAdminClient();
  const { data: cp } = await admin.from("campaign_prospects").select("*").eq("id", ctx.job.campaign_prospect_id).single();
  if (!cp) return;
  const c = cp as CampaignProspect;
  const { data: steps } = await admin.from("campaign_steps").select("*").eq("campaign_id", c.campaign_id).order("position");
  const track = trackOf(c);
  const list = stepsForTrack((steps ?? []) as CampaignStep[], track);
  const { data: camp } = await admin.from("campaigns").select("on_accept").eq("id", c.campaign_id).single();
  const triggers = triggersOf(camp);
  const now = new Date();
  const patch: Record<string, unknown> = { last_error: null };

  if (ctx.job.action === "connection_request") {
    if (r.alreadyConnected) Object.assign(patch, { connection_status: "connected", connected_at: c.connected_at ?? now.toISOString() });
    else Object.assign(patch, { connection_status: "pending", invited_at: now.toISOString() });
  }
  const connection = (patch.connection_status as string) ?? c.connection_status;
  // The next step that runs for this lead's sender (steps limited to other senders are skipped).
  const { index: nextIndex, step: next } = advanceFor(list, c.current_step, c.assigned_account_id);
  patch.current_step = nextIndex;

  if (!next) {
    Object.assign(patch, { status: "completed", completed_at: now.toISOString(), next_action_at: null });
  } else if (connection !== "connected" && waitsForConnection(next.action, track, triggers)) {
    Object.assign(patch, { status: connection === "pending" ? "waiting_connection" : "in_progress", next_action_at: connection === "pending" ? null : new Date(now.getTime() + next.delay_minutes * 60_000).toISOString() });
  } else {
    Object.assign(patch, { status: "in_progress", next_action_at: new Date(now.getTime() + next.delay_minutes * 60_000).toISOString() });
  }
  if (TERMINAL_CP_STATUSES.includes(c.status)) return; // terminal; don't resurrect
  await admin.from("campaign_prospects").update(patch).eq("id", c.id);
  // Already a connection when we tried to invite: that counts as accepted for the campaign's trigger.
  if (ctx.job.action === "connection_request" && r.alreadyConnected && triggers.on_accept === "branch") {
    await applyAccept(c.id, now.toISOString());
  }
}

async function handleFailure(ctx: Ctx, e: unknown): Promise<ExecResult> {
  const admin = createAdminClient();
  const now = new Date();
  const message = describeUnipileError(e);
  const jobId = ctx.job.id;

  if (e instanceof RetryLater) {
    await requeue(ctx, e.delayMinutes * 60, e.message, "awaiting_connection");
    if (ctx.job.campaign_prospect_id) {
      await admin.from("campaign_prospects").update({ last_error: e.note }).eq("id", ctx.job.campaign_prospect_id);
    }
    await log(ctx, "blocked", { error: e.message, retry_in_minutes: e.delayMinutes, attempt: ctx.job.attempts });
    return { jobId, outcome: "deferred", detail: e.message };
  }
  if (e instanceof SkipStep) {
    await admin.from("sending_jobs").update({ status: "failed", last_error: e.message, completed_at: now.toISOString() }).eq("id", jobId);
    await log(ctx, "failure", { error: e.message, skipped_step: true });
    if (ctx.job.campaign_prospect_id) await advanceCampaignProspect(ctx, {});
    return { jobId, outcome: "failed", detail: e.message };
  }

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
  if (ctx.job.action === "email") return handleEmailFailure(ctx, e, message);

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

  if (ctx.job.action === "withdraw_invite" && !e.isTransient) {
    // Nothing to retry (e.g. the invitation was already answered): the prospect's steps are unaffected.
    await admin.from("sending_jobs").update({ status: "failed", last_error: message, completed_at: now.toISOString() }).eq("id", jobId);
    return { jobId, outcome: "failed", detail: message };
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
  if (ctx.job.action === "withdraw_invite") return { jobId, outcome: "failed", detail: message };
  if (ctx.job.campaign_prospect_id) {
    await admin.from("campaign_prospects").update({ status: "failed", last_error: message.slice(0, 300), next_action_at: null }).eq("id", ctx.job.campaign_prospect_id).neq("status", "handed_off");
  }
  if (ctx.job.campaign_id) {
    await notifyWorkspace(ctx.account.workspace_id, { kind: "campaign_error", title: "A campaign action failed", body: message.slice(0, 200), link: `/campaigns/${ctx.job.campaign_id}` }, "manager");
  }
  return { jobId, outcome: "failed", detail: message };
}

/** Definite (not-sent) email failures: problems are attributed to the MAILBOX, never to the LinkedIn account. */
async function handleEmailFailure(ctx: Ctx, e: UnipileError, message: string): Promise<ExecResult> {
  const admin = createAdminClient();
  const now = new Date().toISOString();
  const jobId = ctx.job.id;
  const mailbox = ctx.emailAccount;
  const label = mailbox?.email_address ?? mailbox?.display_name ?? "Email account";

  if (mailbox && (e.isAuthError || e.isAccountBlocked)) {
    const status = e.isAuthError ? "disconnected" : "errored";
    await admin.from("email_accounts").update({ status, status_reason: e.type, status_changed_at: now, last_error: message, last_error_at: now }).eq("id", mailbox.id);
    await requeue(ctx, 60 * 60, message);
    await notifyWorkspace(ctx.job.workspace_id, {
      kind: "auth_issue",
      title: `${label} needs attention`,
      body: e.isAuthError ? "Authentication expired. Reconnect the mailbox to resume campaign emails." : `Unipile reported: ${e.type}`,
      link: "/accounts",
    }, "manager");
    return { jobId, outcome: "failed", detail: message };
  }

  if (e.isUnipileThrottle || e.type === "provider/too_many_requests") {
    if (mailbox) await admin.from("email_accounts").update({ last_error: message, last_error_at: now }).eq("id", mailbox.id);
    await requeue(ctx, e.retryAfterSeconds ?? (e.isUnipileThrottle ? 120 : 3600), message);
    return { jobId, outcome: "deferred", detail: message };
  }

  if (mailbox) await admin.from("email_accounts").update({ last_error: message, last_error_at: now }).eq("id", mailbox.id);

  // Rejected request (bad recipient, content refused...): skip this step only, the LinkedIn sequence goes on.
  if (e.status >= 400 && e.status < 500) {
    await admin.from("sending_jobs").update({ status: "failed", last_error: message, completed_at: now }).eq("id", jobId);
    if (ctx.job.campaign_prospect_id) await advanceCampaignProspect(ctx, {});
    return { jobId, outcome: "failed", detail: message };
  }

  const attempts = ctx.job.attempts + 1;
  if (attempts < ctx.job.max_attempts) {
    await requeue(ctx, 10 * 60 * attempts, message);
    return { jobId, outcome: "deferred", detail: message };
  }
  await admin.from("sending_jobs").update({ status: "dead", last_error: message, completed_at: now }).eq("id", jobId);
  if (ctx.job.campaign_prospect_id) await advanceCampaignProspect(ctx, {});
  if (ctx.job.campaign_id) {
    await notifyWorkspace(ctx.job.workspace_id, { kind: "campaign_error", title: "A campaign email failed", body: message.slice(0, 200), link: `/campaigns/${ctx.job.campaign_id}` }, "manager");
  }
  return { jobId, outcome: "failed", detail: message };
}

/** Puts a not-sent job back in the queue, keeping its already-rendered message. */
async function requeue(ctx: Ctx, delaySeconds: number, reason: string, deferReason = "error_backoff") {
  await createAdminClient()
    .from("sending_jobs")
    .update({ status: ctx.job.action === "manual_message" ? "failed" : "scheduled", scheduled_at: new Date(Date.now() + delaySeconds * 1000).toISOString(), last_error: reason, defer_reason: deferReason })
    .eq("id", ctx.job.id);
}
