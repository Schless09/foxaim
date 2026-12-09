import "server-only";
/**
 * Shares FoxAim's company research with the Wilbur warehouse (the reverse of
 * lib/companies/sync, which reads from it).
 *
 * 1. jobo_companies (Wilbur's company table, matched by website domain): the
 *    stage, total raised and last round, by Wilbur's own precedence (a later
 *    stage or a total more than 5% larger wins, since vendor totals go stale;
 *    empty fields are filled; the last round is replaced only by a newer one). Evidence is tagged funding_event:foxaim_research,
 *    which Wilbur's Jobo re-enrichment already protects from being overwritten.
 * 2. funding_events (Wilbur's recent-raise feed): a round announced in the last
 *    RECENT_ROUND_DAYS days, source "foxaim_research", left unresolved so
 *    Wilbur's own resolver links it to a company. Older rounds never go there:
 *    campaigns treat that feed as fresh funding.
 * 3. ats_board_leads: the job board or careers page the research found (else
 *    https://<domain>/careers), when Wilbur polls no board for the domain. Wilbur's handy-jobs cron resolves it
 *    with its own resolvers and registers the board for polling.
 *
 * Off when Wilbur isn't configured or FOXAIM_WILBUR_SHARE is "off".
 */
import { createHash } from "node:crypto";
import { env } from "@/lib/env";
import { logger } from "@/lib/logger";
import type { CompanyBrief } from "@/lib/intel/company-brief";
import { wilburClient } from "./sync";

export const RECENT_ROUND_DAYS = 60;
export const EVIDENCE_SOURCE = "funding_event:foxaim_research";
export const EVENT_SOURCE = "foxaim_research";

/** Wilbur's stage ranks (lib/jobo-feed/jd-funding-extract STAGE_RANK). */
const STAGE_RANK: Record<string, number> = {
  pre_seed: 10, angel: 15, convertible_note: 18, seed: 20, early_stage: 25, series_a: 30, corporate: 35, series_b: 40, secondary: 45,
  series_c: 50, growth_stage: 55, series_d: 60, late_stage: 65, series_e: 70, private_equity: 70, series_f: 80, series_g: 90,
  series_h_plus: 100, ipo: 110, public: 110, post_ipo_equity: 115, post_ipo_debt: 115, acquired: 120, undisclosed: 5, other: 5, debt: 8,
  grant: 8, crowdfunding: 8,
};
const rank = (n: string | null | undefined) => (n ? (STAGE_RANK[n] ?? 0) : 0);

const STAGE_LABEL: Record<string, string> = {
  pre_seed: "Pre-Seed", seed: "Seed", angel: "Angel", series_a: "Series A", series_b: "Series B", series_c: "Series C", series_d: "Series D",
  series_e: "Series E", series_f: "Series F", series_g: "Series G", series_h_plus: "Series H+", private_equity: "Private Equity",
  public: "Public Company", acquired: "Acquired",
};

/** A round name ("Series E", "seed", "Pre-seed") as Wilbur's funding_stage_norm. Null when it isn't one. */
export function stageNorm(v: string | null | undefined): string | null {
  const s = (v ?? "").toLowerCase();
  if (/\bpre[_\s-]*seed\b/.test(s)) return "pre_seed";
  const series = s.match(/\bseries[_\s-]*([a-j])\b/);
  if (series) return "abcdefg".includes(series[1]) ? `series_${series[1]}` : "series_h_plus";
  if (/\bseed\b/.test(s)) return "seed";
  if (/\bangel\b/.test(s)) return "angel";
  if (/\bprivate[_\s-]*equity\b/.test(s)) return "private_equity";
  return null;
}

export function usdLabel(n: number | null | undefined): string | null {
  if (!n || n <= 0) return null;
  if (n >= 1e9) return `$${+(n / 1e9).toFixed(1)}B`;
  if (n >= 1e6) return `$${+(n / 1e6).toFixed(1)}M`;
  return `$${Math.round(n / 1e3)}K`;
}

