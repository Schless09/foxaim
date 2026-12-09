import "server-only";
/**
 * HarvestAPI (api.harvest-api.com): full LinkedIn profile JSON, used when
 * Unipile can't read the profile (no read on record and the sender's daily
 * limit is full, or no sender at all). Costs money per call, so callers read
 * at most once per prospect per refresh window.
 */
import { env } from "@/lib/env";
import { logger } from "@/lib/logger";

export const HARVEST_API = "https://api.harvest-api.com";

export function harvestConfigured(): boolean {
  return !!env().HARVEST_API_KEY?.trim();
}

let fetcher: typeof fetch = (...a) => fetch(...a);
/** Test hook. */
export function __setHarvestFetch(f: typeof fetch | null) {
  fetcher = f ?? ((...a) => fetch(...a));
}

/** The profile `element`, or null when not configured, not found or the call failed. */
export async function harvestProfile(linkedinUrl: string): Promise<unknown | null> {
  const key = env().HARVEST_API_KEY?.trim();
  if (!key || !linkedinUrl) return null;
  const url = new URL(`${HARVEST_API}/linkedin/profile`);
  url.searchParams.set("url", linkedinUrl);
  try {
    const res = await fetcher(url.toString(), { headers: { "X-API-Key": key, accept: "application/json" }, signal: AbortSignal.timeout(30_000), cache: "no-store" });
    const json = (await res.json().catch(() => null)) as { element?: unknown; error?: unknown } | null;
    if (!res.ok) {
      logger.warn("harvest.profile_failed", { status: res.status, error: typeof json?.error === "string" ? json.error.slice(0, 200) : null });
      return null;
    }
    return json?.element ?? null;
  } catch (e) {
    logger.warn("harvest.profile_failed", { error: (e as Error).message });
    return null;
  }
}
