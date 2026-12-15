/** Locked role families for jobo_jobs.role_family. */
export const ROLE_FAMILIES = [
  // Software / data / infra
  "software_general",
  "software_backend",
  "software_frontend",
  "software_mobile",
  "software_embedded",
  "devops_sre",
  "platform_infrastructure",
  "security_engineering",
  "security_grc",
  "qa_test_engineering",
  "bioinformatics",
  "data_science",
  "ml_engineering",
  "mlops",
  "data_engineering",
  "data_analytics",
  "business_analyst",
  "quant_research",
  "blockchain_web3",
  "network_systems_eng",
  "sales_engineering",
  "forward_deployed_eng",
  "solutions_architecture",
  "it_support_admin",
  "it_systems_admin",
  "technical_support",
  // Non-software engineering / plant
  "mechanical_engineering",
  "petroleum_engineering",
  "electrical_engineering",
  "chemical_engineering",
  "controls_automation",
  "civil_structural_eng",
  "architecture",
  "interior_design",
  "manufacturing_process_eng",
  "quality_manufacturing_eng",
  "gxp_quality",
  "regulatory_affairs",
  "field_service_eng",
  "plant_manufacturing_ops",
  // Product / design / delivery / content
  "product_management",
  "design_ux",
  "design_graphic",
  "project_program_mgmt",
  "technical_program_mgmt",
  "project_coordination",
  "digital_transformation",
  "technical_writing",
  "content_communications",
  // GTM / corp
  "gtm_engineering",
  "sales_ae",
  "sales_development",
  "account_management",
  "sales_retail",
  "business_development",
  "customer_success",
  "implementation_services",
  "customer_support",
  "demand_generation",
  "product_marketing",
  "brand_marketing",
  "marketing_general",
  "revops",
  "marketing_operations",
  "bizops",
  "finance",
  "accounting",
  "tax",
  "accounting_operations",
  "staffing_agency_recruiter",
  "talent_acquisition",
  "hr_business_partner",
  "people_operations",
  "hr_operations",
  "total_rewards",
  "legal",
  "legal_ops",
  "compliance",
  "operations",
  "supply_chain",
  "procurement",
  "insurance_underwriting",
  "insurance_claims",
  "actuarial",
  "insurance_distribution",
  "banking_retail",
  "lending",
  "wealth_advisory",
  "credit_treasury",
  "real_estate",
  "ehs_safety",
  "sustainability_esg",
  "admin_office",
  // Healthcare
  "nursing",
  "nursing_lpn",
  "physicians",
  "advanced_practice",
  "dental_providers",
  "pre_hospital",
  "clinical_other",
  "allied_therapy",
  "allied_diagnostics",
  "medical_assisting",
  "patient_access",
  "allied_other",
  "behavioral_health",
  "healthcare_caregiving",
  "pharmacy",
  "healthcare_admin",
  "medical_affairs",
  "veterinarian",
  "veterinary_tech",
  "social_services",
  // Trades / facilities / science / education
  "skilled_trades",
  "construction_trades",
  "automotive_service",
  "facilities_janitorial",
  "physical_security",
  "life_science_research",
  "chemistry_research",
  "lab_operations",
  "clinical_research",
  "bioprocess",
  "science_other",
  "education_training",
  // High-volume hourly
  "retail_store",
  "warehouse_logistics",
  "transportation",
  "hospitality_food",
  // Fallback
  "unknown",
] as const;

export type RoleFamily = (typeof ROLE_FAMILIES)[number];

/**
 * Human rejection sentinel stored on job rows. Not a picker family.
 * Discovery searches and the unknown scan both omit it.
 */
export const NON_ROLE_FAMILY = "non_role";

export const ROLE_TRACKS = ["ic", "manager", "executive", "unknown"] as const;
export type RoleTrack = (typeof ROLE_TRACKS)[number];

export const ROLE_FAMILY_SET: ReadonlySet<string> = new Set(ROLE_FAMILIES);

/** Retired family IDs that still appear on persisted watches / rows. */
export const ROLE_FAMILY_LEGACY_EXPANSION: Readonly<
  Record<string, readonly RoleFamily[]>