/** A lasting URL to cite: Gemini's grounding links are short-lived Google redirects, so prefer an article. */
export function citeUrl(brief: Pick<CompanyBrief, "sources" | "news">): string | null {
  const lasting = (u: string | null | undefined) => (u && !/vertexaisearch\.cloud\.google\.com/.test(u) ? u : null);
  return brief.sources.map(lasting).find(Boolean) ?? brief.news.map((n) => lasting(n.url)).find(Boolean) ?? null;
}

const day = (d: string | null | undefined) => (d && /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : d && /^\d{4}-\d{2}$/.test(d) ? `${d}-01` : null);

export type JoboFunding = {
  id: string;
  funding_stage_norm: string | null;
  total_funding_usd: number | null;
  last_funding_round_date: string | null;
};

/** The stage FoxAim's brief implies, as Wilbur's norm. */
function briefNorm(brief: CompanyBrief): string | null {
  if (brief.acquiredBy || brief.fundingStage === "acquired") return "acquired";
  if (brief.isPublic || brief.fundingStage === "public") return "public";
  return stageNorm(brief.lastRound?.type) ?? (brief.fundingStage === "series_d_plus" ? null : stageNorm(brief.fundingStage));
}

/** The update for one jobo_companies row, or null when FoxAim knows nothing better. Pure. */
export function joboPatch(brief: CompanyBrief, row: JoboFunding, now: Date): Record<string, unknown> | null {
  const round = brief.lastRound;
  const norm = briefNorm(brief);
  const total = brief.totalFundingUsd && brief.totalFundingUsd > 0 ? Math.round(brief.totalFundingUsd) : null;
  const patch: Record<string, unknown> = {};

  // Wilbur's shouldApplyJdFundingToCompany: a stage is required; fill empty, else a later stage or a larger total wins.
  if (norm) {
    const hasExisting = !!row.funding_stage_norm || (row.total_funding_usd ?? 0) > 0;
    const rNew = rank(norm);
    const rOld = rank(row.funding_stage_norm);
    const later = rNew > rOld;
    const fillTotal = total !== null && rNew >= rOld && (row.total_funding_usd === null || total > row.total_funding_usd * 1.05);
    const apply = !hasExisting || later || fillTotal || !row.funding_stage_norm;
    if (apply) {
      patch.funding_stage_norm = norm;
      patch.funding_stage = STAGE_LABEL[norm] ?? round?.type ?? norm;
      if (fillTotal) {
        patch.total_funding_usd = total;
        patch.total_funding = usdLabel(total);
      }
    }
  }

  const roundDay = day(round?.date);
  const roundNorm = stageNorm(round?.type);
  if (round && roundDay && roundNorm && (!row.last_funding_round_date || roundDay > row.last_funding_round_date)) {
    patch.last_funding_round_type = round.type;
    patch.last_funding_round_type_norm = roundNorm;
    patch.last_funding_round_amount_usd = round.amountUsd && round.amountUsd > 0 ? Math.round(round.amountUsd) : null;
    patch.last_funding_round_date = roundDay;
  }
  if (!Object.keys(patch).length) return null;
  patch.funding_evidence_source = EVIDENCE_SOURCE;
  patch.funding_evidence_at = now.toISOString();
  patch.funding_evidence_snippet = [round?.type, usdLabel(round?.amountUsd), round?.date, total !== null ? `${usdLabel(total)} total` : null, citeUrl(brief)]
    .filter(Boolean)
    .join(" · ")
    .slice(0, 280);
  return patch;
}

