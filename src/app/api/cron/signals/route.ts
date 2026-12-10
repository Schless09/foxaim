import { NextResponse } from "next/server";
import { isAuthorizedCron } from "@/lib/cron";
import { runSignals } from "@/lib/intel/signals";
import { runDueReplyFollowUps } from "@/lib/campaigns/recruiter-brain-replies";
import { logger } from "@/lib/logger";

export const maxDuration = 300;

/**
 * Daily: RecruiterBrain's follow-ups that came due on conversations (a future
 * action it planned when someone replied), then wakes leads RecruiterBrain is
 * waiting on when a timing signal shows up (a work anniversary coming up, a job
 * change seen on a fresh profile read).
 */
export async function GET(request: Request) {
  if (!isAuthorizedCron(request)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const started = Date.now();
  const followUps = await runDueReplyFollowUps({ deadline: started + 120_000 }).catch((e) => {
    logger.error("cron.reply_follow_ups_failed", { error: (e as Error).message });
    return null;
  });
  const result = await runSignals({ deadline: started + 270_000 });
  return NextResponse.json({ ...result, followUps });
}
