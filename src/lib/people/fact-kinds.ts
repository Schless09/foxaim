/** Relationship memory fact kinds (lib/people/memory), shared with the browser. */
export const FACT_KINDS = ["job_search", "timing", "preference", "constraint", "career_goal", "relationship", "other"] as const;
export type FactKind = (typeof FACT_KINDS)[number];
export const FACT_KIND_LABEL: Record<FactKind, string> = {
  job_search: "Job search",
  timing: "Timing",
  preference: "Preference",
  constraint: "Constraint",
  career_goal: "Career goal",
  relationship: "Relationship",
  other: "Other",
};
