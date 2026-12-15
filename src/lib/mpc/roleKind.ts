import { classifyJobRole } from "@/lib/mpc/shared/role-classify";
import type { RoleFamily } from "@/lib/mpc/shared/role-families";
import type { MpcCandidateProfile } from "@/lib/mpc/candidateProfile";

/**
 * The kind of role behind a job title, compared with the candidate's own history. The warehouse
 * puts every sales job in one family and many non-software engineers under software, so the
 * family alone can't tell an Enterprise AE from a car salesperson.
 */

const SOFTWARE_FAMILIES = new Set<RoleFamily>([
  "software_general",
  "software_backend",
  "software_frontend",
  "software_mobile",
  "devops_sre",
  "platform_infrastructure",
  "qa_test_engineering",
  "ml_engineering",
  "mlops",
  "data_engineering",
  "forward_deployed_eng",
]);

const SALES_FAMILIES = new Set<RoleFamily>([
  "sales_ae",
  "sales_development",
  "sales_retail",
  "account_management",
  "business_development",
]);

const SOFTWARE_TITLE = new RegExp(
  [
    "\\b(software|developer|programmer|sde|sdet|swe|back[- ]?end|front[- ]?end|full[- ]?stack|web|mobile|ios|android",
    "platform|devops|sre|site reliability|cloud|data engineer(ing)?|machine learning|ml|ai|api|java|python|node",
    "react|golang|ruby|rails|scala|kotlin|swift|typescript|javascript|infrastructure|distributed|forward deployed",
    "sdk|applications?|test automation|founding engineer|product engineer|research engineer|technical staff|mts",
    "engineering manager|head of engineering|director of engineering|vp,? (of )?engineering|cto)\\b|\\.net\\b|c\\+\\+|c#",
  ].join("|"),
  "i"
);

const CONSUMER_SALES_TITLE =
  /\b(automotive|auto sales|vehicles?|dealership|car sales|solar|membership|in[- ]home|door[- ]to[- ]door|field sales agent|t-mobile|verizon|sales advisor|sales associate|retail sales|stores?|showroom|counter sales|costco|no experience)\b/i;
const AGENCY_TITLE = /\b(public relations|pr|corporate communications|media relations|influencer)\b/i;
const AGENCY_COMPANY = /\b(pr|public relations|communications|comms)\b/i;
const CONSUMER_INDUSTRY =
  /automobile dealers|automobile parts|fitness|apparel|jewelry|grocery|restaurants|lodging|retail|stores|sporting goods|furniture|cleaning services|consumer services/i;
const ADVERTISING_INDUSTRY = /advertising|marketing|public relations/i;
const TECH_INDUSTRY = /software|it services|internet|data collection|artificial intelligence|saas|computer/i;
const SHOP_INDUSTRY = /retail|stores/i;

function isTechIndustry(industry: string): boolean {
  return TECH_INDUSTRY.test(industry) && !SHOP_INDUSTRY.test(industry);
}
const TECH_TITLE = /\b(saas|software|cloud|ai|platform)\b/i;
const PART_TIME = /\b(part[- ]time|pt)\b/i;

export type MpcSalesKind = "software" | "other_business" | "consumer" | "agency";

export type MpcRoleKindJob = { title: string; company_name: string; industries: string[] };

export function isSoftwareFamily(family: RoleFamily): boolean {
  return SOFTWARE_FAMILIES.has(family);
}

export function isSalesFamily(family: RoleFamily): boolean {
  return SALES_FAMILIES.has(family);
}

/** False when a software candidate's job title names no software work ("Engineer IV", "General Engineer"). */
export function mpcTitleIsSoftwareWork(title: string): boolean {
  return SOFTWARE_TITLE.test(title);
}

/** What kind of sale a sales job is; null when nothing says. */
export function mpcJobSalesKind(job: MpcRoleKindJob): MpcSalesKind | null {
  const industries = job.industries.filter(Boolean);
  if (AGENCY_TITLE.test(job.title)) return "agency";
  if (AGENCY_COMPANY.test(job.company_name) && industries.some((industry) => ADVERTISING_INDUSTRY.test(industry))) {
    return "agency";
  }
  if (CONSUMER_SALES_TITLE.test(job.title)) return "consumer";
  if (industries.some(isTechIndustry) || TECH_TITLE.test(job.title)) return "software";
  if (industries.length && industries.every((industry) => CONSUMER_INDUSTRY.test(industry))) return "consumer";
  return industries.length ? "other_business" : null;
}

/** "software" when any of the candidate's sales roles was at a software company. */
export function mpcCandidateSalesKind(profile: MpcCandidateProfile): MpcSalesKind | null {
  const salesRoles = profile.experience.filter((role) => isSalesFamily(classifyJobRole(role.title).role_family));
  if (!salesRoles.length) return null;
  const software = salesRoles.some((role) => isTechIndustry(role.industry) || /\bai\b/i.test(role.industry));
  return software ? "software" : null;
}

export function mpcTitleIsPartTime(title: string): boolean {
  return PART_TIME.test(title);
}

const US_STATES = [
  "alabama", "alaska", "arizona", "arkansas", "california", "colorado", "connecticut", "delaware", "florida",
  "georgia", "hawaii", "idaho", "illinois", "indiana", "iowa", "kansas", "kentucky", "louisiana", "maine",
  "maryland", "massachusetts", "michigan", "minnesota", "mississippi", "missouri", "montana", "nebraska",
  "nevada", "new hampshire", "new jersey", "new mexico", "new york", "north carolina", "north dakota", "ohio",
  "oklahoma", "oregon", "pennsylvania", "rhode island", "south carolina", "south dakota", "tennessee", "texas",
  "utah", "vermont", "virginia", "west virginia", "wisconsin", "wyoming",
];

const REGION_ALIASES: Array<[RegExp, string[]]> = [
  [/\b(northern|southern|central) california\b|\bbay area\b|\bnorcal\b|\bsocal\b/, ["california"]],
  [/\b(north|south|central) jersey\b/, ["new jersey"]],
  [/\bpacific northwest\b|\bpnw\b/, ["washington", "oregon"]],
  [/\bnew england\b/, ["massachusetts", "connecticut", "rhode island", "new hampshire", "vermont", "maine"]],
];

function statesNamed(text: string): Set<string> {
  const lower = ` ${text.toLowerCase()} `;
  const out = new Set<string>();
  for (const [pattern, states] of REGION_ALIASES) if (pattern.test(lower)) states.forEach((state) => out.add(state));
  for (const state of US_STATES) {
    if (new RegExp(`[^a-z]${state}[^a-z]`).test(lower)) out.add(state);
  }
  return out;
}

/**
 * True when the title is for a region the job isn't posted in and the candidate didn't ask for
 * ("Northern California Account Executive" posted in New Jersey).
 */
export function mpcTitleNamesOtherRegion(args: { title: string; jobLocation: string; wantedLocations: string[] }): boolean {
  const named = statesNamed(args.title);
  if (!named.size) return false;
  const allowed = statesNamed([args.jobLocation, ...args.wantedLocations].join(" | "));
  return ![...named].some((state) => allowed.has(state));
}
