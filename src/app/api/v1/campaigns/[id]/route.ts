import { requireApiKey, withApi } from "@/lib/api/auth";
import { getCampaign } from "@/lib/api/v1";

/** GET /api/v1/campaigns/:id: details, sequence and the variables prospects need. */
export const GET = withApi(async (request: Request, ctx: RouteContext<"/api/v1/campaigns/[id]">) => {
  const api = await requireApiKey(request, "campaigns:read");
  const { id } = await ctx.params;
  return Response.json(await getCampaign(api, id));
});
