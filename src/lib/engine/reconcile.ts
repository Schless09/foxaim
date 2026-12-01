import "server-only";
/**
 * Reconciliation of jobs whose outcome is UNKNOWN (timeout, network drop, 5xx,
 * crashed worker). We never resend blindly: we first ask LinkedIn (via Unipile)
 * whether the action actually happened.
 *   - happened      -> succeeded (and the campaign advances)
 *   - didn't happen -> rescheduled with the SAME stored message
 *   - can't tell    -> stays unknown; after N checks -> dead + notification
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { getUnipile } from "@/lib/unipile";
import { logger } from "@/lib/logger";
import { notifyWorkspace } from "@/lib/audit";
import type { LinkedInAccount, SendingJob } from "@/lib/db/types";
import { advanceCampaignProspect } from "./executor";
import { storeMessage, upsertConversation } from "@/lib/sync/inbox";

const MAX_RECONCILE_CHECKS = 5;

type Verdict = { happened: true; chatId?: string; messageId?: string } | { happened: false } | { happened: "unknown" };

export async function reconcileUnknownJobs(limit = 10) {
  const admin = createAdminClient();
  await admin.rpc("engine_mark_stale_jobs", { p_older_than: "5 minutes" });
  const { data: jobs } = await admin
    .from("sending_jobs")
    .select("*")
    .eq("status", "unknown")
    .lt("updated_at", new Date(Date.now() - 60_000).toISOString())
    .order("updated_at")
    .limit(limit);
  const out = { resolved: 0, requeued: 0, dead: 0 };
  for (const job of (jobs ?? []) as SendingJob[]) {
    const { data: account } = await admin.from("linkedin_accounts").select("*").eq("id", job.account_id).single();
    if (!account) continue;
    let verdict: Verdict;
    try {
      verdict = await check(job, account as LinkedInAccount);
    } catch (e) {
      logger.warn("reconcile.check_failed", { job: job.id, error: (e as Error).message });
      verdict = { happened: "unknown" };
    }
    const checks = Number((job.result as { reconcile_checks?: number } | null)?.reconcile_checks ?? 0) + 1;

    if (verdict.happened === true) {
      await admin.from("sending_jobs").update({ status: "succeeded", completed_at: new Date().toISOString(), result: { ...(job.result ?? {}), reconciled: true, chatId: verdict.chatId, messageId: verdict.messageId } }).eq("id", job.id);
      await admin.from("sending_logs").insert({ workspace_id: job.workspace_id, job_id: job.id, account_id: job.account_id, campaign_id: job.campaign_id, prospect_id: job.prospect_id, action: job.action, outcome: "success", message: job.rendered_message, detail: { reconciled: true } });
      if (verdict.chatId && job.target_provider_id && job.action !== "connection_request") {
        const conv = await upsertConversation(account as LinkedInAccount, { providerId: job.target_provider_id }, verdict.chatId);
        await storeMessage({ account: account as LinkedInAccount, conversation: conv, unipileMessageId: verdict.messageId ?? null, direction: "outbound", body: job.rendered_message ?? "", sentAt: job.claimed_at ?? new Date().toISOString(), jobId: job.id });
      }
      if (job.campaign_prospect_id) await advanceCampaignProspect({ job }, { providerId: job.target_provider_id });
      out.resolved++;
    } else if (verdict.happened === false) {
      if (job.action === "manual_message") {
        await admin.from("sending_jobs").update({ status: "failed", last_error: "Not delivered (verified). Please resend.", completed_at: new Date().toISOString() }).eq("id", job.id);
      } else if (job.attempts >= job.max_attempts) {
        await admin.from("sending_jobs").update({ status: "dead", last_error: "Max attempts reached", completed_at: new Date().toISOString() }).eq("id", job.id);
        out.dead++;
        continue;
      } else {
        await admin.from("sending_jobs").update({ status: "scheduled", scheduled_at: new Date(Date.now() + 15 * 60_000).toISOString(), defer_reason: "reconciled_not_sent" }).eq("id", job.id);
      }
      out.requeued++;
    } else if (checks >= MAX_RECONCILE_CHECKS) {
      await admin.from("sending_jobs").update({ status: "dead", last_error: "Outcome could not be verified", completed_at: new Date().toISOString(), result: { ...(job.result ?? {}), reconcile_checks: checks } }).eq("id", job.id);
      const what = job.action === "email" ? "an email was sent" : "a LinkedIn action was delivered";
      await notifyWorkspace(job.workspace_id, { kind: "campaign_error", title: "An action could not be verified", body: `We couldn't confirm whether ${what}, so it will not be retried automatically.`, link: job.campaign_id ? `/campaigns/${job.campaign_id}` : "/accounts" }, "manager");
      // An unverifiable email must not stall the rest of the sequence.
      if (job.action === "email" && job.campaign_prospect_id) await advanceCampaignProspect({ job }, {});
      out.dead++;
    } else {
      await admin.from("sending_jobs").update({ result: { ...(job.result ?? {}), reconcile_checks: checks } }).eq("id", job.id);
    }
  }
  return out;
}

async function check(job: SendingJob, account: LinkedInAccount): Promise<Verdict> {
  const unipile = getUnipile();
  const acc = account.unipile_account_id;
  const admin = createAdminClient();
  const { data: ws } = await admin.from("workspace_settings").select("test_mode").eq("workspace_id", job.workspace_id).single();
  if (ws?.test_mode) return { happened: false };

  switch (job.action) {
    case "profile_visit":
      return { happened: true }; // harmless; never repeat a visit
    case "email":
      // No reliable way to look the email up in the sent folder: never resend blindly.
      return { happened: "unknown" };
    case "connection_request": {
      const ident = job.target_provider_id;
      if (!ident) return { happened: false }; // failed before resolving the profile
      const p = await unipile.getUserProfile(acc, ident);
      const d = p.specifics?.network_distance;
      if (p.specifics?.relation_request_status === "PENDING" || d === "FIRST_DEGREE") return { happened: true };
      return { happened: false };
    }
    default: {
      const text = (job.rendered_subject ? `${job.rendered_subject}\n\n${job.rendered_message ?? ""}` : job.rendered_message ?? "").trim();
      const since = new Date(Date.parse(job.claimed_at ?? job.scheduled_at) - 2 * 60_000).toISOString();
      let chatId: string | null = null;
      if (job.conversation_id) {
        const { data } = await admin.from("conversations").select("unipile_chat_id").eq("id", job.conversation_id).single();
        chatId = (data?.unipile_chat_id as string) ?? null;
      }
      if (!chatId && job.target_provider_id) {
        const { data } = await admin.from("conversations").select("unipile_chat_id").eq("account_id", account.id).eq("attendee_provider_id", job.target_provider_id).maybeSingle();
        chatId = (data?.unipile_chat_id as string) ?? null;
      }
      if (!chatId && job.target_provider_id) {
        const chats = await unipile.listChats(acc, { after: since, limit: 25 });
        chatId = chats.data.find((c) => c.user_id === job.target_provider_id)?.id ?? null;
      }
      if (!chatId) return job.target_provider_id ? { happened: false } : { happened: "unknown" };
      const msgs = await unipile.listMessages(acc, chatId, { after: since, limit: 30 });
      const hit = msgs.data.find((m) => m.is_sender && (m.text ?? "").trim() === text);
      return hit ? { happened: true, chatId, messageId: hit.id } : { happened: false };
    }
  }
}
