import { json, oauthError, preflight, rateLimited, registerClient, requestIp } from "@/lib/oauth/server";

/** RFC 7591 Dynamic Client Registration. Open, as MCP clients expect, but rate limited. */
export async function POST(request: Request) {
  if (await rateLimited(`oauth-register:${requestIp(request)}`, 20, 3600)) {
    return oauthError("slow_down", "Too many registrations. Try again later.", 429);
  }
  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return oauthError("invalid_client_metadata", "Body must be JSON");
  }
  const r = await registerClient(body);
  if (!r.ok) return oauthError(r.error, r.description);
  return json(r.body, 201);
}
export const OPTIONS = preflight;
