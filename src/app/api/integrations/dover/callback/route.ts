import { NextResponse } from "next/server";
import { getUser } from "@/lib/auth/context";
import { audit } from "@/lib/audit";
import { completeDoverAuthorization } from "@/lib/dover/oauth";
import { logger } from "@/lib/logger";

/** Dover sends the admin back here after consent; the tokens are stored for the workspace. */
export async function GET(request: Request) {
  const url = new URL(request.url);
  const back = new URL("/settings", url.origin);
  const user = await getUser();
  if (!user) return NextResponse.redirect(new URL(`/login?next=${encodeURIComponent(url.pathname + url.search)}`, url.origin));
  const code = url.searchParams.get("code");
  const state = url.searchParams.get("state");
  if (!code || !state) {
    back.searchParams.set("dover", url.searchParams.get("error") === "access_denied" ? "cancelled" : "error");
    return NextResponse.redirect(back);
  }
  try {
    const workspaceId = await completeDoverAuthorization(state, code, user.id);
    await audit({ workspaceId, actorId: user.id, action: "dover.connected" });
    back.searchParams.set("dover", "connected");
  } catch (e) {
    logger.warn("dover.connect_failed", { error: (e as Error).message });
    back.searchParams.set("dover", "error");
  }
  return NextResponse.redirect(back);
}
