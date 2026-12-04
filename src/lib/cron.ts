import "server-only";
import { timingSafeEqual } from "node:crypto";
import { env } from "@/lib/env";
import { logger } from "@/lib/logger";

export type CronRejection = "no_secret_configured" | "missing_header" | "mismatch";

/**
 * Vercel Cron sends `Authorization: Bearer $CRON_SECRET`. A rejected call is
 * logged (path and reason, never the header), so a missing or wrong secret
 * shows up in the runtime logs instead of every scheduled job failing silently.
 */
export function isAuthorizedCron(request: Request) {
  const secret = env().CRON_SECRET;
  if (!secret) {
    if (process.env.NODE_ENV !== "production") return true; // dev convenience only
    return reject(request, "no_secret_configured");
  }
  const header = request.headers.get("authorization");
  if (!header) return reject(request, "missing_header");
  const given = Buffer.from(header);
  const expected = Buffer.from(`Bearer ${secret}`);
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return reject(request, "mismatch");
  return true;
}

function reject(request: Request, reason: CronRejection) {
  let path = request.url;
  try {
    path = new URL(request.url).pathname;
  } catch {
    /* keep as is */
  }
  // With no secret configured every scheduled job is down, so that one is an error.
  if (reason === "no_secret_configured") logger.error("cron.rejected", { path, reason });
  else logger.warn("cron.rejected", { path, reason });
  return false;
}
