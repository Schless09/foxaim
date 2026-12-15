import type { RoleFamily } from "@/lib/mpc/shared/role-families";
import type { MpcJobFlag, MpcJobTerms } from "@/lib/mpc/jobTerms";

/**
 * Will this job sponsor a candidate who needs a visa? The posting text wins when it says
 * either way; otherwise the company's H-1B filings stand in. Most sponsors never say so in a
 * posting, so silence alone is unknown, not a no.
 */
export type MpcSponsorFit =
  | { kind: "refuses"; flag: MpcJobFlag }
  | { kind: "offered" }
  /** Filed H-1Bs this year or last. `category` is the candidate's role category, when it has filings. */
  | { kind: "filer"; recent: number; category: string | null }
  /** Filed before, but nothing this year or last. */
  | { kind: "lapsed"; last_year: number }
  | { kind: "none_on_record" }
  | { kind: "unknown" };

/** Jobo's H-1B job categories, and the role families whose filings land in each. */
const H1B_CATEGORY_FAMILIES: Array<[RegExp, RegExp]> = [
  [
    /engineering|development|information technology|software|\bdata\b/i,
    /^(software_|devops|platform|security_engineering|qa_|bioinformatics|data_|ml_|mlops|quant|network|sales_engineering|forward_deployed|solutions_architecture|it_|mechanical|petroleum|electrical|chemical|controls|civil|manufacturing_process|quality_manufacturing|field_service|gtm_engineering)/,
  ],
  [/product management/i, /^(product_management|technical_program_mgmt|project_program_mgmt)$/],
  [/design|creative|arts/i, /^design_/],
  [/sales|business development/i, /^(sales_ae|sales_development|account_management|business_development)$/],
  [/marketing/i, /^(demand_generation|product_marketing|brand_marketing|marketing_)/],
  [/accounting|finance/i, /^(finance|accounting|tax|accounting_operations|credit_treasury|actuarial)$/],
  [/legal|compliance/i, /^(legal|legal_ops|compliance|security_grc|regulatory_affairs)$/],
  [/human resources|people/i, /^(talent_acquisition|hr_|people_operations|total_rewards)/],
  [/customer service|support/i, /^(customer_success|customer_support|technical_support|implementation_services)$/],
  [/science|research/i, /^(life_science_research|chemistry_research|clinical_research|bioprocess|science_other|data_science)$/],
  [/health|medical/i, /^(nursing|physicians|advanced_practice|clinical_other|allied_|pharmacy|medical_affairs)/],
];

/** The H-1B category the candidate's roles fall under, if the company has filed in it. */
export function mpcH1bCategoryFor(
  families: RoleFamily[],
  categories: Array<{ title: string; count: number }>
): string | null {
  for (const { title } of categories) {
    const row = H1B_CATEGORY_FAMILIES.find(([category]) => category.test(title));
    if (row && families.some((family) => row[1].test(family))) return title;
  }
  return null;
}

export function mpcSponsorFit(terms: MpcJobTerms | undefined, families: RoleFamily[] = []): MpcSponsorFit {
  const flag = terms?.flags?.[0];
  if (flag) return { kind: "refuses", flag };
  if (terms?.perks?.includes("sponsors")) return { kind: "offered" };
  const h1b = terms?.h1b;
  if (!h1b) return { kind: "unknown" };
  if (h1b.recent > 0) return { kind: "filer", recent: h1b.recent, category: mpcH1bCategoryFor(families, h1b.categories) };
  if (h1b.last_year !== null) return { kind: "lapsed", last_year: h1b.last_year };
  return { kind: "none_on_record" };
}

export const MPC_RIGHT_TO_WORK_LABELS: Record<MpcJobFlag, string> = {
  no_sponsorship: "no visa sponsorship",
  citizenship: "citizens only",
  clearance: "needs security clearance",
};
