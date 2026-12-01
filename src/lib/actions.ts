import "server-only";
import { z } from "zod";
import { AuthError, ForbiddenError } from "@/lib/auth/context";
import { logger } from "@/lib/logger";

export type ActionResult<T = undefined> = { ok: true; data: T } | { ok: false; error: string; fieldErrors?: Record<string, string[]> };

export class UserFacingError extends Error {}

/** Wraps a server action: validates input with Zod and maps errors to safe messages. */
export function action<S extends z.ZodType, T>(schema: S, handler: (input: z.infer<S>) => Promise<T>) {
  return async (raw: z.input<S>): Promise<ActionResult<T>> => {
    const parsed = schema.safeParse(raw);
    if (!parsed.success) {
      const flat = z.flattenError(parsed.error);
      return { ok: false, error: parsed.error.issues[0]?.message ?? "Invalid input", fieldErrors: flat.fieldErrors as Record<string, string[]> };
    }
    try {
      return { ok: true, data: await handler(parsed.data) };
    } catch (e) {
      if (e instanceof AuthError || e instanceof ForbiddenError || e instanceof UserFacingError) return { ok: false, error: e.message };
      if (e && typeof e === "object" && "digest" in e) throw e; // Next.js redirect/notFound
      logger.error("action.failed", { error: e instanceof Error ? e.message : String(e) });
      return { ok: false, error: "Something went wrong. Please try again." };
    }
  };
}

/** Throws a user-facing error for a Supabase error. */
export function check<T>(res: { data: T; error: { message: string; code?: string } | null }, friendly?: string): T {
  if (res.error) {
    logger.warn("db.error", { code: res.error.code, message: res.error.message });
    if (res.error.code === "42501" || /row-level security/.test(res.error.message)) throw new ForbiddenError();
    if (res.error.code === "23505") throw new UserFacingError(friendly ?? "That already exists.");
    throw new UserFacingError(friendly ?? "Database error. Please try again.");
  }
  return res.data;
}
