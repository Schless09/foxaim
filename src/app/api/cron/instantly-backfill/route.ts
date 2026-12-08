import { NextResponse } from "next/server";
import { isAuthorizedCron } from "@/lib/cron";
import { reconcileInstantly } from "@/lib/instantly/inbox";

export const maxDuration = 300;

/**
 * Operator backfill (not scheduled): pulls Instantly replies since `since`
 * (ISO time) for every routed mailbox, e.g. replies that arrived before the
 * webhooks were registered. Safe to run again: stored threads are skipped.
 *
 *   curl -H "Authorization: Bearer $CRON_SECRET" "$APP/api/cron/instantly-backfill?since=2026-11-01T00:00:00Z&max=60"
 */
export async function GET(request: Request) {
  if (!isAuthorizedCron(request)) return NextResponse.json({ error: "unauthorized" }, { status: 401 });
  const url = new URL(request.url);
  const since = url.searchParams.get("since");
  if (!since || Number.isNaN(Date.parse(since))) return NextResponse.json({ error: "pass ?since=<ISO time>" }, { status: 400 });
  const max = Math.min(Math.max(Number(url.searchParams.get("max")) || 60, 1), 200);
  const r = await reconcileInstantly(new Date(since).toISOString(), max);
  return NextResponse.json(r);
}
