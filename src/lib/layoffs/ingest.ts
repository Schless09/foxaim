import "server-only";
/**
 * Daily layoff ingest (/api/cron/layoffs):
 *
 *  1. California EDD WARN report (every notice this fiscal year).
 *  2. Layoffs.fyi events of this year (and last year in January).
 *  3. Tech flag for WARN notices: a tech industry (NAICS 51) or a
 *     company layoffs.fyi tracks (it only tracks tech companies).
 *  4. Layoffs.fyi company pages for new events (industry, country, Bay Area
 *     from the company description), up to MAX_FYI_ENRICH_PER_RUN.
 *  5. match_layoff_events(): matched to market_companies by name, which also
 *     marks layoffs.fyi events Bay Area from the company's HQ.
 *
 * Each source fails on its own: one being down never stops the other.
 * Upserts keep first_seen_at and what enrichment found.
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";
import { fetchEddWarn } from "./edd";
import { enrichFyiEvent, fetchFyiCompany, fetchFyiCompanyKeys, fetchFyiYear, fyiSlug } from "./layoffs-fyi";
import type { LayoffEventInput } from "./types";

export const MAX_FYI_ENRICH_PER_RUN = 60;
const UPSERT_CHUNK = 200;
const FYI_PAUSE_MS = 400; // be gentle with a small free server

export type LayoffIngestResult = {
  warn: number | { error: string };
  layoffsFyi: number | { error: string };
  enriched: number;
  matched: number | { error: string };
};

type Fetchers = {
  edd: () => Promise<LayoffEventInput[]>;
  fyiYear: (year: number) => Promise<LayoffEventInput[]>;
  fyiKeys: () => Promise<Set<string>>;
  fyiCompany: typeof fetchFyiCompany;
};
const LIVE: Fetchers = { edd: fetchEddWarn, fyiYear: fetchFyiYear, fyiKeys: fetchFyiCompanyKeys, fyiCompany: fetchFyiCompany };

const errorOf = (e: unknown) => ({ error: (e as Error).message });

/** WARN notices of companies layoffs.fyi tracks count as tech. Pure. */
export function markTech(events: LayoffEventInput[], techKeys: Set<string>): LayoffEventInput[] {
  return events.map((e) => (e.tech || !techKeys.has(e.company_key) ? e : { ...e, tech: true }));
}

/** The same notice listed twice in one report keeps its first row. Pure. */
export function dedupe(events: LayoffEventInput[]): LayoffEventInput[] {
  const seen = new Set<string>();
  return events.filter((e) => {
    const k = `${e.source}|${e.source_key}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

async function upsert(events: LayoffEventInput[], now: Date, opts: { keepTech?: boolean } = {}) {
  const admin = createAdminClient();
  for (let i = 0; i < events.length; i += UPSERT_CHUNK) {
    const chunk = events.slice(i, i + UPSERT_CHUNK);
    // layoffs.fyi rows arrive without what enrichment adds: keep the stored values.
    const rows = chunk.map((e) => {
      const row: Record<string, unknown> = { ...e, updated_at: now.toISOString() };
      if (e.source === "layoffs_fyi") for (const k of ["industry", "country", "bay_area", "about"]) delete row[k];
      // Without the layoffs.fyi company list this run, never turn a stored tech flag off.
      if (opts.keepTech && !e.tech) delete row.tech;
      return row;
    });
    // One request per set of columns: a column missing from some rows of a request would be written as null.
    const groups = new Map<string, Record<string, unknown>[]>();
    for (const r of rows) {
      const cols = Object.keys(r).sort().join(",");
      groups.set(cols, [...(groups.get(cols) ?? []), r]);
    }
    for (const group of groups.values()) {
      const { error } = await admin.from("layoff_events").upsert(group, { onConflict: "source,source_key" });
      if (error) throw new Error(`layoff_events upsert failed: ${error.message}`);
    }
  }
}

export async function runLayoffIngest(opts: { now?: Date; deadline?: number; fetchers?: Partial<Fetchers> } = {}): Promise<LayoffIngestResult> {
  const now = opts.now ?? new Date();
  const deadline = opts.deadline ?? Date.now() + 240_000;
  const f = { ...LIVE, ...opts.fetchers };
  const admin = createAdminClient();
  const result: LayoffIngestResult = { warn: 0, layoffsFyi: 0, enriched: 0, matched: 0 };

  let keysFailed = false;
  const techKeys = await f.fyiKeys().catch((e) => {
    keysFailed = true;
    logger.warn("layoffs.fyi_companies_failed", { error: (e as Error).message });
    return new Set<string>();
  });

  try {
    const warn = dedupe(markTech(await f.edd(), techKeys));
    await upsert(warn, now, { keepTech: keysFailed });
    result.warn = warn.length;
  } catch (e) {
    result.warn = errorOf(e);
    logger.warn("layoffs.warn_failed", { error: (e as Error).message });
  }

  try {
    const year = now.getUTCFullYear();
    const years = now.getUTCMonth() === 0 ? [year - 1, year] : [year];
    const fyi: LayoffEventInput[] = [];
    for (const y of years) fyi.push(...(await f.fyiYear(y)));
    await upsert(dedupe(fyi), now);
    result.layoffsFyi = fyi.length;
  } catch (e) {
    result.layoffsFyi = errorOf(e);
    logger.warn("layoffs.fyi_failed", { error: (e as Error).message });
  }

  // Company pages for new layoffs.fyi events, newest first; one read per company.
  const { data: pending } = await admin
    .from("layoff_events")
    .select("id, source_key, company, company_raw, company_key, announced_on")
    .eq("source", "layoffs_fyi")
    .is("enriched_at", null)
    .order("announced_on", { ascending: false })
    .limit(MAX_FYI_ENRICH_PER_RUN * 3);
  const bySlug = new Map<string, { id: string; announced_on: string }[]>();
  for (const r of (pending ?? []) as { id: string; source_key: string; announced_on: string }[]) {
    const slug = fyiSlug(r.source_key);
    bySlug.set(slug, [...(bySlug.get(slug) ?? []), r]);
  }
  for (const [slug, rows] of [...bySlug].slice(0, MAX_FYI_ENRICH_PER_RUN)) {
    if (Date.now() > deadline - 30_000) break;
    try {
      const company = await f.fyiCompany(slug);
      for (const r of rows) {
        const extra = enrichFyiEvent({ announced_on: r.announced_on } as LayoffEventInput, company);
        await admin.from("layoff_events").update({ ...extra, enriched_at: now.toISOString(), updated_at: now.toISOString() }).eq("id", r.id);
        result.enriched++;
      }
    } catch (e) {
      logger.warn("layoffs.fyi_company_failed", { slug, error: (e as Error).message });
    }
    await new Promise((r) => setTimeout(r, FYI_PAUSE_MS));
  }

  const { data: matched, error } = await admin.rpc("match_layoff_events");
  result.matched = error ? errorOf(error) : Number(matched ?? 0);
  logger.info("layoffs.ingest", result);
  return result;
}
