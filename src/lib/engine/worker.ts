import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";
import { executeJob } from "./executor";
import { reconcileUnknownJobs } from "./reconcile";
import { scheduleCampaigns } from "./scheduler";
import { processPendingWebhooks } from "@/lib/sync/webhooks";
import { processAtlasQueue } from "@/lib/atlas/sync";

/**
 * One engine tick (run every minute by cron). Order matters:
 *  1. process webhook backlog (connection acceptances unblock steps)
 *  2. reconcile unknown outcomes (before anything could resend)
 *  3. schedule campaign steps into jobs
 *  4. execute due jobs — at most one per account per tick (pacing is per account anyway)
 */
export async function runEngineTick({ budgetMs = 50_000 } = {}) {
  const started = Date.now();
  const timeLeft = () => budgetMs - (Date.now() - started);
  const summary: Record<string, unknown> = {};

  summary.webhooks = await processPendingWebhooks(50).catch((e) => ({ error: (e as Error).message }));
  summary.reconcile = await reconcileUnknownJobs(10).catch((e) => ({ error: (e as Error).message }));
  summary.schedule = await scheduleCampaigns().catch((e) => ({ error: (e as Error).message }));

  const admin = createAdminClient();
  const { data: due } = await admin
    .from("sending_jobs")
    .select("id, account_id")
    .eq("status", "scheduled")
    .lte("scheduled_at", new Date().toISOString())
    .order("scheduled_at")
    .limit(300);
  const perAccount = new Map<string, string>();
  for (const j of due ?? []) if (!perAccount.has(j.account_id as string)) perAccount.set(j.account_id as string, j.id as string);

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
  summary.ms = Date.now() - started;
  logger.info("engine.tick", summary);
  return summary;
}
