import { NextResponse } from "next/server";
import { requireWorkspace } from "@/lib/auth/context";
import { doverAuthorizeUrl } from "@/lib/dover/oauth";
import { logger } from "@/lib/logger";

/** Settings → Replies → Connect Dover: sends a workspace admin to Dover's consent screen. */
export async function GET(request: Request) {
  const back = new URL("/settings", request.url);
  try {
    const { workspace, user } = await requireWorkspace("admin");
    return NextResponse.redirect(await doverAuthorizeUrl(workspace.id, user.id));
  } catch (e) {
    logger.warn("dover.connect_start_failed", { error: (e as Error).message });
    back.searchParams.set("dover", "error");
    return NextResponse.redirect(back);
  }
}