> = {
  data_science_ml: ["data_science", "ml_engineering", "mlops"],
  sales: ["sales_ae", "sales_development", "account_management", "sales_retail"],
  marketing: [
    "demand_generation",
    "product_marketing",
    "brand_marketing",
    "marketing_general",
  ],
  revops_bizops: ["revops", "marketing_operations", "bizops"],
  finance_accounting: ["finance", "accounting", "tax"],
  hr_people: [
    "talent_acquisition",
    "hr_business_partner",
    "people_operations",
    "hr_operations",
    "total_rewards",
  ],
  legal_compliance: ["legal", "legal_ops", "compliance"],
  operations_supply_chain: ["operations", "supply_chain", "procurement"],
  insurance: [
    "insurance_underwriting",
    "insurance_claims",
    "actuarial",
    "insurance_distribution",
  ],
  banking_lending: [
    "banking_retail",
    "lending",
    "wealth_advisory",
    "credit_treasury",
  ],
  clinical_providers: [
    "physicians",
    "advanced_practice",
    "dental_providers",
    "pre_hospital",
    "clinical_other",
  ],
  allied_health: [
    "allied_therapy",
    "allied_diagnostics",
    "medical_assisting",
    "patient_access",
    "allied_other",
  ],
  science_rd: [
    "life_science_research",
    "chemistry_research",
    "lab_operations",
    "clinical_research",
    "bioprocess",
    "science_other",
    "bioinformatics",
  ],
  architecture_interior_design: ["architecture", "interior_design"],
  veterinary: ["veterinarian", "veterinary_tech"],
};

/** Tracks offered in product pickers — omit the classifier fallback. */
export const ROLE_TRACK_PICKER_VALUES = ["ic", "manager", "executive"] as const;

const ROLE_FAMILY_DISPLAY_OVERRIDES: Record<string, string> = {
  devops_sre: "Devops SRE",
  qa_test_engineering: "QA Test Engineering",
  it_support_admin: "IT Support Admin",
  it_systems_admin: "IT Systems Admin",
  security_grc: "Security GRC",
  gxp_quality: "GxP Quality",
  total_rewards: "Total Rewards",
  implementation_services: "Implementation Services",
  sustainability_esg: "Sustainability/ESG",
  petroleum_engineering: "Petroleum Engineering",
  business_development: "Partnerships / BD",
  design_ux: "Design/UX",
  design_graphic: "Design Graphic",
  project_program_mgmt: "Project/Program Mgmt",
  technical_program_mgmt: "Technical Program Mgmt",
  gtm_engineering: "GTM Engineering",
  sales_ae: "Sales AE",
  sales_development: "Sales Development",
  account_management: "Account Management",
  sales_retail: "Sales Retail",
  marketing_general: "Marketing General",
  marketing_operations: "Marketing Operations",
  hr_business_partner: "HR Business Partner",
  hr_operations: "HR Operations",
  ehs_safety: "EHS Safety",
  nursing_lpn: "Nursing LPN",
  ml_engineering: "ML Engineering",
  mlops: "MLOps",
  credit_treasury: "Credit/Treasury",
};

export function roleFamilyDisplayLabel(family: string): string {
  const key = String(family || "").trim().toLowerCase();
  if (ROLE_FAMILY_DISPLAY_OVERRIDES[key]) return ROLE_FAMILY_DISPLAY_OVERRIDES[key];
  return key
    .replace(/_/g, " ")
    .split(" ")
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(" ");
}

export function roleTrackDisplayLabel(track: string): string {
  const key = String(track || "").trim().toLowerCase();
  if (key === "ic") return "IC";
  if (key === "manager") return "Manager";
  if (key === "executive") return "Executive";
  return roleFamilyDisplayLabel(key);
}

/** Full software family set; mobile/embedded remain opt-in specialties. */
export const SOFTWARE_ROLE_FAMILIES = [
  "software_general",
  "software_backend",
  "software_frontend",
  "software_mobile",
  "software_embedded",
] as const satisfies readonly RoleFamily[];
export type SoftwareRoleFamily = (typeof SOFTWARE_ROLE_FAMILIES)[number];

/** Families expanded from a broad "Software Engineer" watch. FDE is its own desk. */
export const SOFTWARE_GENERAL_UMBRELLA_FAMILIES = [
  "software_general",
  "software_backend",
  "software_frontend",
] as const satisfies readonly RoleFamily[];

/**
 * Expand persisted watch families: retired IDs → successors, plus the
 * software_general umbrella (backend/frontend only).
 */
