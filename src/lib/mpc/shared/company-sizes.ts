/** Headcount bands returned on Jobo company profiles (LinkedIn-style). */
export const COMPANY_SIZE_OPTIONS = [
  { value: "1-10", label: "1–10" },
  { value: "11-50", label: "11–50" },
  { value: "51-200", label: "51–200" },
  { value: "201-500", label: "201–500" },
  { value: "501-1000", label: "501–1,000" },
  { value: "1001-5000", label: "1,001–5,000" },
  { value: "5001-10000", label: "5,001–10,000" },
  { value: "10001+", label: "10,001+" },
] as const;

export type CompanySizeBand = (typeof COMPANY_SIZE_OPTIONS)[number]["value"];

const KNOWN_BANDS = new Set<string>(COMPANY_SIZE_OPTIONS.map((o) => o.value));

type HeadcountRange = { min: number; max: number };

const BAND_RANGES: Record<CompanySizeBand, HeadcountRange> = {
  "1-10": { min: 1, max: 10 },
  "11-50": { min: 11, max: 50 },
  "51-200": { min: 51, max: 200 },
  "201-500": { min: 201, max: 500 },
  "501-1000": { min: 501, max: 1000 },
  "1001-5000": { min: 1001, max: 5000 },
  "5001-10000": { min: 5001, max: 10000 },
  "10001+": { min: 10001, max: Number.POSITIVE_INFINITY },
};

/** Normalize watch input to known band values (unknown tokens dropped). */
export function normalizeCompanySizes(sizes: string[]): CompanySizeBand[] {
  const out: CompanySizeBand[] = [];
  const seen = new Set<string>();
  for (const raw of sizes) {
    const band = normalizeCompanySizeBand(raw);
    if (!band || !KNOWN_BANDS.has(band) || seen.has(band)) continue;
    seen.add(band);
    out.push(band as CompanySizeBand);
  }
  return out;
}

/** Normalize raw Jobo/LinkedIn size strings onto known watch bands (overlap-aware). */
export function coerceToKnownCompanySizeBands(raw: string | null | undefined): CompanySizeBand[] {
  const direct = normalizeCompanySizes([String(raw || "")]);
  if (direct.length) return direct;
  const range = parseHeadcountRange(raw);
  if (!range) return [];
  return (Object.keys(BAND_RANGES) as CompanySizeBand[]).filter((band) =>
    rangesOverlap(range, BAND_RANGES[band])
  );
}

export function companySizeLabel(band: string): string {
  return COMPANY_SIZE_OPTIONS.find((o) => o.value === band)?.label ?? band;
}

export function companySizeDisplayForWatch(sizes: string[]): string {
  const normalized = normalizeCompanySizes(sizes);
  if (!normalized.length) return "any";
  return normalized.map(companySizeLabel).join(", ");
}

function cleanHeadcountToken(value: string): string {
  return value
    .trim()
    .toLowerCase()
    .replace(/\s*employees?\s*$/i, "")
    .replace(/\s+/g, "")
    .replace(/–/g, "-");
}

function normalizeCompanySizeBand(value: string | null | undefined): string | null {
  if (!value) return null;
  const t = cleanHeadcountToken(value);
  if (!t) return null;
  if (KNOWN_BANDS.has(t)) return t;
  // Jobo occasionally uses alternate open-ended forms.
  if (t === "10000+" || t === "10001") return "10001+";
  return t;
}

/** Parse Jobo/LinkedIn headcount strings like `251-500`, `51-100`, or `10001+`. */
export function parseHeadcountRange(value: string | null | undefined): HeadcountRange | null {
  if (!value) return null;
  const t = cleanHeadcountToken(value);
  if (!t) return null;

  const known = normalizeCompanySizeBand(t);
  if (known && KNOWN_BANDS.has(known)) {
    return BAND_RANGES[known as CompanySizeBand];
  }

  if (t.endsWith("+")) {
    const min = Number.parseInt(t.slice(0, -1), 10);
    if (!Number.isFinite(min)) return null;
    return { min, max: Number.POSITIVE_INFINITY };
  }

  const match = /^(\d+)-(\d+)$/.exec(t);
  if (!match) return null;
  const min = Number.parseInt(match[1], 10);
  const max = Number.parseInt(match[2], 10);
  if (!Number.isFinite(min) || !Number.isFinite(max) || min > max) return null;
  return { min, max };
}

