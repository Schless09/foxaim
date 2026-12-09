import "server-only";
import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { env } from "@/lib/env";
import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";
import { FUNDING_COLUMNS, JOBO_COLUMNS, latestRounds, mapFundingCompany, mapJoboCompany, type FundingRound, type MarketCompanyRow } from "./normalize";

/**
 * Copies company data from the Wilbur warehouse into market_companies, read
 * only. A cycle pages through jobo_companies (~216k rows) by id, a few
 * hundred pages per cron run, then copies funding_companies with each one's
 * latest round, then market_companies_finalize_sync() removes companies Wilbur
 * dropped, folds duplicates and queues people for re-matching. A new cycle
 * starts a day after the last one finished.
 */
export const COMPANY_SYNC_INTERVAL_MS = 24 * 3600_000;
const PAGE = 1000; // Wilbur's PostgREST row cap
const UPSERT_CHUNK = 500;
const SOURCE = "wilbur";

type State = {
  source: string;
  phase: "idle" | "jobo" | "funding";
  cursor: string | null;
  cycle_started_at: string | null;
  last_completed_at: string | null;
  rows_this_cycle: number;
};

export type CompanySyncResult =
  | { status: "not_configured" | "up_to_date" }
  | { status: "in_progress" | "completed"; phase: State["phase"]; rows: number; finalize?: unknown }
  | { status: "error"; error: string };

let wilbur: SupabaseClient | null = null;
export function wilburClient(): SupabaseClient | null {
  const e = env();
  if (!e.WILBUR_SUPABASE_URL || !e.WILBUR_SUPABASE_SECRET_KEY) return null;
  wilbur ??= createClient(e.WILBUR_SUPABASE_URL, e.WILBUR_SUPABASE_SECRET_KEY, { auth: { persistSession: false, autoRefreshToken: false } });
  return wilbur;
}

async function upsertCompanies(rows: MarketCompanyRow[]) {
  const admin = createAdminClient();
  for (let i = 0; i < rows.length; i += UPSERT_CHUNK) {
    const { error } = await admin.from("market_companies").upsert(rows.slice(i, i + UPSERT_CHUNK), { onConflict: "id" });
    if (error) throw new Error(`market_companies upsert failed: ${error.message}`);
  }
}

/** Reads every row of a small Wilbur table, PAGE at a time. */
async function readAll<T>(fetchPage: (from: number, to: number) => PromiseLike<{ data: T[] | null; error: { message: string } | null }>): Promise<T[]> {
  const out: T[] = [];
  for (let from = 0; ; from += PAGE) {
    const { data, error } = await fetchPage(from, from + PAGE - 1);
    if (error) throw new Error(error.message);
    out.push(...(data ?? []));
    if (!data || data.length < PAGE) return out;
  }
}

export async function syncWilburCompanies(opts: { deadline: number; force?: boolean }): Promise<CompanySyncResult> {
  const w = wilburClient();
  if (!w) return { status: "not_configured" };
  const admin = createAdminClient();

  const { data: existing, error: readError } = await admin.from("market_company_sync_state").select("*").eq("source", SOURCE).maybeSingle();
  if (readError) return { status: "error", error: readError.message };
  let state: State = (existing as State | null) ?? { source: SOURCE, phase: "idle", cursor: null, cycle_started_at: null, last_completed_at: null, rows_this_cycle: 0 };
  const save = async (patch: Partial<State> & { last_error?: string | null }) => {
    state = { ...state, ...patch };
    const { error } = await admin.from("market_company_sync_state").upsert({ ...state, last_error: patch.last_error ?? null, last_run_at: new Date().toISOString() }, { onConflict: "source" });
    if (error) throw new Error(`sync state save failed: ${error.message}`);
  };

  try {
    if (state.phase === "idle") {
      const last = state.last_completed_at ? Date.parse(state.last_completed_at) : 0;
      if (!opts.force && Date.now() - last < COMPANY_SYNC_INTERVAL_MS) return { status: "up_to_date" };
      await save({ phase: "jobo", cursor: null, cycle_started_at: new Date().toISOString(), rows_this_cycle: 0 });
    }

    while (state.phase === "jobo" && Date.now() < opts.deadline) {
      let q = w.from("jobo_companies").select(JOBO_COLUMNS).order("id").limit(PAGE);
      if (state.cursor) q = q.gt("id", state.cursor);
      const { data, error } = await q;
      if (error) throw new Error(`jobo_companies read failed: ${error.message}`);
      const page = (data ?? []) as unknown as Record<string, unknown>[];
      const now = new Date().toISOString();
      const rows = page.map((r) => mapJoboCompany(r, now)).filter((r): r is MarketCompanyRow => r !== null);
      await upsertCompanies(rows);
      const done = page.length < PAGE;
      await save({
        phase: done ? "funding" : "jobo",
        cursor: done ? null : String(page[page.length - 1].id),
        rows_this_cycle: state.rows_this_cycle + rows.length,
      });
    }

    if (state.phase === "funding" && Date.now() < opts.deadline) {
      const companies = await readAll<Record<string, unknown>>((from, to) => w.from("funding_companies").select(FUNDING_COLUMNS).order("id").range(from, to));
      const events = await readAll<FundingRound>((from, to) =>
        w.from("funding_events").select("company_id,round_type,amount_usd,announced_at").not("company_id", "is", null).order("id").range(from, to),
      );
      const rounds = latestRounds(events);
      const now = new Date().toISOString();
      const rows = companies.map((c) => mapFundingCompany(c, rounds.get(String(c.id)), now)).filter((r): r is MarketCompanyRow => r !== null);
      await upsertCompanies(rows);
      const { data: finalize, error } = await admin.rpc("market_companies_finalize_sync", { p_cycle_started: state.cycle_started_at });
      if (error) throw new Error(`finalize failed: ${error.message}`);
      const total = state.rows_this_cycle + rows.length;
      await save({ phase: "idle", cursor: null, cycle_started_at: null, last_completed_at: new Date().toISOString(), rows_this_cycle: total });
      logger.info("companies.sync_completed", { rows: total, finalize });
      return { status: "completed", phase: "idle", rows: total, finalize };
    }
    return { status: "in_progress", phase: state.phase, rows: state.rows_this_cycle };
  } catch (e) {
    const message = (e as Error).message;
    logger.warn("companies.sync_failed", { phase: state.phase, error: message });
    await save({ last_error: message }).catch(() => undefined);
    return { status: "error", error: message };
  }
}
