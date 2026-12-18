import { NextResponse } from "next/server";
import { isAuthorizedCron } from "@/lib/cron";
import { runLayoffIngest } from "@/lib/layoffs/ingest";

export const maxDuration = 300;

/**
 * Daily, before the signals run: brings in new layoffs (California WARN
 * notices and layoffs.fyi) and matches them to companies, so the Layoffs page,
 * the Network filter and RecruiterBrain's layoff wakes see them. See notes/layoffs.md.
 */
export async function GET(request: Request) {
  if (!isAuthorizedCron(request)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  return NextResponse.json(await runLayoffIngest({ deadline: Date.now() + 270_000 }));
}
