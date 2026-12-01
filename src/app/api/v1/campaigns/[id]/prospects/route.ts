import { requireApiKey, withApi } from "@/lib/api/auth";
import { parseJson } from "@/lib/api/http";
import { addProspectsBody, addProspectsToCampaign } from "@/lib/api/v1";

export const maxDuration = 60;

/**
 * POST /api/v1/campaigns/:id/prospects
 * Body: { prospects: [{ linkedin_url, first_name?, ..., custom_fields? }], dry_run?, tag? }
 * Up to 500 prospects per request. Safe to retry: prospects are deduplicated
 * by LinkedIn URL and never enrolled twice.
 */
export const POST = withApi(async (request: Request, ctx: RouteContext<"/api/v1/campaigns/[id]/prospects">) => {
  const api = await requireApiKey(request, "prospects:write");
  const { id } = await ctx.params;
  const body = await parseJson(request, addProspectsBody);
  const result = await addProspectsToCampaign(api, id, body);
  return Response.json(result, { status: body.dry_run ? 200 : 201 });
});
