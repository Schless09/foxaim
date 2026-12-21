import "server-only";
/**
 * THE public API surface. Every operation is defined once here and becomes:
 *   - a REST endpoint under /api/v1 (src/app/api/v1/[...path]/route.ts)
 *   - an MCP tool (src/lib/mcp/server.ts), unless `mcp: false`
 *   - an entry in the OpenAPI spec at /api/v1/openapi.json
 *
 * Adding a feature to the app? Either add an operation here (and list the
 * server actions it covers in `covers`), or add those actions to
 * INTERNAL_ONLY in ./internal-actions.ts with a reason. tests/unit/api-coverage
 * fails until every server action is one or the other.
 */
import { z } from "zod";
import type { ApiKeyScope } from "@/lib/db/types";
import { MAX_INGEST_BATCH } from "@/lib/prospects/ingest";
import type { ApiContext } from "./auth";
import { addProspectsBody, addProspectsToCampaign, getCampaign, listCampaigns, listCampaignsQuery, whoAmI } from "./v1";
import { createCampaignInput, createCampaignViaApi, saveCampaignStepsViaApi, saveStepsInput } from "./campaign-write";
import { findProspects, findProspectsInput, listTemplates, listTemplatesInput, setProspectEmails, setProspectEmailsInput, tagProspects, tagProspectsInput } from "./library";
import { FUNDING_STAGES, findConnections, MATCH_CONFIDENCES, NETWORK_SORTS, NETWORK_STATUSES, SIZE_BANDS } from "@/lib/network";

const findConnectionsInput = z.object({
  query: z.string().max(100).optional().describe("Search name, headline or LinkedIn username"),
  headline: z.string().max(100).optional().describe("Words that must all appear in the person's LinkedIn headline, e.g. a title or company: 'VP Sales Stripe'"),
  location: z.string().max(100).optional().describe("Words that must all appear in the person's LinkedIn location, e.g. 'San Francisco' or 'Germany'"),
  industry: z.string().max(100).optional().describe("Words that must all appear in the person's LinkedIn industry, e.g. 'Software'"),
  title: z.string().max(100).optional().describe("Words that must all appear in the current job title parsed from the headline, e.g. 'VP Sales'"),
  company: z.string().max(100).optional().describe("Words that must all appear in the current company (as named in the headline, or the matched company's name), e.g. 'Stripe'"),
  company_size: z.array(z.enum(SIZE_BANDS)).max(8).optional().describe("Matched company's employee count bands: 1-10, 11-50, 51-200, 201-500, 501-1000, 1001-5000, 5001-10000, 10001+"),
  funding_stage: z.array(z.enum(FUNDING_STAGES)).max(12).optional().describe("Matched company's funding stage: pre_seed, seed, series_a, series_b, series_c, series_d_plus, growth, public, private_equity, acquired, bootstrapped, other"),
  company_industry: z.string().max(100).optional().describe("Words that must all appear in the matched company's industries, e.g. 'Fintech'"),
  min_match_confidence: z.enum(MATCH_CONFIDENCES).optional().describe("Only people matched to a company at least this confidently: high, medium or low. Company size, funding and industry filters only ever return matched people"),
  company_layoffs_since: z.string().optional().describe("Only people whose matched company had a tech layoff announced on or after this date (ISO 8601), from the layoff tracker (California WARN notices and layoffs.fyi). Bay Area layoffs only unless company_layoffs_anywhere is true. It says the company cut jobs, not that this person was affected"),
  company_layoffs_anywhere: z.boolean().optional().describe("With company_layoffs_since: count tech layoffs anywhere, not only in the Bay Area"),
  linkedin_url: z.string().max(500).optional().describe("Exact LinkedIn profile URL to look up"),
  teammate_account_id: z.string().optional().describe("Only people this teammate's LinkedIn account is connected to (account ids come from the result's teammates)"),
  connected_after: z.string().optional().describe("Only people connected on or after this date (ISO 8601)"),
  connected_before: z.string().optional().describe("Only people connected before this date (ISO 8601)"),
  status: z.enum(NETWORK_STATUSES).optional().describe("Where they stand in Recruitcha GTM: not_in_foxaim, prospect, in_campaign, not_in_campaign, has_conversation, no_conversation"),
  min_teammates: z.number().int().min(1).max(50).optional().describe("Only people at least this many teammates are connected to (2 = shared connections)"),
  sort: z.enum(NETWORK_SORTS).optional().describe("recent (default), oldest, name or most_shared"),
  limit: z.number().int().min(1).max(100).optional().describe("Maximum results (default 25)"),
  offset: z.number().int().min(0).optional().describe("Skip this many results, for paging"),
});

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

