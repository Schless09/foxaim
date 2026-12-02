/**
 * Maps Wilbur company rows (jobo_companies, funding_companies) onto
 * market_companies, with company size and funding stage reduced to the fixed
 * sets the Network filters offer.
 */

export const SIZE_BANDS = ["1-10", "11-50", "51-200", "201-500", "501-1000", "1001-5000", "5001-10000", "10001+"] as const;
export type SizeBand = (typeof SIZE_BANDS)[number];
const BAND_FLOORS: [number, SizeBand][] = [[10001, "10001+"], [5001, "5001-10000"], [1001, "1001-5000"], [501, "501-1000"], [201, "201-500"], [51, "51-200"], [11, "11-50"], [0, "1-10"]];

export const FUNDING_STAGES = ["pre_seed", "seed", "series_a", "series_b", "series_c", "series_d_plus", "growth", "public", "private_equity", "acquired", "bootstrapped", "other"] as const;
export type FundingStage = (typeof FUNDING_STAGES)[number];

export const FUNDING_STAGE_LABELS: Record<FundingStage, string> = {
  pre_seed: "Pre-seed",
  seed: "Seed",
  series_a: "Series A",
  series_b: "Series B",
  series_c: "Series C",
  series_d_plus: "Series D+",
  growth: "Growth / late stage",
  public: "Public",
  private_equity: "Private equity",
  acquired: "Acquired",
  bootstrapped: "Bootstrapped",
  other: "Other funding",
};

const bandFor = (n: number): SizeBand => BAND_FLOORS.find(([floor]) => n >= floor)![1];

/**
 * "11-50", "51-100", "251-500", "10001+", "44" or an employee count -> one of
 * SIZE_BANDS. Ranges are placed by their lower bound, so "51-100" and
 * "101-250" both land in 51-200.
 */
export function sizeBand(raw: string | null | undefined, employeeCount?: number | null): SizeBand | null {
  if (typeof employeeCount === "number" && employeeCount > 0) return bandFor(employeeCount);
  const s = (raw ?? "").replace(/[,\s]/g, "").toLowerCase();
  if (!s) return null;
  const m = s.match(/^(\d+)(?:[-–](\d+)|\+)?/);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return null;
  return bandFor(Math.max(n, 1));
}

/** Wilbur's normalized stage / round names -> FUNDING_STAGES. Null when it says nothing useful. */
export function groupFundingStage(v: string | null | undefined): FundingStage | null {
  const s = (v ?? "").toLowerCase().trim().replace(/[\s-]+/g, "_");
  if (!s) return null;
  if (s === "pre_seed") return "pre_seed";
  if (s === "seed" || s === "angel" || s === "early_stage") return "seed";
  if (s === "series_a") return "series_a";
  if (s === "series_b") return "series_b";
  if (s === "series_c") return "series_c";
  if (/^series_[d-z]$/.test(s)) return "series_d_plus";
  if (s === "growth" || s === "growth_stage" || s === "late_stage") return "growth";
  if (s === "public" || s === "ipo" || s.startsWith("post_ipo")) return "public";
  if (s === "private_equity") return "private_equity";
  if (s === "acquired") return "acquired";
  if (s === "bootstrapped") return "bootstrapped";
  if (s === "undisclosed" || s === "unknown") return null;
  return "other"; // debt, grant, corporate, crowdfunding, convertible_note, bridge ...
}

/** First candidate that names a real stage; "other" (debt, grants...) only if nothing better. */
export function fundingStage(...candidates: (string | null | undefined)[]): FundingStage | null {
  const grouped = candidates.map(groupFundingStage).filter((g): g is FundingStage => g !== null);
  return grouped.find((g) => g !== "other") ?? grouped[0] ?? null;
}

const text = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : null);
const int = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? Math.round(v) : typeof v === "string" && /^\d+$/.test(v) ? Number(v) : null);
const arr = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "").map((x) => x.trim()) : []);
const domainOf = (v: unknown) => {
  const s = text(v);
  return s ? s.toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "") || null : null;
};