/** Expand retired IDs only — do not add the software_general umbrella. */
export function expandLegacyRoleFamiliesOnly(families: Iterable<string>): RoleFamily[] {
  const out = new Set<RoleFamily>();
  for (const raw of families) {
    const key = String(raw || "").trim();
    if (!key || key === "unknown") continue;
    const successors = ROLE_FAMILY_LEGACY_EXPANSION[key];
    if (successors) {
      for (const family of successors) out.add(family);
      continue;
    }
    if (ROLE_FAMILY_SET.has(key)) out.add(key as RoleFamily);
  }
  return Array.from(out);
}

export function expandWatchRoleFamilies(families: Iterable<string>): RoleFamily[] {
  const out = new Set<RoleFamily>();
  for (const raw of families) {
    const key = String(raw || "").trim();
    if (!key || key === "unknown") continue;
    const successors = ROLE_FAMILY_LEGACY_EXPANSION[key];
    if (successors) {
      for (const family of successors) out.add(family);
      continue;
    }
    if (ROLE_FAMILY_SET.has(key)) out.add(key as RoleFamily);
  }
  if (out.has("software_general")) {
    for (const family of SOFTWARE_GENERAL_UMBRELLA_FAMILIES) out.add(family);
  }
  return Array.from(out);
}

/** True for current families or retired IDs that still appear on watches / cubes. */
export function isKnownRoleFamilyQuery(family: string): boolean {
  const key = String(family || "").trim();
  if (!key || key === "unknown") return false;
  return ROLE_FAMILY_SET.has(key) || Boolean(ROLE_FAMILY_LEGACY_EXPANSION[key]);
}

/**
 * Warehouse / cube lookup set: the requested ID, its successors, and the
 * retired parent that used to own it (so pre-split metrics still match).
 */
export function roleFamilyQuerySet(family: string): Set<string> {
  const key = String(family || "").trim();
  const out = new Set<string>();
  if (!key || key === "unknown") return out;
  out.add(key);
  for (const successor of expandWatchRoleFamilies([key])) out.add(successor);
  for (const [legacy, successors] of Object.entries(ROLE_FAMILY_LEGACY_EXPANSION)) {
    if ((successors as readonly string[]).includes(key)) out.add(legacy);
  }
  return out;
}

/**
 * Families shown on Job Filters / monitor pickers and used to speed
 * Charlotte-relevant taxonomy backfills. Includes trades desks; excludes
 * high-volume hourly plus `unknown`.
 */
export const CORE_ROLE_FAMILIES = [
  "software_general",
  "software_backend",
  "software_frontend",
  "software_mobile",
  "software_embedded",
  "devops_sre",
  "platform_infrastructure",
  "security_engineering",
  "security_grc",
  "qa_test_engineering",
  "bioinformatics",
  "data_science",
  "ml_engineering",
  "mlops",
  "data_engineering",
  "data_analytics",
  "business_analyst",
  "quant_research",
  "blockchain_web3",
  "network_systems_eng",
  "sales_engineering",
  "forward_deployed_eng",
  "solutions_architecture",
  "it_support_admin",
  "it_systems_admin",
  "technical_support",
  "mechanical_engineering",
  "petroleum_engineering",
  "electrical_engineering",
  "chemical_engineering",
  "controls_automation",
  "civil_structural_eng",
  "architecture",
  "interior_design",
  "manufacturing_process_eng",
  "quality_manufacturing_eng",
  "gxp_quality",
  "regulatory_affairs",
  "field_service_eng",
  "plant_manufacturing_ops",
  "product_management",
  "design_ux",
  "design_graphic",
  "project_program_mgmt",
  "technical_program_mgmt",
  "project_coordination",
  "digital_transformation",
  "technical_writing",
  "content_communications",
  "gtm_engineering",
  "sales_ae",
  "sales_development",
  "account_management",
  "sales_retail",
  "business_development",
  "customer_success",
  "implementation_services",
  "customer_support",
  "demand_generation",
  "product_marketing",
  "brand_marketing",
  "marketing_general",
  "revops",
  "marketing_operations",
  "bizops",
  "finance",
  "accounting",
  "tax",
  "accounting_operations",
  "staffing_agency_recruiter",
  "talent_acquisition",
  "hr_business_partner",
  "people_operations",
  "hr_operations",
  "total_rewards",
  "legal",
  "legal_ops",
  "compliance",
  "operations",
  "supply_chain",
  "procurement",
  "insurance_underwriting",
  "insurance_claims",
  "actuarial",
  "insurance_distribution",
  "banking_retail",
  "lending",
  "wealth_advisory",
  "credit_treasury",
  "real_estate",
  "ehs_safety",
  "sustainability_esg",
  "admin_office",
  "nursing",
  "nursing_lpn",
  "physicians",
  "advanced_practice",
  "dental_providers",
  "pre_hospital",
  "clinical_other",
  "allied_therapy",
  "allied_diagnostics",
  "medical_assisting",
  "patient_access",
  "allied_other",
  "behavioral_health",
  "healthcare_caregiving",
  "pharmacy",
  "healthcare_admin",
  "medical_affairs",
  "veterinarian",
  "veterinary_tech",
  "social_services",
  "life_science_research",
  "chemistry_research",
  "lab_operations",
  "clinical_research",
  "bioprocess",
  "science_other",
  "skilled_trades",
  "construction_trades",
  "automotive_service",
  "facilities_janitorial",
  "physical_security",
] as const;

