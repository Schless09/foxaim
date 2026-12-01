import { env } from "@/lib/env";
import { protectedResourceMetadata } from "@/lib/oauth/validate";
import { json, preflight } from "@/lib/oauth/server";

/** RFC 9728 protected resource metadata for the MCP endpoint. */
export const GET = () => json(protectedResourceMetadata(env().NEXT_PUBLIC_APP_URL));
export const OPTIONS = preflight;
