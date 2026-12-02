import { env } from "@/lib/env";
import { buildOpenApi } from "@/lib/api/openapi";
import { json, preflight } from "@/lib/oauth/server";

/** Public OpenAPI 3.1 spec, generated from the operations registry. */
export const GET = () => json(buildOpenApi(env().FOXAIM_APP_URL));
export const OPTIONS = preflight;
