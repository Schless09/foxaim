"use server";
import { z } from "zod";
import { action, UserFacingError } from "@/lib/actions";
import { clientIp, enforceRateLimit } from "@/lib/rate-limit";
import { startSharedConnect } from "@/lib/accounts/connect-links";

/** Public (no login): the visitor holding a share link starts LinkedIn sign-in on Unipile. */
export const startConnectFromLink = action(z.object({ token: z.string().min(20).max(64) }), async ({ token }) => {
  await enforceRateLimit(`connect-link-start:${await clientIp()}`, 20, 3600);
  await enforceRateLimit(`connect-link-token:${token.slice(0, 16)}`, 30, 3600);
  const r = await startSharedConnect(token);
  if (!r.ok) throw new UserFacingError(r.error);
  return { link: r.link };
});