function rangesOverlap(a: HeadcountRange, b: HeadcountRange): boolean {
  return a.min <= b.max && b.min <= a.max;
}

/**
 * The bands a stated headcount range really covers: overlap of more than a single headcount,
 * so "50-500" is 51–200 and 201–500, not also 11–50 because 50 sits on its edge.
 */
export function companySizeBandsForHeadcount(min: number, max: number): CompanySizeBand[] {
  if (!Number.isFinite(min) || !(max >= min)) return [];
  if (min === max) {
    const band = employeeCountToSizeBand(min);
    return band ? [band] : [];
  }
  return (Object.keys(BAND_RANGES) as CompanySizeBand[]).filter((band) => {
    const range = BAND_RANGES[band];
    return Math.min(max, range.max) - Math.max(min, range.min) > 0;
  });
}

/** Map a raw headcount number to a Jobo/LinkedIn-style size band. */
export function employeeCountToSizeBand(count: number): CompanySizeBand | null {
  if (!Number.isFinite(count) || count < 1) return null;
  if (count <= 10) return "1-10";
  if (count <= 50) return "11-50";
  if (count <= 200) return "51-200";
  if (count <= 500) return "201-500";
  if (count <= 1000) return "501-1000";
  if (count <= 5000) return "1001-5000";
  if (count <= 10000) return "5001-10000";
  return "10001+";
}

/**
 * True when the company passes the watch filter.
 * Empty filter = all sizes. Unknown size when filter is set = excluded.
 * Uses numeric overlap so Jobo bands like `251-500` match watch bucket `201-500`.
 */
export function matchesCompanySizeFilter(
  allowedSizes: string[],
  actualSize: string | null | undefined
): boolean {
  const allowed = normalizeCompanySizes(allowedSizes);
  if (!allowed.length) return true;

  const actual = parseHeadcountRange(actualSize);
  if (!actual) return false;

  return allowed.some((band) => rangesOverlap(actual, BAND_RANGES[band]));
}

/**
 * True when size is known and outside the watch filter.
 * Unknown / unparseable sizes return false so callers can enrich before rejecting.
 */
export function isKnownCompanySizeReject(
  allowedSizes: string[],
  actualSize: string | null | undefined
): boolean {
  const allowed = normalizeCompanySizes(allowedSizes);
  if (!allowed.length) return false;
  if (!parseHeadcountRange(actualSize)) return false;
  return !matchesCompanySizeFilter(allowedSizes, actualSize);
}

/**
 * True when callers should resolve/enrich company size before persisting.
 * Covers filter failures and unknown headcount (even when the watch has no size filter).
 */
export function needsCompanySizeResolution(
  allowedSizes: string[],
  actualSize: string | null | undefined
): boolean {
  if (!parseHeadcountRange(actualSize)) return true;
  return !matchesCompanySizeFilter(allowedSizes, actualSize);
}

/**
 * True when unknown headcount should be enriched (portal company cache → free
 * Crustdata Company Identify). Known parseable sizes are never enriched
 * (including known filter rejects).
 */
export function shouldEnrichUnknownCompanySize(args: {
  knownSize: string | null | undefined;
  allowSizeEnrichment: boolean;
}): boolean {
  if (!args.allowSizeEnrichment) return false;
  return !parseHeadcountRange(args.knownSize);
}

/** @deprecated Prefer {@link shouldEnrichUnknownCompanySize}. */
export function shouldHarvestEnrichCompanySize(args: {
  knownSize: string | null | undefined;
  allowHarvestEnrichment: boolean;
}): boolean {
  return shouldEnrichUnknownCompanySize({
    knownSize: args.knownSize,
    allowSizeEnrichment: args.allowHarvestEnrichment,
  });
}
