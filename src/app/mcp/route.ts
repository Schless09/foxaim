import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { apiErrorResponse, requireApiKey } from "@/lib/api/auth";
import { env } from "@/lib/env";
import { buildMcpServer } from "@/lib/mcp/server";
import { preflight, withCors } from "@/lib/oauth/server";
import { protectedResourceMetadataUrl } from "@/lib/oauth/validate";

export const maxDuration = 60;

/**
 * Remote MCP endpoint (Streamable HTTP, stateless, JSON responses).
 * Auth on every request, either:
 *   - an API key:              Authorization: Bearer fxa_...
 *   - an OAuth access token:   Authorization: Bearer fxat_...  (from /oauth/authorize)
 * Unauthenticated requests get a 401 pointing at the OAuth metadata (RFC 9728),
 * which is how clients like claude.ai discover the "Connect" flow.
 */
async function handle(request: Request): Promise<Response> {
  const requestId = crypto.randomUUID();
  let ctx;
  try {
    ctx = await requireApiKey(request);
  } catch (e) {
    const res = apiErrorResponse(e, requestId);
    if (res.status === 401) {
      res.headers.set("WWW-Authenticate", `Bearer resource_metadata="${protectedResourceMetadataUrl(env().NEXT_PUBLIC_APP_URL)}"`);
    }
    return withCors(res);
  }

  const server = buildMcpServer(ctx);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  try {
    await server.connect(transport);
    const res = await transport.handleRequest(request);
    res.headers.set("x-request-id", requestId);
    return withCors(res);
  } catch (e) {
    return withCors(apiErrorResponse(e, requestId));
  } finally {
    await server.close().catch(() => {});
  }
}

export const POST = handle;
export const GET = handle;
export const DELETE = handle;
export const OPTIONS = preflight;
