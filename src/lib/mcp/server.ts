import "server-only";
/**
 * Recruitcha GTM MCP server: lets AI clients (Claude, Cursor, Codex, ...) read
 * campaigns and add LinkedIn prospects to them. Tools are generated from the
 * operations registry (src/lib/api/operations.ts), the same definitions the
 * REST API uses, so behaviour, validation and auditing are identical.
 *
 * One server instance is built per HTTP request (stateless), bound to the
 * caller's verified API key. Tools the key lacks scopes for are not listed.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { ApiContext } from "@/lib/api/auth";
import { ApiError } from "@/lib/api/http";
import { mcpDescription, OPERATIONS } from "@/lib/api/operations";
import { IngestError, MAX_INGEST_BATCH } from "@/lib/prospects/ingest";
import { UserFacingError } from "@/lib/actions";
import { logger } from "@/lib/logger";

export const MCP_SERVER_NAME = "foxaim";
export const MCP_SERVER_VERSION = "1.0.0";

export const MCP_INSTRUCTIONS = `Recruitcha GTM runs LinkedIn outreach campaigns (connection requests, messages, InMails) from the user's connected LinkedIn accounts.

Adding prospects to a campaign leads to real LinkedIn outreach to real people. Follow this workflow:
1. list_campaigns to find the campaign. If several could match, ask the user which one.
2. get_campaign to learn which personalization variables the sequence uses. Collect those for each prospect; custom variables go in custom_fields.
3. add_prospects_to_campaign with dry_run=true (the default). Show the user the summary, any errors or missing variables, and the preview message.
4. Check first_degree in the dry-run result. If first_degree.count > 0, some leads are already 1st-degree LinkedIn connections of someone on the team. Tell the user how many and with whom (e.g. "8 are already 1st connections: 5 with Sarah, 3 with Mike") and propose moving them into a separate message-only campaign sent by the teammate who knows them (first_degree="split"). The alternatives are keeping them in this campaign (first_degree="keep") or leaving them out (first_degree="skip"). Each lead goes to the workspace's primary sender (first_degree.primary_sender) whenever that account is one of the connected teammates and can send; otherwise to another connected teammate. If first_degree.still_syncing is not empty, mention that those teammates' connections are still being imported, so the count may be low.
5. Only after the user confirms, call add_prospects_to_campaign again with the same prospects, the chosen first_degree option and dry_run=false. A split campaign is created as a draft: tell the user to review its message and launch it in Recruitcha GTM.

To build a new campaign (needs campaigns:write): create_campaign makes a draft; then save_campaign_steps with dry_run=true (the default) and show the user the preview, errors and warnings; save with dry_run=false only after they approve the wording. You cannot launch a campaign: tell the user to add senders, review it and launch it in Recruitcha GTM. Launched campaigns can't be edited here.

Before adding someone, find_prospects tells you whether they are already in Recruitcha GTM and which campaigns they are in.

Prospects are identified by their LinkedIn profile URL (linkedin.com/in/...). Requests are safe to retry: nobody is added twice. Send at most ${MAX_INGEST_BATCH} prospects per call; split larger lists into several calls.`;

function ok(data: unknown): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(data, null, 2) }] };
}

function fail(message: string, details?: unknown): CallToolResult {
  const text = details === undefined ? message : `${message}\n${JSON.stringify(details, null, 2)}`;
  return { isError: true, content: [{ type: "text", text }] };
}

/** Runs a tool body, turning expected errors into tool errors the model can read and act on. */
async function run(tool: string, ctx: ApiContext, fn: () => Promise<unknown>): Promise<CallToolResult> {
  try {
    return ok(await fn());
  } catch (e) {
    if (e instanceof ApiError) return fail(`${e.code}: ${e.message}`, e.details);
    if (e instanceof IngestError) return fail(`${e.code}: ${e.message}`);
    if (e instanceof UserFacingError) return fail(`validation_error: ${e.message}`);
    if (e instanceof z.ZodError) return fail("validation_error", e.issues.slice(0, 20).map((i) => ({ path: i.path.join("."), message: i.message })));
    logger.error("mcp.tool_failed", { tool, keyId: ctx.keyId, error: e instanceof Error ? e.message : String(e) });
    return fail("internal_error: Something went wrong. Try again shortly.");
  }
}

export function buildMcpServer(ctx: ApiContext): McpServer {
  const server = new McpServer({ name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION }, { instructions: MCP_INSTRUCTIONS });

  for (const op of OPERATIONS) {
    if (op.mcp === false) continue;
    // Tools the connection has no scope for are not listed at all.
    if (op.scope && !ctx.scopes.includes(op.scope)) continue;
    const defaults = op.mcp?.defaults ?? {};
    server.registerTool(
      op.name,
      { title: op.title, description: mcpDescription(op), inputSchema: op.input, annotations: { title: op.title, ...op.annotations } },
      async (args: Record<string, unknown>) =>
        run(op.name, ctx, async () => {
          const given = Object.fromEntries(Object.entries(args ?? {}).filter(([, v]) => v !== undefined));
          return op.handler(ctx, op.input.parse({ ...defaults, ...given }));
        }),
    );
  }
  return server;
}
