/**
 * Default soft-reject replies (pure), the same wording Wilbur used. A
 * workspace can replace them with its own template (Templates, "Use as: Soft
 * reject"). No em dashes, on purpose.
 */
import type { CampaignAudience } from "@/lib/campaigns/audience";

export const SOFT_REJECT_DEFAULT: Record<CampaignAudience, string> = {
  recruiting: "{{first_name}}, sorry I misread your profile. This role might not be the best fit for your background, but let's keep in touch for future opportunities.",
  business_development: "{{first_name}}, sorry I misread the situation. This probably is not the right fit right now, but let's keep in touch.",
};

/** First name for a greeting: the first word of a real name, else "there". */
export function greetingName(name: string | null | undefined): string {
  const first = String(name ?? "").trim().split(/\s+/)[0] ?? "";
  if (!first || first.includes("@") || /[0-9_]/.test(first)) return "there";
  return first.charAt(0).toUpperCase() + first.slice(1);
}
