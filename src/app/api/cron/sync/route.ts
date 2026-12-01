import { NextResponse } from "next/server";
import { isAuthorizedCron } from "@/lib/cron";
import { runPeriodicSync } from "@/lib/sync/periodic";

export const maxDuration = 300;

/** Hourly: account health, new-connection reconciliation, retention cleanup. */
export async function GET(request: Request) {
  if (!isAuthorizedCron(request)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  return NextResponse.json(await runPeriodicSync());
}
