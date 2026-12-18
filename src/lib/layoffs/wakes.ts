import "server-only";
/**
 * A layoff at a waiting lead's employer wakes them (step 4 of the daily
 * signals run, lib/intel/signals): a tech layoff in layoff_events at their
 * current company (by companyKey), announced after RecruiterBrain decided to
 * wait and within LAYOFF_WAKE_DAYS, records a 'layoff' signal and wakes the
 * person everywhere. A wake never sends: RecruiterBrain decides again, and the
 * signal tells it the layoff is public but not whether they were affected.
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";
import type { Position } from "@/lib/intel/positions";
import { wakePerson } from "@/lib/intel/wake";
import { companyKey } from "./normalize";
import type { LayoffSource } from "./types";

export const LAYOFF_WAKE_DAYS = 60;

export type Waiting = { workspace_id: string; prospect_id: string; created_at: string };
type EventRow = {
  id: string;
  source: LayoffSource;
  source_key: string;
  company: string;
  company_key: string;
  announced_on: string;
  effective_on: string | null;
  employees: number | null;
  percent: number | null;
  kind: string | null;
  county: string | null;
  bay_area: boolean | null;
  source_url: string | null;
};

/** The layoff events that should wake this lead: at their current employer, announced after they started waiting. Pure. */
export function layoffsFor(current: Position | null | undefined, waitingSince: string, events: EventRow[]): EventRow[] {
  const key = companyKey(current?.company);
  if (!key) return [];
  const since = waitingSince.slice(0, 10);
  return events.filter((e) => e.company_key === key && e.announced_on > since);
}

export const layoffDedupeKey = (e: Pick<EventRow, "source" | "source_key">) => `${e.source}:${e.source_key}`;

export async function layoffWakes(waiting: Waiting[], profiles: Map<string, { positions: Position[] }>, now: Date): Promise<{ layoffs: number }> {
  const admin = createAdminClient();
  const out = { layoffs: 0 };
  const keyed = waiting
    .map((w) => ({ w, current: profiles.get(w.prospect_id)?.positions?.find((p) => p.current) ?? null }))
    .filter((x) => companyKey(x.current?.company));
  if (!keyed.length) return out;
  const keys = [...new Set(keyed.map((x) => companyKey(x.current!.company)!))];
  const since = new Date(now.getTime() - LAYOFF_WAKE_DAYS * 86400_000).toISOString().slice(0, 10);
  const events: EventRow[] = [];
  for (let i = 0; i < keys.length; i += 200) {
    const { data, error } = await admin
      .from("layoff_events")
      .select("id, source, source_key, company, company_key, announced_on, effective_on, employees, percent, kind, county, bay_area, source_url")
      .in("company_key", keys.slice(i, i + 200))
      .eq("tech", true)
      .gte("announced_on", since);
    if (error) throw new Error(`layoff events failed: ${error.message}`);
    events.push(...((data ?? []) as EventRow[]));
  }
  if (!events.length) return out;

  for (const { w, current } of keyed) {
    for (const e of layoffsFor(current, w.created_at, events)) {
      const { data: fresh } = await admin
        .from("prospect_signals")
        .upsert(
          {
            workspace_id: w.workspace_id,
            prospect_id: w.prospect_id,
            kind: "layoff",
            dedupe_key: layoffDedupeKey(e),
            detail: {
              company: e.company,
              announced_on: e.announced_on,
              effective_on: e.effective_on,
              employees: e.employees,
              percent: e.percent,
              kind: e.kind,
              where: e.county ?? (e.bay_area ? "Bay Area" : null),
              source: e.source,
              url: e.source_url,
            },
            occurred_at: now.toISOString(),
          },
          { onConflict: "prospect_id,kind,dedupe_key", ignoreDuplicates: true },
        )
        .select("id");
      if (!fresh?.length) continue;
      const r = await wakePerson(w.prospect_id, "layoff", { now });
      out.layoffs += r.decisions + r.followUps;
    }
  }
  if (out.layoffs) logger.info("layoffs.woken", out);
  return out;
}
