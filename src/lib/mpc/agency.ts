/**
 * Staffing and recruiting firms post their clients' roles; those jobs are never a candidate
 * match. A slim port of RecruitchaGTMSaaS lib/charlotte/agency-filter.ts: industry tags and
 * firm names only.
 */

const STAFFING_INDUSTRIES = [
  "HR & Staffing",
  "Staffing and Recruiting",
  "IT Services and IT Consulting",
  "Outsourcing/Offshoring",
  "Outsourcing & Offshoring",
  "Outsourcing and Offshoring Consulting",
];

function normalizeIndustry(industry: string): string {
  return industry.trim().toLowerCase().replace(/&/g, "and").replace(/[/,]/g, " ").replace(/\s+/g, " ").trim();
}

const STAFFING_SET = new Set(STAFFING_INDUSTRIES.map(normalizeIndustry));

export function isStaffingIndustry(industry: string): boolean {
  const normalized = normalizeIndustry(industry);
  if (!normalized) return false;
  if (STAFFING_SET.has(normalized)) return true;
  return /\boutsourc/.test(normalized) && /\boffshor/.test(normalized);
}

const STAFFING_NAME_RE =
  /\b(recruiting|recruitment|staffing|executive search|talent partners|talent solutions|talent group|talent agency|talent firm|search firm|search group|headhunters?|hr consulting|hr consultancy|hr solutions|hr services|hr partners|workforce solutions|manpower|outsourcing|offshoring|bpo)\b/i;
const TALENT_BRAND_RE = /\b(?:(?:&|and)\s+co\.?\s+)?talent\s*$/i;
const KNOWN_STAFFING = ["robert half", "teksystems", "randstad", "adecco", "kforce", "insight global", "aerotek", "cybercoders", "jobot", "hays", "michael page", "motion recruitment", "dice"];

export function isLikelyStaffingCompanyName(name: string | null | undefined): boolean {
  const value = String(name || "").trim();
  if (!value) return false;
  if (STAFFING_NAME_RE.test(value) || TALENT_BRAND_RE.test(value)) return true;
  const normalized = value.toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
  return KNOWN_STAFFING.some((firm) => normalized === firm || normalized.startsWith(`${firm} `));
}
