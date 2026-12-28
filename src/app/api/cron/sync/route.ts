import { NextResponse } from "next/server";
import { isAuthorizedCron } from "@/lib/cron";
import { runPeriodicSync } from "@/lib/sync/periodic";
import { runMpcSync } from "@/lib/mpc/interviews";
import { sweepScorecards } from "@/lib/scorecards/flow";
import { logger } from "@/lib/logger";

export const maxDuration = 300;

/** Hourly: account health, new-connection reconciliation, retention cleanup, post-call scorecards, then new Fathom interviews and Slack resumes for MpcBrain. */
export async function GET(request: Request) {
  if (!isAuthorizedCron(request)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const started = Date.now();
  const sync = await runPeriodicSync();
  const scorecards = await sweepScorecards().catch((e) => {
    logger.error("cron.scorecards_failed", { error: (e as Error).message });
    return null;
  });
  const mpc = await runMpcSync({ deadline: started + 270_000 }).catch((e) => {
    logger.error("cron.mpc_sync_failed", { error: (e as Error).message });
    return null;
  });
  return NextResponse.json({ ...sync, scorecards, mpc });
}