/** The funding_events row for a round announced in the last RECENT_ROUND_DAYS days, else null. Pure. */
export function recentRoundEvent(brief: CompanyBrief, linkedinUrl: string | null, now: Date): Record<string, unknown> | null {
  const round = brief.lastRound;
  const announced = day(round?.date);
  const type = stageNorm(round?.type);
  if (!round || !announced || !type) return null;
  const age = (now.getTime() - Date.parse(`${announced}T00:00:00Z`)) / 86400_000;
  if (!(age >= -2 && age <= RECENT_ROUND_DAYS)) return null;
  const amount = round.amountUsd && round.amountUsd > 0 ? Math.round(round.amountUsd) : null;
  const key = `${brief.domain ?? brief.name.toLowerCase()}|${type}|${announced.slice(0, 7)}`;
  const iso = now.toISOString();
  return {
    id: `${EVENT_SOURCE}_${createHash("sha256").update(`${EVENT_SOURCE}|${key}`).digest("hex").slice(0, 24)}`,
    company_name: brief.name,
    company_domain: brief.domain ?? null,
    company_website: brief.domain ? `https://${brief.domain}` : null,
    company_linkedin_url: linkedinUrl,
    round_type: type,
    amount_usd: amount,
    amount_raw: usdLabel(amount) ?? "undisclosed",
    currency: "USD",
    investors: [],
    lead_investors: [],
    announced_at: announced,
    title: `${brief.name} raises ${round.type ?? STAGE_LABEL[type]}${amount ? ` (${usdLabel(amount)})` : ""}`,
    summary: brief.summary,
    location: null,
    country_code: null,
    source: EVENT_SOURCE,
    source_url: citeUrl(brief),
    is_active: true,
    last_seen_at: iso,
    scraped_at: iso,
    raw_json: { from: "foxaim company research", total_funding_usd: brief.totalFundingUsd, sources: brief.sources.filter((u) => !/vertexaisearch\.cloud\.google\.com/.test(u)), researched_at: brief.researchedAt },
  };
}

/**
 * The ats_board_leads row. Without a URL from the search, the careers page at
 * the domain: Wilbur unwraps it, else probes Greenhouse by name. Pure.
 */
export function boardLead(brief: CompanyBrief, now: Date) {
  return { company_domain: brief.domain!, company_name: brief.name, board_url: brief.jobBoardUrl ?? `https://${brief.domain}/careers`, source: EVENT_SOURCE, found_at: now.toISOString(), attempts: 0, resolved_at: null, outcome: null, provider: null, board_key: null };
}

/** Writes what FoxAim learned to Wilbur. Throws on a Wilbur error (the caller logs it). */
export async function shareWithWilbur(brief: CompanyBrief, opts: { linkedinUrl: string | null; now: Date }): Promise<{ companies: number; event: boolean; boardLead: boolean }> {
  const out = { companies: 0, event: false, boardLead: false };
  const w = env().FOXAIM_WILBUR_SHARE === "off" ? null : wilburClient();
  if (!w) return out;
  if (brief.domain) {
    const { data, error } = await w
      .from("jobo_companies")
      .select("id, funding_stage_norm, total_funding_usd, last_funding_round_date")
      .eq("domain", brief.domain)
      .limit(5);
    if (error) throw new Error(`jobo_companies read: ${error.message}`);
    for (const row of (data ?? []) as JoboFunding[]) {
      const patch = joboPatch(brief, row, opts.now);
      if (!patch) continue;
      const { error: upErr } = await w.from("jobo_companies").update(patch).eq("id", row.id);
      if (upErr) throw new Error(`jobo_companies update: ${upErr.message}`);
      out.companies++;
    }
  }
  const event = recentRoundEvent(brief, opts.linkedinUrl, opts.now);
  if (event) {
    const { error } = await w.from("funding_events").upsert(event, { onConflict: "id" });
    if (error) throw new Error(`funding_events upsert: ${error.message}`);
    out.event = true;
  }
  if (brief.domain) {
    const { data: boards, error } = await w.from("company_ats_boards").select("provider").eq("company_domain", brief.domain).limit(1);
    if (error) throw new Error(`company_ats_boards read: ${error.message}`);
    if (!boards?.length) {
      const { error: leadErr } = await w.from("ats_board_leads").upsert(boardLead(brief, opts.now), { onConflict: "company_domain" });
      if (leadErr) throw new Error(`ats_board_leads upsert: ${leadErr.message}`);
      out.boardLead = true;
    }
  }
  if (out.companies || out.event || out.boardLead) logger.info("company.wilbur_shared", { company: brief.name, domain: brief.domain ?? null, ...out });
  return out;
}
