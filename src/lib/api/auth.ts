import "server-only";
/**
 * API key authentication for /api/v1 and the MCP server.
 *
 * The returned context carries the service-role client: RLS does NOT apply, so
 * every query made with it must be scoped to `ctx.workspaceId`. The key's
 * creator is re-checked (still manager+ in the workspace) on every request by
 * verify_api_key().
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";
import { ForbiddenError } from "@/lib/auth/context";
import { UserFacingError } from "@/lib/actions";
import { IngestError } from "@/lib/prospects/ingest";
import type { ApiKeyPrincipal, ApiKeyScope, WorkspaceRole } from "@/lib/db/types";
import { ApiError, detectClient, errorBody, extractApiKey, insufficientScope, rateLimited, unauthorized } from "./http";

/** Requests per key per window. */
export const API_RATE_LIMIT = { limit: 120, windowSeconds: 60 };

export type ApiContext = {
  /** Set when authenticated with an API key. */
  keyId: string | null;
  /** Set when authenticated with an OAuth access token (connected app). */
  grantId: string | null;
  workspaceId: string;
  userId: string;
  role: WorkspaceRole;
  scopes: ApiKeyScope[];
  client: string;
  /** Service-role client. Always filter by workspaceId. */
  db: SupabaseClient;
};

/**
 * Verifies the request's API key and that it carries every scope in `scopes`.
 * Throws ApiError (401/403/429) otherwise.
 */
export async function requireApiKey(
  request: Request,
  scopes: ApiKeyScope | ApiKeyScope[] = [],
  opts: { client?: string | null } = {},
): Promise<ApiContext> {
  const secret = extractApiKey(request.headers);
  if (!secret) throw unauthorized();

  const db = createAdminClient();
  const client = detectClient(request.headers, opts.client);
  const isOAuth = secret.startsWith("fxat_");
  const { data, error } = isOAuth
    ? await db.rpc("verify_oauth_token", { p_token: secret, p_client: client })
    : await db.rpc("verify_api_key", { p_secret: secret, p_client: client });
  if (error) {
    logger.error("api.verify_failed", { error: error.message });
    throw new ApiError(500, "internal_error", "Could not verify API key");
  }
  const principal = data as (Omit<ApiKeyPrincipal, "key_id"> & { key_id?: string; grant_id?: string }) | null;
  if (!principal) throw unauthorized();

  for (const s of Array.isArray(scopes) ? scopes : [scopes]) {
    if (!principal.scopes.includes(s)) throw insufficientScope(s);
  }

  const { data: allowed, error: rlError } = await db.rpc("check_rate_limit", {
    p_key: principal.grant_id ? `api:oauth:${principal.grant_id}` : `api:${principal.key_id}`,
    p_limit: API_RATE_LIMIT.limit,
    p_window_seconds: API_RATE_LIMIT.windowSeconds,
  });
  // Fail open on limiter errors, like enforceRateLimit(); auth is still enforced.
  if (!rlError && allowed === false) throw rateLimited(API_RATE_LIMIT.windowSeconds);

  return {
    keyId: principal.key_id ?? null,
    grantId: principal.grant_id ?? null,
    workspaceId: principal.workspace_id,
    userId: principal.user_id,
    role: principal.role,
    scopes: principal.scopes,
    client,
    db,
  };
}

const INGEST_STATUS: Record<IngestError["code"], number> = {
  campaign_not_found: 404,
  campaign_closed: 409,
  batch_too_large: 413,
};

/** Maps any thrown error to a JSON error response. */
export function apiErrorResponse(e: unknown, requestId: string): Response {
  let err: ApiError;
  if (e instanceof ApiError) err = e;
  else if (e instanceof IngestError) err = new ApiError(INGEST_STATUS[e.code], e.code, e.message);
  else if (e instanceof ForbiddenError) err = new ApiError(403, "forbidden", e.message);
  else if (e instanceof UserFacingError) err = new ApiError(400, "validation_error", e.message);
  else {
    logger.error("api.unhandled", { requestId, error: e instanceof Error ? e.message : String(e) });
    err = new ApiError(500, "internal_error", "Something went wrong");
  }
  return Response.json(errorBody(err), { status: err.status, headers: { ...err.headers, "x-request-id": requestId } });
}

/**
 * Wraps a route handler: generates a request id, maps errors to JSON and sets
 * no-store. Use with requireApiKey() inside the handler.
 */
export function withApi<A extends unknown[]>(handler: (request: Request, ...rest: A) => Promise<Response>) {
  return async (request: Request, ...rest: A): Promise<Response> => {
    const requestId = crypto.randomUUID();
    try {
      const res = await handler(request, ...rest);
      res.headers.set("x-request-id", requestId);
      res.headers.set("cache-control", "no-store");
      return res;
    } catch (e) {
      return apiErrorResponse(e, requestId);
    }
  };
}
