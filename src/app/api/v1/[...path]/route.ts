import { withApi } from "@/lib/api/auth";
import { handleRest } from "@/lib/api/rest";

/**
 * Every /api/v1 endpoint, dispatched from the operations registry
 * (src/lib/api/operations.ts). Add endpoints there, not here.
 */
const handler = withApi(async (request: Request, ctx: RouteContext<"/api/v1/[...path]">) => handleRest(request, (await ctx.params).path));

export const GET = handler;
export const POST = handler;
export const PUT = handler;
export const PATCH = handler;
export const DELETE = handler;
