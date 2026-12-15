import { NextResponse } from "next/server";
import { isAuthorizedCron } from "@/lib/cron";
import { runSignals } from "@/lib/intel/signals";
import { runDueReplyFollowUps, runQuietConnections } from "@/lib/campaigns/recruiter-brain-replies";
import { runMemoryBackfill } from "@/lib/people/memory";
import { runRoleMatches } from "@/lib/intel/role-wakes";
import { logger } from "@/lib/logger";

export const maxDuration = 300;

/**
 * Daily: relationship memory reads replies it hasn't yet (older ones, or ones
 * that came in while the model was down), new campaigns are screened for people
 * RecruiterBrain is waiting on who may fit their role, then RecruiterBrain's follow-ups that came due on conversations (a future
 * action it planned when someone replied), then connections who accepted but
 * never wrote back (RecruiterBrain decides a nudge or nothing), then wakes leads RecruiterBrain is
 * waiting on when a timing signal shows up (a work anniversary coming up, a job
 * change seen on a fresh profile read).
 */
export async function GET(request: Request) {
  if (!isAuthorizedCron(request)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const started = Date.now();
  const memory = await runMemoryBackfill({ deadline: started + 40_000 }).catch((e) => {
    logger.error("cron.memory_backfill_failed", { error: (e as Error).message });
    return null;
  });
  // New roles first: a match brings follow-ups forward, which then run below.
  const roles = await runRoleMatches({ deadline: started + 70_000 }).catch((e) => {
    logger.error("cron.role_matches_failed", { error: (e as Error).message });
    return null;
  });
  const followUps = await runDueReplyFollowUps({ deadline: started + 150_000 }).catch((e) => {
    logger.error("cron.reply_follow_ups_failed", { error: (e as Error).message });
    return null;
  });
  const quiet = await runQuietConnections({ deadline: started + 200_000 }).catch((e) => {
    logger.error("cron.quiet_connections_failed", { error: (e as Error).message });
    return null;
  });
  const result = await runSignals({ deadline: started + 270_000 });
  return NextResponse.json({ ...result, memory, roles, followUps, quiet });
}
