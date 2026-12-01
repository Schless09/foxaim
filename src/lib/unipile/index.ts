import "server-only";
import { env } from "@/lib/env";
import { logger } from "@/lib/logger";
import { UnipileHttpClient, type UnipileApi } from "./client";
import { MockUnipile } from "./mock";

let instance: UnipileApi | null = null;

/** The single entry point to Unipile for the whole app. */
export function getUnipile(): UnipileApi {
  if (instance) return instance;
  const e = env();
  instance =
    e.UNIPILE_MODE === "live"
      ? new UnipileHttpClient({
          baseUrl: e.UNIPILE_API_URL,
          apiKey: e.FOXAIM_UNIPILE_API_KEY!,
          logger: (entry) => logger.debug("unipile.request", entry),
        })
      : new MockUnipile(e.NEXT_PUBLIC_APP_URL);
  return instance;
}

export function isMockMode() {
  return env().UNIPILE_MODE === "mock";
}

/** Test hook. */
export function __setUnipile(api: UnipileApi | null) {
  instance = api;
}

export type { UnipileApi } from "./client";
export { UnipileError, describeUnipileError } from "./errors";