export type CoreRoleFamily = (typeof CORE_ROLE_FAMILIES)[number];

export const CORE_ROLE_FAMILY_SET: ReadonlySet<string> = new Set(CORE_ROLE_FAMILIES);

/**
 * Talent-market desks: related families that share hiring managers / sequences.
 * Job Filters renders one labeled pill row per cluster. Mixed-desk specialty
 * picks should split into separate Jobs Signals (keep-together only within a
 * desk). GTM/corp is split here because it is many markets, not one.
 *
 * Software / Data / Infra is several desks: VP Eng ≠ Head of Data ≠ CISO ≠
 * IT Director ≠ Sales Eng manager. Distinct families inside a desk stay
 * independently selectable (finance vs accounting, petroleum vs mechanical).
 */
export const ROLE_FAMILY_DESK_CLUSTERS = [
  {
    id: "software_eng",
    label: "Software Engineering",
    families: [
      "software_general",
      "software_backend",
      "software_frontend",
      "software_mobile",
      "software_embedded",
      "qa_test_engineering",
      "blockchain_web3",
    ],
  },
  {
    id: "data_ml",
    label: "Data / ML",
    families: [
      "data_science",
      "ml_engineering",
      "mlops",
      "data_engineering",
      "data_analytics",
      "business_analyst",
      "quant_research",
    ],
  },
  {
    id: "security",
    label: "Security",
    families: ["security_engineering", "security_grc"],
  },
  {
    id: "infra_platform",
    label: "Infra / Platform",
    families: ["devops_sre", "platform_infrastructure", "network_systems_eng"],
  },
  {
    id: "it_support",
    label: "IT / Support",
    families: ["it_support_admin", "it_systems_admin", "technical_support"],
  },
  {
    id: "solutions_gtm_eng",
    label: "Solutions / GTM Eng",
    families: [
      "sales_engineering",
      "forward_deployed_eng",
      "solutions_architecture",
      "gtm_engineering",
    ],
  },
  {
    id: "plant_engineering",
    label: "Plant / Engineering",
    families: [
      "mechanical_engineering",
      "petroleum_engineering",
      "electrical_engineering",
      "chemical_engineering",
      "controls_automation",
      "manufacturing_process_eng",
      "quality_manufacturing_eng",
      "field_service_eng",
      "plant_manufacturing_ops",
    ],
  },
  {
    id: "architecture",
    label: "Architecture / Interiors",
    families: ["civil_structural_eng", "architecture", "interior_design"],
  },
  {
    id: "product_design",
    label: "Product / Design / Delivery",
    families: [
      "product_management",
      "design_ux",
      "design_graphic",
      "project_program_mgmt",
      "technical_program_mgmt",
      "project_coordination",
      "digital_transformation",
      "technical_writing",
      "content_communications",
    ],
  },
  {
    id: "sales",
    label: "Sales / Customer",
    families: [
      "sales_ae",
      "sales_development",
      "account_management",
      "sales_retail",
      "business_development",
      "customer_success",
      "implementation_services",
      "customer_support",
    ],
  },
  {
    id: "marketing",
    label: "Marketing / RevOps",
    families: [
      "demand_generation",
      "product_marketing",
      "brand_marketing",
      "marketing_general",
      "revops",
      "marketing_operations",
      "bizops",
    ],
  },
  {
    id: "finance",
    label: "Finance / Accounting",
    families: ["finance", "accounting", "tax", "accounting_operations"],
  },
  {
    id: "people",
    label: "People / HR",
    families: [
      "staffing_agency_recruiter",
      "talent_acquisition",
      "hr_business_partner",
      "people_operations",
      "hr_operations",
      "total_rewards",
    ],
  },
  {
    id: "legal",
    label: "Legal / Compliance",
    families: ["legal", "legal_ops", "compliance"],
  },
  {
    id: "operations",
    label: "Operations / Supply Chain",
    families: [
      "operations",
      "supply_chain",
      "procurement",
      "ehs_safety",
      "sustainability_esg",
      "admin_office",
      "real_estate",
    ],
  },
  {
    id: "insurance",
    label: "Insurance",
    families: [
      "insurance_underwriting",
      "insurance_claims",
      "actuarial",
      "insurance_distribution",
    ],
  },
  {
    id: "banking",
    label: "Banking / Lending",
    families: ["banking_retail", "lending", "wealth_advisory", "credit_treasury"],
  },
  {
    id: "healthcare",
    label: "Healthcare",
    families: [
      "nursing",
      "nursing_lpn",
      "physicians",
      "advanced_practice",
      "dental_providers",
      "pre_hospital",
      "clinical_other",
      "allied_therapy",
      "allied_diagnostics",
      "medical_assisting",
      "patient_access",
      "allied_other",
      "behavioral_health",
      "healthcare_caregiving",
      "pharmacy",
      "healthcare_admin",
      "veterinarian",
      "veterinary_tech",
      "social_services",
    ],
  },
  {
    id: "science",
    label: "Science / R&D",
    families: [
      "life_science_research",
      "chemistry_research",
      "lab_operations",
      "clinical_research",
      "bioprocess",
      "bioinformatics",
      "gxp_quality",
      "regulatory_affairs",
      "medical_affairs",
      "science_other",
    ],
  },
  {
    id: "trades",
    label: "Trades / Facilities",
    families: [
      "skilled_trades",
      "construction_trades",
      "automotive_service",
      "facilities_janitorial",
      "physical_security",
    ],
  },
  {
    id: "education",
    label: "Education",
    families: ["education_training"],
  },
  {
    id: "hourly",
    label: "Hourly",
    families: ["retail_store", "warehouse_logistics", "transportation", "hospitality_food"],
  },
] as const satisfies ReadonlyArray<{
  id: string;
  label: string;
  families: readonly RoleFamily[];
}>;

