/**
 * Company names, places and industries of layoff events. Pure.
 */

/** The nine Bay Area counties plus Santa Cruz (the EDD's county names, without " County"). */
export const BAY_AREA_COUNTIES = ["Alameda", "Contra Costa", "Marin", "Napa", "San Francisco", "San Mateo", "Santa Clara", "Santa Cruz", "Solano", "Sonoma"] as const;

/** "San Mateo County" -> "San Mateo" when it's a Bay Area county, else null. */
export function bayAreaCounty(county: string | null | undefined): string | null {
  const c = (county ?? "").replace(/\s+county\s*$/i, "").trim().toLowerCase();
  return BAY_AREA_COUNTIES.find((b) => b.toLowerCase() === c) ?? null;
}

const BAY_PLACES = [
  "bay area", "silicon valley", "san francisco", "oakland", "berkeley", "emeryville", "alameda", "contra costa", "marin", "sonoma", "solano", "fremont", "hayward", "pleasanton",
  "san ramon", "walnut creek", "san jose", "santa clara", "sunnyvale", "mountain view", "palo alto", "menlo park", "redwood city", "redwood shores", "san mateo", "foster city",
  "burlingame", "san bruno", "south san francisco", "cupertino", "los altos", "los gatos", "milpitas", "san carlos", "millbrae", "half moon bay", "sausalito", "mill valley",
  "san rafael", "novato", "petaluma", "santa rosa", "napa", "vallejo", "benicia", "santa cruz", "scotts valley",
];
const BAY_RE = new RegExp(`\\b(${BAY_PLACES.map((p) => p.replace(/ /g, "\\s+")).join("|")})\\b`, "i");

/** Does this text (an address, an HQ location, a company blurb) name a Bay Area place? */
export function mentionsBayArea(text: string | null | undefined): boolean {
  return !!text && BAY_RE.test(text);
}

/**
 * The company behind a WARN filer's name: the "dba" name when there is one,
 * without a site suffix ("Intel Corporation - SC-12", "Amazon - SF019",
 * "Archer Aviation Inc. (10 Tasman Drive)") or a trailing legal form.
 */
export function cleanCompanyName(raw: string): string {
  let s = raw.replace(/\s+/g, " ").trim();
  const dba = s.match(/\b(?:dba|d\/b\/a|doing business as)\b\.?\s+(.+)$/i);
  if (dba) s = dba[1];
  s = s.replace(/\s*\([^)]*\)\s*/g, " ").trim();
  s = s.replace(/\s+[-–]\s+.*$/, "").trim();
  s = s.replace(/[,\s]+(inc\.?|incorporated|llc|l\.l\.c\.|ltd\.?|corp\.?|corporation|co\.?|company|lp|llp|plc)\s*$/i, "").trim();
  return s || raw.trim();
}

const LEGAL = /\b(inc|incorporated|llc|llp|lp|ltd|limited|corp|corporation|co|company|plc|gmbh|ag|sa|bv|nv|pbc)\b/g;
const GENERIC_TAIL = /\b(technologies|technology|systems|group|labs|holdings|international|global|solutions|software|america|usa|us)$/;

/**
 * A key that matches the same employer across sources: a LinkedIn profile
 * says "Cisco", a WARN notice "Cisco Systems, Inc.", layoffs.fyi "Cisco".
 * Lowercase, "&" as "and", without legal forms, parentheses, punctuation or
 * one generic trailing word (unless fewer than 3 characters would be left).
 */
export function companyKey(name: string | null | undefined): string | null {
  if (!name) return null;
  let s = cleanCompanyName(name).toLowerCase().replace(/\([^)]*\)/g, " ").replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ");
  s = s.replace(LEGAL, " ").replace(/^\s*the\s+/, "").replace(/\s+/g, " ").trim();
  const shorter = s.replace(GENERIC_TAIL, "").trim();
  if (shorter.replace(/ /g, "").length >= 3) s = shorter;
  const key = s.replace(/ /g, "");
  return key || null;
}

/**
 * NAICS sector counted as tech on its own: 51 Information (software
 * publishers, internet platforms). Not 54 (Professional, Scientific and
 * Technical Services): in WARN data it is mostly biotech, law and consulting
 * firms; tech companies filed under it are caught by the layoffs.fyi list.
 */
export function isTechIndustry(industry: string | null | undefined): boolean {
  return /^\s*51\b/.test(industry ?? "");
}

/** Clamp a number of employees from a source into a sane integer, or null. */
export function headcount(v: unknown): number | null {
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v.replace(/[^0-9.]/g, "")) : NaN;
  return Number.isFinite(n) && n > 0 && n < 1_000_000 ? Math.round(n) : null;
}
