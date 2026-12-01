import { NextResponse, type NextRequest } from "next/server";
import { getUser } from "@/lib/auth/context";
import { completeHostedAuth } from "@/lib/sync/accounts";
import { logger } from "@/lib/logger";

/** Unipile Hosted Auth redirect: ?account_id=acc_...&provider=linkedin&state=... (or error_type/...). */
export async function GET(request: NextRequest) {
  const url = request.nextUrl;
  const back = new URL("/accounts", url.origin);
  const errorType = url.searchParams.get("error_type");
  if (errorType) {
    back.searchParams.set("error", url.searchParams.get("error_title") || errorType);
    return NextResponse.redirect(back);
  }
  const accountId = url.searchParams.get("account_id");
  const state = url.searchParams.get("state");
  if (!accountId || !state || !/^[\w-]{1,128}$/.test(accountId) || state.length > 256) {
    back.searchParams.set("error", "Invalid callback");
    return NextResponse.redirect(back);
  }
  const user = await getUser();
  if (!user) return NextResponse.redirect(new URL(`/login?next=${encodeURIComponent(url.pathname + url.search)}`, url.origin));

  try {
    const r = await completeHostedAuth({ state, unipileAccountId: accountId, expectedUserId: user.id });
    if (!r.ok) back.searchParams.set("error", r.error);
    else back.searchParams.set("connected", "1");
  } catch (e) {
    logger.error("hosted_auth.callback_failed", { error: (e as Error).message });
    back.searchParams.set("error", "Could not complete the connection. Please try again.");
  }
  return NextResponse.redirect(back);
}
