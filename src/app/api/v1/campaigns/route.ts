import { requireApiKey, withApi } from "@/lib/api/auth";
import { validationError } from "@/lib/api/http";
import { listCampaigns, listCampaignsQuery } from "@/lib/api/v1";

/** GET /api/v1/campaigns?status=&include_archived=&limit= */
export const GET = withApi(async (request: Request) => {
  const ctx = await requireApiKey(request, "campaigns:read");
  const params = Object.fromEntries(new URL(request.url).searchParams);
  const query = listCampaignsQuery.safeParse(params);
  if (!query.success) throw validationError(query.error);
  return Response.json(await listCampaigns(ctx, query.data));
});
