import type { MpcMoney } from "@/lib/mpc/candidateProfile";
import { mpcPlainJobDescription } from "@/lib/mpc/jobText";

/**
 * Pay band, right-to-work flags, what the posting offers (visa sponsorship, relocation help) and
 * the company's H-1B record, read at search time so matching can use them without the
 * description. Unknown stays empty: nothing here guesses.
 */

export type MpcPayPeriod = "year" | "month" | "week" | "day" | "hour";

export type MpcJobPay = { min: number | null; max: number | null; currency: string; period: MpcPayPeriod | "" };

/** The job won't sponsor a visa, needs a citizen (or US person), or needs a security clearance. */
export type MpcJobFlag = "no_sponsorship" | "citizenship" | "clearance";

/** The posting says it sponsors visas, or helps with relocation. */
export type MpcJobPerk = "sponsors" | "relocation";

/**
 * The company's US H-1B filings (Jobo, from Department of Labor records). An empty record
 * is not proof they never sponsor: the warehouse misses some filers (Atos, Cargill), so it
 * only ever ranks a job down, never drops it.
 */
export type MpcH1bHistory = {
  /** Filings this calendar year and last, as of when the job was read. */
  recent: number;
  /** Year of the latest filing; null when none is on record. */
  last_year: number | null;
  /** Filings by job category ("Engineering and Development"), largest first. */
  categories: Array<{ title: string; count: number }>;
};

/** `perks` and `h1b` are left out when there is nothing to say (older stored rows have neither). */
export type MpcJobTerms = { pay: MpcJobPay | null; flags: MpcJobFlag[]; perks?: MpcJobPerk[]; h1b?: MpcH1bHistory };

export const MPC_EMPTY_JOB_TERMS: MpcJobTerms = { pay: null, flags: [] };

const PER_YEAR: Record<MpcPayPeriod, number> = { year: 1, month: 12, week: 52, day: 260, hour: 2080 };