export type ToolAnnotations = {
  readOnlyHint: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  /** True when the operation can cause real-world effects outside Recruitcha GTM (LinkedIn outreach). */
  openWorldHint: boolean;
};

export type Operation<S extends z.ZodObject = z.ZodObject> = {
  /** snake_case; also the MCP tool name. */
  name: string;
  title: string;
  /** Written for both developers and AI assistants: what it does, when to use it, what to watch out for. */
  description: string;
  method: HttpMethod;
  /** Path under /api/v1, with {param} placeholders that must be keys of `input`. */
  path: string;
  /** Required scope, or null for any valid key/token. */
  scope: ApiKeyScope | null;
  /** One schema for path params, query/body and MCP arguments. Avoid transforms: it is also published as JSON Schema. */
  input: S;
  annotations: ToolAnnotations;
  /** Server actions (by export name) whose functionality this exposes. */
  covers: string[];
  rest?: {
    defaults?: Partial<z.input<S>>;
    /** HTTP status for a successful call (default 200). */
    status?: (input: z.output<S>) => number;
  };
  mcp?:
    | false
    | {
        defaults?: Partial<z.input<S>>;
        /** Extra guidance for AI assistants, appended to `description`. */
        guidance?: string;
      };
  handler: (ctx: ApiContext, input: z.output<S>) => Promise<unknown>;
};

const op = <S extends z.ZodObject>(o: Operation<S>) => o as unknown as Operation;

const campaignId = z.string().describe("Campaign id from list_campaigns");

