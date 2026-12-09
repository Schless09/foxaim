import { NextResponse } from "next/server";
import { isAuthorizedCron } from "@/lib/cron";
import { runSignals } from "@/lib/intel/signals";

export const maxDuration = 300;

/**
 * Daily: wakes leads the AI is waiting on when a timing signal shows up (a
 * work anniversary coming up, a job change seen on a fresh profile read).
 */
export async function GET(request: Request) {
  if (!isAuthorizedCron(request)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const result = await runSignals({ deadline: Date.now() + 270_000 });
  return NextResponse.json(result);
}
