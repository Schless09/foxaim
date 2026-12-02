import "server-only";
/**
 * FoxAim MCP server: lets AI clients (Claude, Cursor, Codex, ...) read
 * campaigns and add LinkedIn prospects to them. Tools are thin wrappers over
 * the public API operations in src/lib/api/v1.ts, so behaviour, validation and
 * auditing are identical to the REST API.
 *
 * One server instance is built per HTTP request (stateless), bound to the
 * caller's verified API key. Tools the key lacks scopes for are not listed.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { ApiContext } from "@/lib/api/auth";
import { ApiError } from "@/lib/api/http";
import { addProspectsBody, addProspectsToCampaign, getCampaign, listCampaigns, listCampaignsQuery } from "@/lib/api/v1";
import { IngestError, MAX_INGEST_BATCH } from "@/lib/prospects/ingest";
import { UserFacingError } from "@/lib/actions";
import { logger } from "@/lib/logger";

export const MCP_SERVER_NAME = "foxaim";
export const MCP_SERVER_VERSION = "1.0.0";

export const MCP_INSTRUCTIONS = `FoxAim runs LinkedIn outreach campaigns (connection requests, messages, InMails) from the user's connected LinkedIn accounts.

Adding prospects to a campaign leads to real LinkedIn outreach to real people. Follow this workflow:
1. list_campaigns to find the campaign. If several could match, ask the user which one.
2. get_campaign to learn which personalization variables the sequence uses. Collect those for each prospect; custom variables go in custom_fields.
3. add_prospects_to_campaign with dry_run=true (the default). Show the user the summary, any errors or missing variables, and the preview message.
4. Check first_degree in the dry-run result. If first_degree.count > 0, some leads are already 1st-degree LinkedIn connections of someone on the team. Tell the user how many and with whom (e.g. "8 are already 1st connections: 5 with Sarah, 3 with Mike") and propose moving them into a separate message-only campaign sent by the teammate who knows them (first_degree="split"). The alternatives are keeping them in this campaign (first_degree="keep") or leaving them out (first_degree="skip"). Each lead goes to the workspace's primary sender (first_degree.primary_sender) whenever that account is one of the connected teammates and can send; otherwise to another connected teammate. If first_degree.still_syncing is not empty, mention that those teammates' connections are still being imported, so the count may be low.
5. Only after the user confirms, call add_prospects_to_campaign again with the same prospects, the chosen first_degree option and dry_run=false. A split campaign is created as a draft: tell the user to review its message and launch it in FoxAim.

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

// Input shapes are declared here (not reused from v1.ts) so the JSON Schema the
// client sees is simple and fully described. Values are re-validated by the v1 schemas.
const prospectShape = z.object({
  linkedin_url: z.string().describe("LinkedIn profile URL, e.g. https://www.linkedin.com/in/jane-doe (Sales Navigator lead URLs also work)"),
  first_name: z.string().optional(),
  last_name: z.string().optional(),
  company: z.string().optional(),
  job_title: z.string().optional(),
  email: z.string().optional(),
  custom_fields: z
    .record(z.string(), z.string())
    .optional()
    .describe("Values for custom variables used in the campaign's messages, e.g. {\"pain_point\": \"hiring\"}"),
});

export function buildMcpServer(ctx: ApiContext): McpServer {
  const server = new McpServer({ name: MCP_SERVER_NAME, version: MCP_SERVER_VERSION }, { instructions: MCP_INSTRUCTIONS });
  const can = (s: ApiContext["scopes"][number]) => ctx.scopes.includes(s);

  if (can("campaigns:read")) {
    server.registerTool(
      "list_campaigns",
      {
        title: "List campaigns",
        description:
          "List the workspace's LinkedIn outreach campaigns, newest first. Archived campaigns are hidden unless include_archived is true. Use the returned id with get_campaign and add_prospects_to_campaign.",
        inputSchema: {
          status: z.enum(["draft", "active", "paused", "completed", "archived"]).optional().describe("Only return campaigns with this status"),
          include_archived: z.boolean().optional().describe("Include archived campaigns (default false)"),
        },
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      async ({ status, include_archived }) =>
        run("list_campaigns", ctx, () =>
          listCampaigns(ctx, listCampaignsQuery.parse({ status, include_archived: include_archived === undefined ? undefined : String(include_archived) })),
        ),
    );

    server.registerTool(
      "get_campaign",
      {
        title: "Get campaign details",
        description:
          "Get a campaign's status, sequence steps and the personalization variables prospects need. 'variables.required' lists variables every prospect should have (prospects missing one are skipped at send time); 'variables.custom' must be sent in custom_fields. Call this before adding prospects.",
        inputSchema: { campaign_id: z.string().describe("Campaign id from list_campaigns") },
        annotations: { readOnlyHint: true, openWorldHint: false },
      },
      async ({ campaign_id }) => run("get_campaign", ctx, () => getCampaign(ctx, campaign_id)),
    );
  }

  if (can("prospects:write")) {
    server.registerTool(
      "add_prospects_to_campaign",
      {
        title: "Add prospects to campaign",
        description: `Add LinkedIn prospects to a campaign (up to ${MAX_INGEST_BATCH} per call). This causes real LinkedIn outreach once the campaign is active.

dry_run defaults to true: nothing is saved, and you get counts, invalid rows, duplicates, prospects missing personalization variables, a preview of the first message, and first_degree: which leads are already 1st-degree connections of a teammate (and of whom). Show this to the user and only call again with dry_run=false after they confirm.

first_degree controls those already-connected leads: "keep" (default) adds them here, assigned to the connected teammate when that teammate is a sender; "split" moves them into a separate message-only draft campaign where each is assigned to the teammate who knows them; "skip" leaves them out.

Prospects are deduplicated by LinkedIn URL and never enrolled twice, so retries are safe. Adding prospects never launches or resumes a campaign.`,
        inputSchema: {
          campaign_id: z.string().describe("Campaign id from list_campaigns"),
          prospects: z.array(prospectShape).min(1).max(MAX_INGEST_BATCH),
          dry_run: z.boolean().default(true).describe("Preview only (default true). Set false to actually add the prospects."),
          tag: z.string().optional().describe("Optional tag to apply to every prospect, e.g. 'From Claude'"),
          first_degree: z
            .enum(["keep", "split", "skip"])
            .default("keep")
            .describe("Leads who are already 1st-degree connections of a teammate: keep them here, split them into a separate message-only campaign, or skip them"),
          split_campaign_id: z.string().optional().describe("With first_degree=split: an existing message-only campaign to use instead of creating a new one"),
          split_campaign_name: z.string().optional().describe("With first_degree=split: name for the new campaign"),
        },
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
      },
      async ({ campaign_id, prospects, dry_run, tag, first_degree, split_campaign_id, split_campaign_name }) =>
        run("add_prospects_to_campaign", ctx, () =>
          addProspectsToCampaign(
            ctx,
            campaign_id,
            addProspectsBody.parse({ prospects, dry_run: dry_run ?? true, tag, first_degree: first_degree ?? "keep", split_campaign_id, split_campaign_name }),
          ),
        ),
    );
  }

  return server;
}
