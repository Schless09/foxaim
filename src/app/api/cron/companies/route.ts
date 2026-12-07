import { NextResponse } from "next/server";
import { isAuthorizedCron } from "@/lib/cron";
import { syncWilburCompanies } from "@/lib/companies/sync";
import { matchNetworkPeople } from "@/lib/companies/match";
import { logger } from "@/lib/logger";

export const maxDuration = 300;

/**
 * Every 10 minutes: continue the daily company copy from Wilbur (if one is
 * due or running), then match queued network people to companies.
 */
export async function GET(request: Request) {
  if (!isAuthorizedCron(request)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const start = Date.now();
  const companies = await syncWilburCompanies({ deadline: start + 150_000 });
  let matching: { processed: number } | { error: string };
  try {
    matching = await matchNetworkPeople({ deadline: start + 270_000 });
  } catch (e) {
    matching = { error: (e as Error).message };
    logger.warn("companies.match_failed", { error: (e as Error).message });
  }
  return NextResponse.json({ companies, matching });
}
