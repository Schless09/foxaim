export const LAYOFF_SOURCES = ["ca_warn", "layoffs_fyi"] as const;
export type LayoffSource = (typeof LAYOFF_SOURCES)[number];

export const LAYOFF_SOURCE_LABEL: Record<LayoffSource, string> = {
  ca_warn: "California WARN notice",
  layoffs_fyi: "Layoffs.fyi",
};

/** One layoff as a source reports it, ready to store in layoff_events. */
export type LayoffEventInput = {
  source: LayoffSource;
  /** Stable per source: the same event keeps it across runs. */
  source_key: string;
  /** Cleaned company name (the "dba" name, without site or legal suffixes). */
  company: string;
  company_raw: string;
  /** companyKey(company): matches the same employer across sources and LinkedIn profiles. */
  company_key: string;
  /** WARN notice date, or the date layoffs.fyi gives. YYYY-MM-DD. */
  announced_on: string;
  /** When the layoff takes effect (WARN only). */
  effective_on: string | null;
  employees: number | null;
  /** Share of the workforce, 0 to 1 (layoffs.fyi only). */
  percent: number | null;
  kind: "layoff" | "closure" | "relocation" | null;
  county: string | null;
  address: string | null;
  industry: string | null;
  country: string | null;
  /** True when the site (WARN) or the company's HQ (layoffs.fyi) is in the Bay Area; null while unknown. */
  bay_area: boolean | null;
  /** A tech employer (layoffs.fyi lists only tech; WARN: NAICS 51 or a company layoffs.fyi tracks). */
  tech: boolean;
  source_url: string | null;
  /** A short description of the company (layoffs.fyi). */
  about: string | null;
};

/** A stored layoff event, as pages and the API read it. */
export type LayoffEvent = LayoffEventInput & {
  id: string;
  matched_company_id: string | null;
  first_seen_at: string;
};
