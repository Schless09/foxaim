import { NextResponse } from "next/server";
import { isAuthorizedCron } from "@/lib/cron";
import { runEngineTick } from "@/lib/engine/worker";

export const maxDuration = 60;

/** Every minute: webhook backlog, reconciliation, scheduling, execution. */
export async function GET(request: Request) {
  if (!isAuthorizedCron(request)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const summary = await runEngineTick({ budgetMs: 50_000 });
  return NextResponse.json(summary);
}
