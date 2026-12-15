import { NextResponse } from "next/server";
import { isAuthorizedCron } from "@/lib/cron";
import { runPeriodicSync } from "@/lib/sync/periodic";
import { runMpcFathomSync } from "@/lib/mpc/interviews";
import { logger } from "@/lib/logger";

export const maxDuration = 300;

/** Hourly: account health, new-connection reconciliation, retention cleanup, then new Fathom interviews for MpcBrain. */
export async function GET(request: Request) {
  if (!isAuthorizedCron(request)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const started = Date.now();
  const sync = await runPeriodicSync();
  const mpcInterviews = await runMpcFathomSync({ deadline: started + 270_000 }).catch((e) => {
    logger.error("cron.mpc_fathom_sync_failed", { error: (e as Error).message });
    return null;
  });
  return NextResponse.json({ ...sync, mpcInterviews });
}