function num(value: unknown): number | null {
  const n = typeof value === "number" ? value : Number(String(value ?? "").replace(/[,\s]/g, ""));
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function mpcPayPeriod(raw: unknown): MpcPayPeriod | "" {
  const t = String(raw || "").toLowerCase();
  if (/hour|hr/.test(t)) return "hour";
  if (/day|daily/.test(t)) return "day";
  if (/week/.test(t)) return "week";
  if (/month/.test(t)) return "month";
  if (/year|annual|annum|yr/.test(t)) return "year";
  return "";
}

/** No stated period: under 300 reads as hourly, 20k+ as yearly; in between is unclear. */
function inferredPeriod(value: number): MpcPayPeriod | "" {
  if (value < 300) return "hour";
  if (value >= 20_000) return "year";
  return "";
}

export function mpcJobPay(min: unknown, max: unknown, currency: unknown, period: unknown): MpcJobPay | null {
  let lo = num(min);
  let hi = num(max);
  if (lo === null && hi === null) return null;
  if (lo !== null && hi !== null && lo > hi) [lo, hi] = [hi, lo];
  return {
    min: lo,
    max: hi,
    currency: String(currency || "").trim().toUpperCase(),
    period: mpcPayPeriod(period) || inferredPeriod((hi ?? lo) as number),
  };
}

/** `jobo_jobs.compensation`: `{ min, max, period, currency }`. */
export function mpcPayFromJobo(compensation: unknown): MpcJobPay | null {
  if (!compensation || typeof compensation !== "object") return null;
  const c = compensation as Record<string, unknown>;
  return mpcJobPay(c.min, c.max, c.currency, c.period);
}

/** `handy_jobs.salary_min/max/currency` carry no period. */
export function mpcPayFromHandy(row: { salary_min?: unknown; salary_max?: unknown; salary_currency?: unknown }): MpcJobPay | null {
  return mpcJobPay(row.salary_min, row.salary_max, row.salary_currency, "");
}

const AMOUNT = String.raw`(\d{1,3}(?:,\d{3})+|\d+(?:\.\d+)?)\s?([kK])?`;
const PAY_RANGE = new RegExp(
  String.raw`(USD|CAD|US)?\s?\$\s?${AMOUNT}\s*(?:-|–|—|to)\s*(?:USD|CAD|US)?\s?\$?\s?${AMOUNT}(?![\d,]*\s?(?:m\b|mm\b|million|billion|bn\b))`,
  "gi"
);

const STATED_PERIOD = /^\s*(?:usd|cad)?\s*(?:\/\s*|per\s+|an?\s+)?(hourly|hour|hr|annually|annual|yearly|year|yr|annum|monthly|month|weekly|week)\b/i;

/** Posted band in the description ("$150,000 - $180,000", "$65–$75 per hour"); first sane one wins. */
export function mpcPayFromText(text: string): MpcJobPay | null {
  const source = String(text || "");
  for (const match of source.matchAll(PAY_RANGE)) {
    const [, prefix, a, ak, b, bk] = match;
    const loRaw = Number(a.replace(/,/g, ""));
    const hiRaw = Number(b.replace(/,/g, ""));
    const lo = loRaw * (ak ? 1000 : 1);
    // "$150-180k" puts the k on the top only.
    const hi = hiRaw * (bk || (ak && hiRaw < 1000) ? 1000 : 1);
    const loScaled = !ak && bk && loRaw < 1000 ? lo * 1000 : lo;
    if (!(loScaled > 0 && hi >= loScaled && hi <= loScaled * 3)) continue;
    const end = (match.index ?? 0) + match[0].length;
    const stated = STATED_PERIOD.exec(source.slice(end, end + 30))?.[1] || "";
    const resolved = mpcPayPeriod(stated) || inferredPeriod(hi);
    if (!resolved) continue;
    const annual = hi * PER_YEAR[resolved];
    if (annual < 15_000 || annual > 2_000_000) continue;
    const currency = /CAD/i.test(`${prefix || ""}${source.slice(end, end + 8)}`) ? "CAD" : "USD";
    return { min: loScaled, max: hi, currency, period: resolved };
  }
  return null;
}

const NO_SPONSORSHIP = [
  /\b(no|not|unable to|cannot|can't|won't|will not|do not|does not|don't|are not able to)\s+(\w+\s+){0,3}(visa\s+|employment\s+|work\s+|immigration\s+)?sponsor(ship|s)?\b/i,
  /\bwithout\s+(\w+\s+){0,6}sponsorship\b/i,
  /\bsponsorship\s+(is\s+)?(not\s+(available|offered|provided|possible)|unavailable)\b/i,
  // UK postings say it as a right-to-work requirement.
  /\b(must|need to|needs to|should|will need to|required to)\s+(already\s+)?(have|hold|possess)\s+(the\s+|an?\s+)?(full\s+|existing\s+|current\s+|valid\s+)?(right to work|work permit|work authori[sz]ation)\s+(in|for)\s+(the\s+)?(uk|u\.k\.|united kingdom)\b/i,
  /\bright to work in (the\s+)?(uk|u\.k\.|united kingdom)\s+(is\s+)?(required|essential|a must)\b/i,
];
const SPONSORSHIP_OFFERED = /\b(visa|h-?1b|immigration)\s+sponsorship\s+(is\s+)?(available|offered|provided)\b|\bwe\s+(will|can|do)\s+sponsor\b/i;
/** Looser offer wordings: only trusted when no refusal is in the text too. */
const SPONSORSHIP_OFFERED_LOOSE = [
  /\b(offer|offers|offering|provide|provides|providing)\s+(\w+\s+){0,2}(visa|h-?1b|immigration|work permit)\s+sponsorship\b/i,
  /\b(willing|able|happy|open)\s+to\s+sponsor(ing)?\b/i,
  /\bsponsorship\s+(is\s+)?available\b/i,
  /\bwill\s+sponsor\s+(\w+\s+){0,2}(visas?|h-?1bs?|work permits?)\b/i,
];
const RELOCATION_OFFERED = [
  /\brelocation\s+(assistance|support|package|bonus|stipend|allowance|benefits?|reimbursement|help)\b/i,
  /\brelocation\s+(is\s+)?(available|offered|provided)\b/i,
  /\b(offer|offers|offering|provide|provides|including|includes)\s+(\w+\s+){0,2}relocation\b/i,
  /\b(help|assist)\s+(you\s+)?with\s+relocation\b/i,
];
const NO_RELOCATION = [
  /\b(no|not|without|unable to|cannot|can't|won't|will not|do not|does not|don't)\s+(\w+\s+){0,3}relocation\b/i,
  /\brelocation\s+(\w+\s+)?(is\s+)?(not\s+(available|offered|provided|possible)|unavailable)\b/i,
];
const CITIZENSHIP = [
  /\b(u\.?\s?s\.?|united states)\s+citizen(ship)?\s+(is\s+)?required\b/i,
  /\bmust\s+be\s+an?\s+(u\.?\s?s\.?|united states)\s+(citizen|person)\b/i,
  /\brequires?\s+(u\.?\s?s\.?|united states)\s+citizenship\b/i,
];
const CLEARANCE = [
  /\b(active|current|secret|ts\/sci|top secret)\s+(security\s+)?clearance\b/i,
  /\bclearance\s+(is\s+)?required\b/i,
  /\b(ability|able)\s+to\s+obtain\s+(and\s+maintain\s+)?an?\s+(\w+\s+)?(security\s+)?clearance\b/i,
];

export function mpcJobFlags(args: { text: string; clearanceRequired?: boolean | null }): MpcJobFlag[] {
  const text = String(args.text || "");
  const flags: MpcJobFlag[] = [];
  if (!SPONSORSHIP_OFFERED.test(text) && NO_SPONSORSHIP.some((pattern) => pattern.test(text))) flags.push("no_sponsorship");
  if (CITIZENSHIP.some((pattern) => pattern.test(text))) flags.push("citizenship");
  if (args.clearanceRequired === true || CLEARANCE.some((pattern) => pattern.test(text))) flags.push("clearance");
  return flags;
}

/** What the posting offers. Silence offers nothing: most sponsors never say so in the posting. */
export function mpcJobPerks(text: string): MpcJobPerk[] {
  const source = String(text || "");
  const perks: MpcJobPerk[] = [];
  const refuses = NO_SPONSORSHIP.some((pattern) => pattern.test(source));
  if (SPONSORSHIP_OFFERED.test(source) || (!refuses && SPONSORSHIP_OFFERED_LOOSE.some((pattern) => pattern.test(source)))) {
    perks.push("sponsors");
  }
  if (RELOCATION_OFFERED.some((pattern) => pattern.test(source)) && !NO_RELOCATION.some((pattern) => pattern.test(source))) {
    perks.push("relocation");
  }
  return perks;
}

function withPerks(terms: MpcJobTerms, text: string): MpcJobTerms {
  const perks = mpcJobPerks(text);
  return perks.length ? { ...terms, perks } : terms;
}

const MAX_H1B_CATEGORIES = 6;

/**
 * Jobo's `h1b_annual_job_counts` / `h1b_title_distribution`. Not an array (no profile, or the
 * key missing) is unknown: null. An empty array is "none on record".
 */
export function mpcH1bHistory(counts: unknown, titles: unknown, now: Date = new Date()): MpcH1bHistory | null {
  if (!Array.isArray(counts)) return null;
  const thisYear = now.getUTCFullYear();
  let recent = 0;
  let lastYear: number | null = null;
  for (const entry of counts) {
    if (!entry || typeof entry !== "object") continue;
    const year = Number((entry as Record<string, unknown>).year);
    const count = Number((entry as Record<string, unknown>).count);
    if (!Number.isInteger(year) || !(count > 0)) continue;
    if (lastYear === null || year > lastYear) lastYear = year;
    if (year >= thisYear - 1 && year <= thisYear) recent += count;
  }
  const categories = (Array.isArray(titles) ? titles : [])
    .map((entry) => {
      const record = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : {};
      return { title: String(record.title || "").trim(), count: Number(record.count) };
    })
    .filter((entry) => entry.title && entry.count > 0)
    .sort((a, b) => b.count - a.count)
    .slice(0, MAX_H1B_CATEGORIES);
  return { recent, last_year: lastYear, categories: lastYear === null ? [] : categories };
}

/** Company H-1B history goes on each of its jobs' terms; unknown leaves the terms as they were. */
export function mpcWithH1b(terms: MpcJobTerms, h1b: MpcH1bHistory | null): MpcJobTerms {
  return h1b ? { ...terms, h1b } : terms;
}

function readH1b(raw: unknown): MpcH1bHistory | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  const recent = Number(r.recent);
  const lastYear = r.last_year === null ? null : Number(r.last_year);
  if (!Number.isFinite(recent) || recent < 0) return null;
  if (lastYear !== null && !Number.isInteger(lastYear)) return null;
  const categories = (Array.isArray(r.categories) ? r.categories : [])
    .map((entry) => {
      const record = entry && typeof entry === "object" ? (entry as Record<string, unknown>) : {};
      return { title: String(record.title || "").trim(), count: Number(record.count) };
    })
    .filter((entry) => entry.title && entry.count > 0);
  return { recent, last_year: lastYear, categories };
}

/** Summary / qualifications / responsibilities come as text, lists or objects of lists. */
export function mpcFlattenJobText(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (Array.isArray(value)) return value.map(mpcFlattenJobText).filter(Boolean).join("\n");
  if (typeof value === "object") return Object.values(value as Record<string, unknown>).map(mpcFlattenJobText).filter(Boolean).join("\n");
  return String(value);
}

export type MpcJoboTermsRow = {
  compensation?: unknown;
  is_clearance_required?: boolean | null;
  description?: string | null;
  summary?: unknown;
  qualifications?: unknown;
  responsibilities?: unknown;
};

/** Main-table text: the description is usually empty, the structured sections are not. */
export function mpcJoboJobText(row: MpcJoboTermsRow): string {
  return [row.description, row.summary, row.responsibilities, row.qualifications]
    .map((part) => mpcPlainJobDescription(mpcFlattenJobText(part), 20_000))
    .filter(Boolean)
    .join("\n");
}

export function mpcJobTermsFromJobo(row: MpcJoboTermsRow): MpcJobTerms {
  const text = mpcJoboJobText(row);
  return withPerks(
    {
      pay: mpcPayFromJobo(row.compensation) || mpcPayFromText(text),
      flags: mpcJobFlags({ text, clearanceRequired: row.is_clearance_required }),
    },
    text
  );
}

export type MpcHandyTermsRow = {
  salary_min?: unknown;
  salary_max?: unknown;
  salary_currency?: unknown;
  description?: string | null;
};

export function mpcJobTermsFromHandy(row: MpcHandyTermsRow): MpcJobTerms {
  const text = mpcPlainJobDescription(String(row.description || ""), 50_000);
  return withPerks({ pay: mpcPayFromHandy(row) || mpcPayFromText(text), flags: mpcJobFlags({ text }) }, text);
}

/** Stored `job_terms` back to the typed shape; anything malformed reads as unknown. */
export function readMpcJobTerms(raw: unknown): MpcJobTerms {
  if (!raw || typeof raw !== "object") return MPC_EMPTY_JOB_TERMS;
  const r = raw as Record<string, unknown>;
  const p = r.pay && typeof r.pay === "object" ? (r.pay as Record<string, unknown>) : null;
  const flags = Array.isArray(r.flags)
    ? r.flags.filter((flag): flag is MpcJobFlag => flag === "no_sponsorship" || flag === "citizenship" || flag === "clearance")
    : [];
  const perks = Array.isArray(r.perks)
    ? r.perks.filter((perk): perk is MpcJobPerk => perk === "sponsors" || perk === "relocation")
    : [];
  const h1b = readH1b(r.h1b);
  return {
    pay: p ? mpcJobPay(p.min, p.max, p.currency, p.period) : null,
    flags,
    ...(perks.length ? { perks } : {}),
    ...(h1b ? { h1b } : {}),
  };
}

/** Yearly band in the job's currency, or null when the period is unclear. */
export function mpcAnnualPay(band: MpcJobPay | null): { min: number | null; max: number | null; currency: string } | null {
  if (!band || !band.period) return null;
  const k = PER_YEAR[band.period];
  return {
    min: band.min === null ? null : band.min * k,
    max: band.max === null ? null : band.max * k,
    currency: band.currency,
  };
}

const FLOOR_PER_YEAR: Record<MpcMoney["period"], number> = { year: 1, day: 260, hour: 2080 };

export function mpcAnnualFloor(money: MpcMoney | null): { amount: number; currency: string } | null {
  if (!money || !(money.amount > 0)) return null;
  return { amount: money.amount * (FLOOR_PER_YEAR[money.period] || 1), currency: String(money.currency || "").toUpperCase() };
}

/** A blank currency on either side is taken as the same (US postings rarely say "USD"). */
export function mpcSameCurrency(a: string, b: string): boolean {
  return !a || !b || a.toUpperCase() === b.toUpperCase();
}
