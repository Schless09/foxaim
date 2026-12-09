/**
 * Company briefs, the pure part: the shape, how market data and web research
 * combine, and the text the AI and reviewers see. No I/O (lib/intel/company
 * does the lookups), so the browser and tests can use it.
 */
import { monthsSince } from "./positions";

export const NEWS_KINDS = [
  "funding",
  "layoffs",
  "acquisition",
  "leadership",
  "launch",
  "hiring",
  "other",
] as const;
export type NewsKind = (typeof NEWS_KINDS)[number];
/** News that changes whether people there are open to a move: it wakes waiting leads. */
export const NOTABLE_NEWS: readonly NewsKind[] = [
  "funding",
  "layoffs",
  "acquisition",
  "leadership",
];
export const NEWS_WINDOW_DAYS = 90;

export type CompanyNews = {
  date: string | null;
  kind: NewsKind;
  headline: string;
  url: string | null;
};

export type CompanyBrief = {
  name: string;
  /** One sentence: what the company does. */
  summary: string | null;
  isPublic: boolean | null;
  acquiredBy: string | null;
  /** lib/companies/normalize FUNDING_STAGES, or null. */
  fundingStage: string | null;
  totalFundingUsd: number | null;
  /** Date as "YYYY-MM" or "YYYY-MM-DD". */
  lastRound: {
    type: string | null;
    amountUsd: number | null;
    date: string | null;
  } | null;
  employeeCount: number | null;
  headcountTrend: "growing" | "flat" | "shrinking" | null;
  news: CompanyNews[];
  sources: string[];
  /** The company's website domain (e.g. "checksum.ai"): matches it in Wilbur. Missing on older briefs. */
  domain?: string | null;
  /** Where it lists jobs (an ATS board, else its careers page), from the web search. */
  jobBoardUrl?: string | null;
  via: "market" | "web" | "market+web";
  researchedAt: string;
};

/** A market_companies row, as far as briefs use it. */
export type MarketCompany = {
  id?: string;
  domain?: string | null;
  name: string;
  funding_stage: string | null;
  total_funding_usd: number | null;
  last_round_type: string | null;
  last_round_amount_usd: number | null;
  last_round_date: string | null;
  employee_count: number | null;
};

/** Same rule as SQL normalize_company_name(), for ASCII names. */
export function normalizeCompanyName(
  name: string | null | undefined,
): string | null {
  let s = (name ?? "")
    .toLowerCase()
    .replace(/\([^)]*\)/g, " ")
    .replace(/&/g, " and ")
    .replace(/[^a-z0-9]+/g, " ");
  s = s.replace(/^\s*the\s+/, "");
  s = s.replace(
    /(\s+(inc|incorporated|llc|l l c|pllc|ltd|limited|gmbh|corp|corporation|co|company|plc|sa|s a|ag|bv|b v|nv|n v|srl|sarl|sas|spa|s p a|pty|pvt|lp|llp|oy|ab))+\s*$/,
    "",
  );
  s = s.trim();
  return s || null;
}

const month = (d: string | null | undefined) =>
  d && /^\d{4}-\d{2}/.test(d)
    ? d.slice(0, 7)
    : d && /^\d{4}$/.test(d)
      ? d
      : null;

/** Market facts first; the web fills gaps and wins where it has a newer round. Pure. */
export function mergeBrief(
  name: string,
  market: MarketCompany | null,
  web: Omit<CompanyBrief, "via" | "researchedAt" | "name"> | null,
  now: Date,
): CompanyBrief {
  const marketRound =
    market &&
    (market.last_round_type ||
      market.last_round_amount_usd ||
      market.last_round_date)
      ? {
          type: market.last_round_type,
          amountUsd: market.last_round_amount_usd,
          date: market.last_round_date,
        }
      : null;
  const webRound =
    web?.lastRound &&
    (web.lastRound.type || web.lastRound.amountUsd || web.lastRound.date)
      ? web.lastRound
      : null;
  const newer =
    (month(webRound?.date) ?? "") >= (month(marketRound?.date) ?? "");
  return {
    name: market?.name ?? name,
    summary: web?.summary ?? null,
    isPublic:
      web?.isPublic ?? (market?.funding_stage === "public" ? true : null),
    acquiredBy: web?.acquiredBy ?? null,
    fundingStage: web?.fundingStage ?? market?.funding_stage ?? null,
    totalFundingUsd: web?.totalFundingUsd ?? market?.total_funding_usd ?? null,
    lastRound: webRound && newer ? webRound : (marketRound ?? webRound),
    employeeCount: web?.employeeCount ?? market?.employee_count ?? null,
    headcountTrend: web?.headcountTrend ?? null,
    news: (web?.news ?? []).slice(0, 6),
    sources: (web?.sources ?? []).slice(0, 8),
    domain: web?.domain ?? market?.domain ?? null,
    jobBoardUrl: web?.jobBoardUrl ?? null,
    via: market && web ? "market+web" : web ? "web" : "market",
    researchedAt: now.toISOString(),
  };
}

/** Months since the last round, from its date. Null when unknown. */
export function monthsSinceRaise(
  b: Pick<CompanyBrief, "lastRound"> | null,
  today: Date,
): number | null {
  return monthsSince(month(b?.lastRound?.date) ?? null, today);
}

export type RaiseBucket =
  | "public"
  | "acquired"
  | "under_12m"
  | "12_24m"
  | "over_24m"
  | "unknown";

