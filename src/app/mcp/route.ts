import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { apiErrorResponse, requireApiKey } from "@/lib/api/auth";
import { buildMcpServer } from "@/lib/mcp/server";

export const maxDuration = 60;

/**
 * Remote MCP endpoint (Streamable HTTP, stateless, JSON responses).
 * Auth: `Authorization: Bearer fxa_...` API key on every request.
 *
 *   claude mcp add --transport http foxaim https://<host>/mcp --header "Authorization: Bearer fxa_..."
 */
async function handle(request: Request): Promise<Response> {
  const requestId = crypto.randomUUID();
  let ctx;
  try {
    ctx = await requireApiKey(request);
  } catch (e) {
    return apiErrorResponse(e, requestId);
  }

  const server = buildMcpServer(ctx);
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  try {
    await server.connect(transport);
    const res = await transport.handleRequest(request);
    res.headers.set("x-request-id", requestId);
    return res;
  } catch (e) {
    return apiErrorResponse(e, requestId);
  } finally {
    await server.close().catch(() => {});
  }
}

export const POST = handle;
export const GET = handle;
export const DELETE = handle;
