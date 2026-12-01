import { createAdminClient } from "@/lib/supabase/admin";
import { authenticateClient, oauthError, preflight, readBody, withCors } from "@/lib/oauth/server";

/** RFC 7009 token revocation. Always 200 for unknown tokens, as the RFC requires. */
export async function POST(request: Request) {
  const body = await readBody(request);
  const client = await authenticateClient(request, body);
  if (!client) return oauthError("invalid_client", "Unknown client or bad client credentials", 401);
  if (body.token) await createAdminClient().rpc("oauth_revoke_token", { p_token: body.token, p_client_id: client.client_id });
  return withCors(new Response(null, { status: 200 }));
}
export const OPTIONS = preflight;
