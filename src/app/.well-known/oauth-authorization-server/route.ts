import { env } from "@/lib/env";
import { authorizationServerMetadata } from "@/lib/oauth/validate";
import { json, preflight } from "@/lib/oauth/server";

/** RFC 8414 authorization server metadata. */
export const GET = () => json(authorizationServerMetadata(env().FOXAIM_APP_URL));
export const OPTIONS = preflight;
