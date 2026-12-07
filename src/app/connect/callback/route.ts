import { NextResponse, type NextRequest } from "next/server";
import { completeHostedAuth } from "@/lib/sync/accounts";
import { logger } from "@/lib/logger";

/**
 * Unipile hosted-auth return for share links (no login): ?account_id=...&state=...
 * Only finishes attempts a share link started; the state itself is the secret.
 */
export async function GET(request: NextRequest) {
  const url = request.nextUrl;
  const done = new URL("/connect/done", url.origin);
  const errorType = url.searchParams.get("error_type");
  if (errorType) {
    done.searchParams.set("error", "LinkedIn sign-in didn't finish. Open the link again to retry.");
    return NextResponse.redirect(done);
  }
  const accountId = url.searchParams.get("account_id");
  const state = url.searchParams.get("state");
  if (!accountId || !state || !/^[\w-]{1,128}$/.test(accountId) || state.length > 256) {
    done.searchParams.set("error", "Invalid callback. Open the link again to retry.");
    return NextResponse.redirect(done);
  }
  try {
    const r = await completeHostedAuth({ state, unipileAccountId: accountId, sharedOnly: true });
    if (!r.ok) done.searchParams.set("error", r.error);
    else done.searchParams.set("w", r.workspaceId);
  } catch (e) {
    logger.error("connect_link.callback_failed", { error: (e as Error).message });
    done.searchParams.set("error", "Could not complete the connection. Open the link again to retry.");
  }
  return NextResponse.redirect(done);
}
