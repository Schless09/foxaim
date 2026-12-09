import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";
import { executeJob } from "./executor";
import { reconcileUnknownJobs } from "./reconcile";
import { scheduleCampaigns } from "./scheduler";
import { processPendingWebhooks } from "@/lib/sync/webhooks";
import { processPendingInstantlyEvents } from "@/lib/instantly/inbox";
import { processInstantlyRemovals } from "@/lib/instantly/cross-stop";
import { processAtlasQueue } from "@/lib/atlas/sync";
import { retryReplyAlerts } from "@/lib/inbox/slack-alert";
import { runDueBackfills } from "@/lib/sync/connections";

/**
 * One engine tick (run every minute by cron). Order matters:
 *  1. process webhook backlog (connection acceptances unblock steps)
 *     (and Instantly removals for leads who engaged on LinkedIn)
 *  2. reconcile unknown outcomes (before anything could resend)
 *  3. schedule campaign steps into jobs
 *  4. execute due jobs — at most one per account (LinkedIn or mailbox) per tick
 *  5. run any connection import whose random slot has come, if time is left
 */
export async function runEngineTick({ budgetMs = 50_000 } = {}) {
  const started = Date.now();
  const timeLeft = () => budgetMs - (Date.now() - started);
  const summary: Record<string, unknown> = {};

  summary.webhooks = await processPendingWebhooks(50).catch((e) => ({ error: (e as Error).message }));
  summary.instantly = await processPendingInstantlyEvents(10).catch((e) => ({ error: (e as Error).message }));
  // Leads who engaged on LinkedIn leave their Instantly campaigns (even while the campaign is paused).
  summary.instantlyRemovals = await processInstantlyRemovals(8).catch((e) => ({ error: (e as Error).message }));
  summary.reconcile = await reconcileUnknownJobs(10).catch((e) => ({ error: (e as Error).message }));
  summary.schedule = await scheduleCampaigns().catch((e) => ({ error: (e as Error).message }));

  const admin = createAdminClient();
  const { data: due } = await admin
    .from("sending_jobs")
    .select("id, account_id, action, email_account_id")
    .eq("status", "scheduled")
    .lte("scheduled_at", new Date().toISOString())
    .order("scheduled_at")
    .limit(300);
  // One job per sending identity per tick: a LinkedIn account, or a mailbox for emails.
  const perAccount = new Map<string, string>();
  for (const j of due ?? []) {
    const key = j.action === "email" ? `email:${j.email_account_id ?? j.id}` : (j.account_id as string);
    if (!perAccount.has(key)) perAccount.set(key, j.id as string);
  }

  const results: Record<string, number> = {};
  const queue = [...perAccount.values()];
  const workers = Array.from({ length: 4 }, async () => {
    while (queue.length && timeLeft() > 8_000) {
      const id = queue.shift()!;
      try {
        const r = await executeJob(id);
        results[r.outcome] = (results[r.outcome] ?? 0) + 1;
      } catch (e) {
        logger.error("worker.job_crashed", { job: id, error: (e as Error).message });
        results.crashed = (results.crashed ?? 0) + 1;
      }
    }
  });
  await Promise.all(workers);
  summary.executed = results;
  // CRM sync after sending, with whatever time is left.
  if (timeLeft() > 10_000) summary.atlas = await processAtlasQueue({ timeLeft }).catch((e) => ({ error: (e as Error).message }));
  // Slack reply alerts that Slack refused, retried with backoff.
  if (timeLeft() > 10_000) summary.slackAlerts = await retryReplyAlerts({ timeLeft }).catch((e) => ({ error: (e as Error).message }));
  // Connection import, at each account's own random minute (see runDueBackfills).
  if (timeLeft() > 15_000) summary.backfill = await runDueBackfills().catch((e) => ({ error: (e as Error).message }));
  summary.ms = Date.now() - started;
  logger.info("engine.tick", summary);
  return summary;
}