export type MarketCompanyRow = {
  id: string;
  source: "jobo" | "funding";
  name: string;
  domain: string | null;
  linkedin_url: string | null;
  size_band: SizeBand | null;
  employee_count: number | null;
  funding_stage: FundingStage | null;
  total_funding_usd: number | null;
  last_round_type: string | null;
  last_round_amount_usd: number | null;
  last_round_date: string | null;
  industries: string[];
  hq_location: string | null;
  country_code: string | null;
  is_agency: boolean;
  canonical_id: string | null;
  synced_at: string;
};

export const JOBO_COLUMNS =
  "id,name,domain,website,linkedin_url,company_size,funding_stage_norm,total_funding_usd,last_funding_round_type_norm,last_funding_round_amount_usd,last_funding_round_date,industries,headquarters_location,country_code,is_agency,canonical_company_id";

export function mapJoboCompany(r: Record<string, unknown>, syncedAt: string): MarketCompanyRow | null {
  const id = text(r.id);
  const name = text(r.name);
  if (!id || !name) return null;
  const count = text(r.company_size) && /^\d+$/.test(String(r.company_size)) ? Number(r.company_size) : null;
  return {
    id: `jobo:${id}`,
    source: "jobo",
    name,
    domain: domainOf(r.domain) ?? domainOf(r.website),
    linkedin_url: text(r.linkedin_url),
    size_band: sizeBand(text(r.company_size)),
    employee_count: count,
    funding_stage: fundingStage(text(r.funding_stage_norm), text(r.last_funding_round_type_norm)),
    total_funding_usd: int(r.total_funding_usd),
    last_round_type: text(r.last_funding_round_type_norm),
    last_round_amount_usd: int(r.last_funding_round_amount_usd),
    last_round_date: text(r.last_funding_round_date),
    industries: arr(r.industries),
    hq_location: text(r.headquarters_location),
    country_code: text(r.country_code),
    is_agency: r.is_agency === true,
    canonical_id: text(r.canonical_company_id) ? `jobo:${text(r.canonical_company_id)}` : null,
    synced_at: syncedAt,
  };
}

export const FUNDING_COLUMNS = "id,name,domain,website,linkedin_url,employee_count,company_size,funding_stage,industries,headquarters_location,country_code";

export type FundingRound = { company_id: string; round_type: string | null; amount_usd: number | null; announced_at: string | null };

/** Latest announced round per funding company (round type from the latest round that has one). */
export function latestRounds(events: FundingRound[]): Map<string, { type: string | null; amount: number | null; date: string | null }> {
  const sorted = [...events].sort((a, b) => (b.announced_at ?? "").localeCompare(a.announced_at ?? ""));
  const out = new Map<string, { type: string | null; amount: number | null; date: string | null }>();
  for (const e of sorted) {
    const cur = out.get(e.company_id);
    if (!cur) out.set(e.company_id, { type: e.round_type, amount: e.amount_usd, date: e.announced_at });
    else if (!cur.type && e.round_type) cur.type = e.round_type;
  }
  return out;
}

export function mapFundingCompany(r: Record<string, unknown>, round: { type: string | null; amount: number | null; date: string | null } | undefined, syncedAt: string): MarketCompanyRow | null {
  const id = text(r.id);
  const name = text(r.name);
  if (!id || !name) return null;
  const employees = int(r.employee_count);
  return {
    id: `funding:${id}`,
    source: "funding",
    name,
    domain: domainOf(r.domain) ?? domainOf(r.website),
    linkedin_url: text(r.linkedin_url),
    size_band: sizeBand(text(r.company_size), employees),
    employee_count: employees,
    funding_stage: fundingStage(round?.type, text(r.funding_stage)),
    total_funding_usd: null,
    last_round_type: round?.type ?? null,
    last_round_amount_usd: round?.amount != null ? Math.round(round.amount) : null,
    last_round_date: round?.date ?? null,
    industries: arr(r.industries),
    hq_location: text(r.headquarters_location),
    country_code: text(r.country_code),
    is_agency: false,
    canonical_id: null,
    synced_at: syncedAt,
  };
}
