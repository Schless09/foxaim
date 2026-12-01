import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";
import { authenticateClient, json, oauthError, preflight, rateLimited, readBody, requestIp } from "@/lib/oauth/server";
import { ACCESS_TOKEN_TTL, REFRESH_TOKEN_TTL } from "@/lib/oauth/validate";

/** OAuth 2.1 token endpoint: authorization_code (PKCE) and refresh_token grants. */
export async function POST(request: Request) {
  if (await rateLimited(`oauth-token:${requestIp(request)}`, 120, 60)) {
    return oauthError("slow_down", "Too many requests", 429);
  }
  const body = await readBody(request);
  const client = await authenticateClient(request, body);
  if (!client) return oauthError("invalid_client", "Unknown client or bad client credentials", 401, { "WWW-Authenticate": 'Basic realm="foxaim"' });

  const admin = createAdminClient();
  let result: { data: unknown; error: { message: string } | null };
  if (body.grant_type === "authorization_code") {
    if (!body.code || !body.redirect_uri || !body.code_verifier) return oauthError("invalid_request", "code, redirect_uri and code_verifier are required");
    result = await admin.rpc("oauth_exchange_code", {
      p_code: body.code,
      p_client_id: client.client_id,
      p_redirect_uri: body.redirect_uri,
      p_code_verifier: body.code_verifier,
      p_access_ttl: ACCESS_TOKEN_TTL,
      p_refresh_ttl: REFRESH_TOKEN_TTL,
    });
  } else if (body.grant_type === "refresh_token") {
    if (!body.refresh_token) return oauthError("invalid_request", "refresh_token is required");
    result = await admin.rpc("oauth_refresh", {
      p_refresh_token: body.refresh_token,
      p_client_id: client.client_id,
      p_access_ttl: ACCESS_TOKEN_TTL,
      p_refresh_ttl: REFRESH_TOKEN_TTL,
    });
  } else {
    return oauthError("unsupported_grant_type", "Use authorization_code or refresh_token");
  }

  if (result.error) {
    logger.error("oauth.token_failed", { grant: body.grant_type, error: result.error.message });
    return oauthError("server_error", "Could not issue tokens", 500);
  }
  const data = result.data as Record<string, unknown>;
  if (data?.error) return oauthError(String(data.error), "The code or refresh token is invalid, expired, or was already used");
  return json(data);
}
export const OPTIONS = preflight;