export const OPERATIONS: Operation[] = [
  op({
    name: "whoami",
    title: "Who am I",
    description: "Which workspace, user and scopes this API key or connection acts as. Useful for checking a connection.",
    method: "GET",
    path: "/me",
    scope: null,
    input: z.object({}),
    annotations: { readOnlyHint: true, openWorldHint: false },
    covers: [],
    handler: (ctx) => whoAmI(ctx),
  }),

  op({
    name: "list_campaigns",
    title: "List campaigns",
    description:
      "List the workspace's LinkedIn outreach campaigns, newest first. Archived campaigns are hidden unless include_archived is true. Each campaign has an audience: recruiting (candidates) or business_development (hiring managers and potential clients); filter with audience. Use the returned id with get_campaign and add_prospects_to_campaign.",
    method: "GET",
    path: "/campaigns",
    scope: "campaigns:read",
    input: listCampaignsQuery,
    annotations: { readOnlyHint: true, openWorldHint: false },
    covers: [],
    handler: (ctx, input) => listCampaigns(ctx, input),
  }),

  op({
    name: "get_campaign",
    title: "Get campaign details",
    description:
      "A campaign's status, audience (recruiting or business_development), sequence steps and the personalization variables prospects need. 'variables.required' lists variables every prospect should have (prospects missing one are skipped at send time); 'variables.custom' go in custom_fields. Call this before adding prospects.",
    method: "GET",
    path: "/campaigns/{campaign_id}",
    scope: "campaigns:read",
    input: z.object({ campaign_id: campaignId }),
    annotations: { readOnlyHint: true, openWorldHint: false },
    covers: [],
    handler: (ctx, input) => getCampaign(ctx, input.campaign_id),
  }),

  op({
    name: "create_campaign",
    title: "Create campaign",
    description:
      "Create a LinkedIn outreach campaign as a draft. Pass steps to write its sequence now (validated like save_campaign_steps: an invalid sequence creates nothing), or leave them out to start from a short starter sequence. A draft sends nothing: add prospects with add_prospects_to_campaign, and a person launches it in Recruitcha GTM after choosing which LinkedIn accounts send. Returns the campaign as get_campaign does. Not idempotent: calling twice creates two campaigns, so check list_campaigns first.",
    method: "POST",
    path: "/campaigns",
    scope: "campaigns:write",
    input: createCampaignInput,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    covers: ["createCampaign"],
    rest: { status: () => 201 },
    mcp: {
      guidance:
        "Before creating, confirm the campaign name, audience and the full sequence wording with the user. If you have the sequence, prefer creating the campaign empty and calling save_campaign_steps with dry_run=true first so the user sees the rendered preview and any warnings.",
    },
    handler: (ctx, input) => createCampaignViaApi(ctx, input),
  }),

  op({
    name: "save_campaign_steps",
    title: "Save campaign sequence",
    description:
      "Replace a draft campaign's whole sequence (connection request, messages, profile visits, InMails, emails) and optionally its trigger settings. Only draft campaigns: a launched campaign's messages are edited in Recruitcha GTM. With dry_run, nothing is saved and you get errors, warnings (such as a connection note over LinkedIn's 200-character limit for free accounts) and every step rendered for a sample prospect, with custom fields shown as [field_name]. Hand-off and Instantly steps, and limiting steps to particular senders, are set up in the app.",
    method: "PUT",
    path: "/campaigns/{campaign_id}/steps",
    scope: "campaigns:write",
    input: saveStepsInput.extend({ campaign_id: campaignId }),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    covers: ["saveSteps"],
    rest: { defaults: { dry_run: false } },
    mcp: {
      defaults: { dry_run: true },
      guidance:
        "dry_run defaults to true here. Show the user the preview, errors and warnings, and only call again with dry_run=false after they approve the wording. This replaces every step of the sequence.",
    },
    handler: (ctx, { campaign_id, ...body }) => saveCampaignStepsViaApi(ctx, campaign_id, body),
  }),

  op({
    name: "add_prospects_to_campaign",
    title: "Add prospects to campaign",
    description: `Add LinkedIn prospects to a campaign (up to ${MAX_INGEST_BATCH} per call). Prospects are deduplicated by LinkedIn URL and never enrolled twice, so retries are safe. Adding prospects never launches or resumes a campaign; once a campaign is active this leads to real LinkedIn outreach. With dry_run, nothing is saved and you get counts, invalid rows, duplicates, missing personalization variables and a preview of the first message. Every call also reports first_degree: which leads are already 1st-degree connections of someone on the team, and of whom. first_degree in the input decides what happens to them: keep them here, split them into a separate message-only draft campaign sent by the teammate who knows them, or skip them. recently_contacted reports leads another sender account contacted within the workspace's contact cooldown: they go to that same account when it sends for this campaign, otherwise they're skipped at send time.`,
    method: "POST",
    path: "/campaigns/{campaign_id}/prospects",
    scope: "prospects:write",
    input: addProspectsBody.extend({ campaign_id: campaignId }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    covers: ["importProspectsBatch", "addProspectsToCampaign", "addExistingProspects", "checkFirstDegree"],
    rest: { defaults: { dry_run: false }, status: (i) => (i.dry_run ? 200 : 201) },
    mcp: {
      defaults: { dry_run: true },
      guidance:
        "dry_run defaults to true here. Show the user the summary and preview, and only call again with dry_run=false after they confirm. If first_degree.count > 0, tell the user how many leads are already 1st connections and with whom, and propose first_degree=split before adding. If recently_contacted.will_skip > 0, tell the user those leads will be skipped because another account contacted them recently.",
    },
    handler: (ctx, { campaign_id, ...body }) => addProspectsToCampaign(ctx, campaign_id, body),
  }),

  op({
    name: "find_prospects",
    title: "Find prospects",
    description:
      "Look up prospects in the workspace by LinkedIn URL, by text (name, company, job title, email), by campaign or by tag. Returns each prospect's tags, custom fields and campaign enrollments with their status. Use it to check whether someone is already being contacted.",
    method: "GET",
    path: "/prospects",
    scope: "prospects:read",
    input: findProspectsInput,
    annotations: { readOnlyHint: true, openWorldHint: false },
    covers: [],
    handler: (ctx, input) => findProspects(ctx, input),
  }),

  op({
    name: "find_connections",
    title: "Search the team's LinkedIn network",
    description:
      "Search everyone the team is connected to on LinkedIn: one entry per person with their headline, location, industry, current title and company (parsed from the headline and matched to company data with size, funding stage and industries, plus a match confidence), which teammates know them, when they connected, whether they're already a prospect (and in which campaigns) and any conversations. Filter by name, title, company, company size, funding stage, company industry, match confidence, recent layoffs at their company, headline words, location, industry, teammate, connection date, Recruitcha GTM status or shared connections. Use it to answer 'who do we know at Acme?' or 'which VPs of Sales do we know at Series A startups?' or 'which engineers do we know at Bay Area companies that just had layoffs?', or to find warm leads; add them with add_prospects_to_campaign using their profile_url. Company data comes from headlines, so people whose headline names no company (about half) have no company and are left out by company filters; prefer min_match_confidence 'medium' when precision matters.",
    method: "GET",
    path: "/network",
    scope: "prospects:read",
    input: findConnectionsInput,
    annotations: { readOnlyHint: true, openWorldHint: false },
    covers: [],
    handler: (ctx, input) => findConnections(ctx.db, ctx.workspaceId, input),
  }),

  op({
    name: "tag_prospects",
    title: "Tag prospects",
    description:
      "Add tags to existing prospects, identified by id or LinkedIn URL. Tags are created if they don't exist; existing tags are kept. Returns any prospects that weren't found.",
    method: "POST",
    path: "/prospects/tags",
    scope: "prospects:write",
    input: tagProspectsInput,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    covers: ["setProspectTags"],
    handler: (ctx, input) => tagProspects(ctx, input),
  }),

  op({
    name: "set_prospect_emails",
    title: "Set prospect emails",
    description:
      "Store email addresses on existing prospects, identified by id or LinkedIn URL (up to 500 per call). By default only missing emails are filled; set overwrite to replace an existing one. Prospects waiting on a campaign's \"Add to Instantly\" step for an email resume right away, which adds them to that Instantly campaign and leads to real email outreach. Returns counts, invalid emails and prospects that weren't found.",
    method: "POST",
    path: "/prospects/emails",
    scope: "prospects:write",
    input: setProspectEmailsInput,
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    covers: [],
    handler: (ctx, input) => setProspectEmails(ctx, input),
  }),

  op({
    name: "list_templates",
    title: "List message templates",
    description:
      "List the workspace's saved message templates (connection notes, messages, InMails), newest first. Useful for reusing approved wording or checking what a campaign could send.",
    method: "GET",
    path: "/templates",
    scope: "campaigns:read",
    input: listTemplatesInput,
    annotations: { readOnlyHint: true, openWorldHint: false },
    covers: [],
    handler: (ctx, input) => listTemplates(ctx, input),
  }),
];

/** Path placeholders, e.g. "/campaigns/{campaign_id}" -> ["campaign_id"]. */
export const pathParams = (path: string) => [...path.matchAll(/\{([a-z_]+)\}/g)].map((m) => m[1]);

/** Finds the operation for a method + path; `methodMismatch` when only the method is wrong. */
export function matchOperation(method: string, segments: string[]):
  | { op: Operation; params: Record<string, string> }
  | { op: null; methodMismatch: boolean } {
  let methodMismatch = false;
  for (const o of OPERATIONS) {
    const parts = o.path.split("/").filter(Boolean);
    if (parts.length !== segments.length) continue;
    const params: Record<string, string> = {};
    const ok = parts.every((p, i) => {
      const m = /^\{([a-z_]+)\}$/.exec(p);
      if (m) {
        params[m[1]] = segments[i];
        return segments[i].length > 0;
      }
      return p === segments[i];
    });
    if (!ok) continue;
    if (o.method === method) return { op: o, params };
    methodMismatch = true;
  }
  return { op: null, methodMismatch };
}

/** Description shown to AI assistants. */
export const mcpDescription = (o: Operation) => (o.mcp && o.mcp.guidance ? `${o.description}\n\n${o.mcp.guidance}` : o.description);
