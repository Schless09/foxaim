import { requireApiKey, withApi } from "@/lib/api/auth";
import { whoAmI } from "@/lib/api/v1";

/** GET /api/v1/me: which workspace and scopes this key has. Handy for testing a key. */
export const GET = withApi(async (request: Request) => {
  const ctx = await requireApiKey(request);
  return Response.json(await whoAmI(ctx));
});