export type RoleFamilyDeskCluster = (typeof ROLE_FAMILY_DESK_CLUSTERS)[number];
export type RoleFamilyDeskClusterId = RoleFamilyDeskCluster["id"];

const DESK_CLUSTER_BY_FAMILY: ReadonlyMap<string, RoleFamilyDeskCluster> = (() => {
  const out = new Map<string, RoleFamilyDeskCluster>();
  for (const cluster of ROLE_FAMILY_DESK_CLUSTERS) {
    for (const family of cluster.families) {
      out.set(family, cluster);
    }
  }
  return out;
})();

export function deskClusterForRoleFamily(family: string): RoleFamilyDeskCluster | null {
  const key = String(family || "").trim();
  if (!key || key === "unknown") return null;
  const direct = DESK_CLUSTER_BY_FAMILY.get(key);
  if (direct) return direct;
  for (const expanded of expandLegacyRoleFamiliesOnly([key])) {
    const cluster = DESK_CLUSTER_BY_FAMILY.get(expanded);
    if (cluster) return cluster;
  }
  return null;
}

export function coreFamiliesInDeskCluster(
  cluster: Pick<RoleFamilyDeskCluster, "families">
): RoleFamily[] {
  return cluster.families.filter((family) => CORE_ROLE_FAMILY_SET.has(family));
}

/**
 * Distinct desks represented by a specialty selection, in picker order.
 * Legacy umbrella IDs expand first (e.g. hr_people → People / HR).
 */
export function partitionRoleFamiliesByDesk(families: Iterable<string>): RoleFamilyDeskCluster[] {
  const resolved = new Set(expandLegacyRoleFamiliesOnly(families));
  const out: RoleFamilyDeskCluster[] = [];
  for (const cluster of ROLE_FAMILY_DESK_CLUSTERS) {
    if (cluster.families.some((family) => resolved.has(family))) out.push(cluster);
  }
  return out;
}

