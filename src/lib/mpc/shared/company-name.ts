/** Company-name normalizing for MpcBrain, from RecruitchaGTMSaaS lib/intelligence/companyIdentity.ts. */
import { scrubCompanyNameArtifacts } from "@/lib/mpc/shared/company-name-scrub";

function stringValue(value: unknown): string {
  return typeof value === "string" ? value.trim() : value == null ? "" : String(value).trim();
}

/** Lowercase, punctuation out, legal suffixes (Inc, LLC…) dropped. */
export function normalizeCompanyName(value: unknown): string {
  return scrubCompanyNameArtifacts(stringValue(value))
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s&]/gu, " ")
    .replace(/\b(inc|llc|ltd|corp|corporation|co|company|plc|gmbh)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
}