/** For comparing outcomes by how long ago the company raised. Pure. */
export function raiseBucket(b: CompanyBrief | null, today: Date): RaiseBucket {
  if (!b) return "unknown";
  if (b.isPublic || b.fundingStage === "public") return "public";
  if (b.acquiredBy || b.fundingStage === "acquired") return "acquired";
  const m = monthsSinceRaise(b, today);
  if (m === null) return "unknown";
  return m < 12 ? "under_12m" : m < 24 ? "12_24m" : "over_24m";
}

/** News inside the window, newest first. Pure. */
export function recentNews(
  b: Pick<CompanyBrief, "news"> | null,
  today: Date,
  days = NEWS_WINDOW_DAYS,
): CompanyNews[] {
  const from = today.getTime() - days * 86400_000;
  return (b?.news ?? [])
    .filter(
      (n) =>
        n.date &&
        Date.parse(n.date.length === 7 ? `${n.date}-15` : n.date) >= from,
    )
    .sort((a, z) => (z.date ?? "").localeCompare(a.date ?? ""));
}

/** Notable news dated after `since` (e.g. when the AI decided to wait), within the window. Pure. */
export function newsSince(
  b: Pick<CompanyBrief, "news"> | null,
  since: string,
  today: Date,
): CompanyNews[] {
  const after = Date.parse(since.slice(0, 10));
  return recentNews(b, today).filter(
    (n) =>
      NOTABLE_NEWS.includes(n.kind) &&
      Date.parse(n.date!.length === 7 ? `${n.date}-28` : n.date!) >= after,
  );
}

export const newsKey = (n: CompanyNews) =>
  `${n.date ?? ""}:${n.kind}:${n.headline
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .slice(0, 80)}`;

const usd = (n: number | null | undefined) =>
  n === null || n === undefined
    ? null
    : n >= 1e9
      ? `$${(n / 1e9).toFixed(n >= 1e10 ? 0 : 1)}B`
      : n >= 1e6
        ? `$${Math.round(n / 1e6)}M`
        : `$${Math.round(n / 1e3)}K`;
const STAGE: Record<string, string> = {
  pre_seed: "Pre-seed",
  seed: "Seed",
  series_a: "Series A",
  series_b: "Series B",
  series_c: "Series C",
  series_d_plus: "Series D+",
  growth: "Late stage",
  public: "Public",
  private_equity: "Private equity",
  acquired: "Acquired",
  bootstrapped: "Bootstrapped",
  other: "Other funding",
};
const ago = (m: number | null) =>
  m === null
    ? ""
    : m < 1
      ? " (this month)"
      : m < 24
        ? ` (${m} months ago)`
        : ` (${Math.floor(m / 12)} years ago)`;
const host = (url: string | null) => {
  try {
    return url ? new URL(url).hostname.replace(/^www\./, "") : null;
  } catch {
    return null;
  }
};

/** One line for a card: "Series A · last raised $40M Mar 2025 (21 months ago) · ~120 people". Pure. */
export function briefLine(b: CompanyBrief, today: Date): string {
  const parts: string[] = [];
  if (b.acquiredBy) parts.push(`Acquired by ${b.acquiredBy}`);
  else if (b.isPublic) parts.push("Public company");
  else if (b.fundingStage) parts.push(STAGE[b.fundingStage] ?? b.fundingStage);
  if (b.lastRound && !b.isPublic) {
    const r = b.lastRound;
    const what = [r.type, usd(r.amountUsd)].filter(Boolean).join(" ");
    parts.push(
      `last raised${what ? ` ${what}` : ""}${r.date ? ` ${month(r.date)}${ago(monthsSinceRaise(b, today))}` : ", date unknown"}`,
    );
  } else if (!b.isPublic && !b.acquiredBy) parts.push("last raise unknown");
  if (b.totalFundingUsd && !b.isPublic)
    parts.push(`${usd(b.totalFundingUsd)} raised in total`);
  if (b.employeeCount)
    parts.push(
      `~${b.employeeCount.toLocaleString("en-US")} people${b.headcountTrend && b.headcountTrend !== "flat" ? `, ${b.headcountTrend}` : ""}`,
    );
  else if (b.headcountTrend) parts.push(`headcount ${b.headcountTrend}`);
  return parts.join(" · ");
}

/** The brief as prompt text (untrusted data: it comes from the web). Pure. */
export function renderCompanyBrief(
  b: CompanyBrief | null,
  today: Date,
): string {
  if (!b)
    return "Company: no brief on record. Don't guess their funding or recent news.";
  const out = [
    `Company: ${b.name}${b.summary ? `: ${b.summary}` : ""}`,
    `  ${briefLine(b, today)}.`,
  ];
  const m = monthsSinceRaise(b, today);
  if (!b.isPublic && !b.acquiredBy && m !== null)
    out.push(`  Months since the last raise: ${m}.`);
  const news = recentNews(b, today);
  if (news.length) {
    out.push(`  News in the last ${NEWS_WINDOW_DAYS} days (newest first):`);
    for (const n of news)
      out.push(
        `  - ${n.date}: ${n.kind}: ${n.headline}${host(n.url) ? ` (${host(n.url)})` : ""}`,
      );
  } else out.push(`  News in the last ${NEWS_WINDOW_DAYS} days: none found.`);
  out.push(
    `  (Brief from ${b.via === "market" ? "our company data" : b.via === "web" ? "a web search" : "our company data and a web search"}, ${b.researchedAt.slice(0, 10)}. It can be incomplete.)`,
  );
  return out.join("\n");
}