export function shouldSplitRoleFamilySelection(families: Iterable<string>): boolean {
  return partitionRoleFamiliesByDesk(families).length > 1;
}

/**
 * Loose title prefilter before classify when `--relevant` backfill runs.
 * Broad on purpose — classifier still decides the family; misses only skip work.
 */
export const CORE_ROLE_TITLE_RE =
  /\b(software|engineer|developer|swe|member of (the )?technical staff|mts|staff engineer|principal engineer|distinguished engineer|devops|sre|platform|infrastructure|cloud|security|appsec|cyber|qa|sdet|test engineer|data scien|machine learning|ml |ai |mlops|genai|generative ai|analytics|etl|quant|blockchain|solidity|web3|smart contract|network|systems eng|sales eng|solutions eng|pre-?sales|forward deployed|gtm engineer|go[-\s]?to[-\s]?market engineer|gtm specialist|go[-\s]?to[-\s]?market specialist|architect|architectural|interior design|landscape architect|project architect|project designer|help ?desk|desktop support|it support|sysadmin|systems administrator|technical support|mechanical|electrical|chemical engineer|controls eng|robotics engineer|plc |scada|civil|structural|manufacturing|process eng|industrial eng|quality eng|validation engineer|csv engineer|cqv|gxp|gmp quality|petroleum|reservoir|drilling|completion|wells? engineer|regulatory affairs|regulatory specialist|regulatory manager|field (service )?eng|plant manager|production manager|production supervisor|product manager|product owner|ux |ui designer|graphic design|project manager|program manager|project coordinator|program coordinator|technical program|scrum|digital transformation|industry 4\.0|smart manufacturing|technical writer|copywriter|content writer|editor\b|account executive|\bae\b|\bsdr\b|\bbdr\b|sales rep|sales consultant|territory|account manager|business development|partnerships|customer success|customer service|customer support|patient service|implementation consultant|professional services|marketing|demand gen|product marketing|brand manager|\bseo\b|revops|sales ops|bizops|accountant|controller|fp&a|fpa|sec reporting|technical accounting|internal audit|accounting manager|finance manager|tax preparer|tax manager|\bcfo\b|treasury|accounts payable|accounts receivable|bookkeeper|bookkeeping|collections specialist|ap specialist|ar specialist|payroll clerk|payroll manager|billing clerk|compensation|benefits manager|total rewards|staffing recruiter|agency recruiter|staffing agency|recruitment consultant|recruiting consultant|rpo recruiter|recruiter|talent acquisition|hrbp|people ops|hr coordinator|counsel|attorney|paralegal|legal assistant|compliance|operations manager|supply chain|procurement|\bbuyer\b|dispatcher|underwriter|claims|actuary|loan officer|teller|relationship banker|banking associate|financial advisor|credit analyst|treasury analyst|branch manager|property manager|leasing|community manager|ehs|hse|safety manager|safety coordinator|sustainability|\besg\b|grc|soc analyst|\biam\b|infosec|security analyst|admin assistant|executive assistant|office assistant|office coordinator|administrative coordinator|receptionist|office manager|\brn\b|\blpn\b|\blvn\b|nurse|physician|psychiatrist|dentist|\bnp\b|advanced practice|chiropractor|paramedic|psychotherapist|medical assistant|pharmacy|hygienist|speech therapist|x-ray|slp|mri|ct tech|physical therapist|occupational therapist|rbt|bcba|behavior|mental health therapist|lmft|caregiver|\bcna\b|\bdsp\b|nurse aide|home care aide|personal care|pharmacist|veterinarian|veterinary|vet tech|\bdvm\b|medical billing|medical coding|practice manager|clinic manager|utilization review|medical affairs|medical science liaison|\bmsl\b|bioinformatics|computational biolog|social worker|case manager|fp&a|sourcing|continuous improvement|controls eng|bioprocess|cell culture|upstream|downstream|research associate|research scientist|clinical research|chemist|biologist|lab tech|construction|carpenter|electrician|plumber|welder|hvac|machinist|laborer|foreman|estimator|equipment operator|security officer|security guard|loss prevention|janitor|custodian|housekeeper|auto body|diesel tech|service advisor)\b/i;

export function titleLooksLikeCoreRole(title: string): boolean {
  return CORE_ROLE_TITLE_RE.test(title || "");
}
