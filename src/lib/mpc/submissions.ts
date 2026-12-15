/**
 * Submissions (the candidate was put forward to a company) and recruiter feedback on
 * opportunities, keyed by candidate x opportunity. From RecruitchaGTMSaaS lib/mpc/submissions.ts;
 * the parts that build opportunity rows come with the opportunities board.
 */

export const MPC_SUBMISSION_STATUSES = ["submitted", "interviewing", "offer", "placed", "rejected", "withdrawn"] as const;
export type MpcSubmissionStatus = (typeof MPC_SUBMISSION_STATUSES)[number];

export const MPC_SUBMISSION_STATUS_LABELS: Record<MpcSubmissionStatus, string> = {
  submitted: "Submitted",
  interviewing: "Interviewing",
  offer: "Offer",
  placed: "Placed",
  rejected: "Rejected",
  withdrawn: "Withdrawn",
};

export type MpcSubmission = {
  status: MpcSubmissionStatus;
  submitted_at: string;
  /** How many times the candidate has been put forward to this company. */
  submission_count: number;
  role_title: string;
  hiring_manager_name: string;
  company_name: string;
};

/** Live processes: don't pitch the same company again. Rejected / withdrawn can rematch. */
export const MPC_SUBMISSION_BLOCKS_REMATCH = new Set<MpcSubmissionStatus>([
  "submitted",
  "interviewing",
  "offer",
  "placed",
]);

export const MPC_FEEDBACK_REASONS = [
  "wrong_role",
  "wrong_level",
  "wrong_company",
  "wrong_location",
  "staffing",
  "other",
] as const;
export type MpcFeedbackReason = (typeof MPC_FEEDBACK_REASONS)[number];

export const MPC_FEEDBACK_REASON_LABELS: Record<MpcFeedbackReason, string> = {
  wrong_role: "Wrong kind of role",
  wrong_level: "Wrong level",
  wrong_company: "Wrong kind of company",
  wrong_location: "Wrong location",
  staffing: "Company is staffing",
  other: "Something else",
};

export type MpcFeedbackVerdict = "good" | "bad";

export type MpcOpportunityFeedback = {
  verdict: MpcFeedbackVerdict;
  reason: MpcFeedbackReason | "";
  /** As saved; lets a company marked staffing stay under Not a fit once matching drops it. */
  company_name?: string;
  /** Company keys (domain, else `jobo:<warehouse id>`) the feedback was given on. */
  company_keys?: string[];
};

export function normalizeMpcSubmissionStatus(value: unknown): MpcSubmissionStatus | null {
  const status = String(value || "").trim().toLowerCase();
  return (MPC_SUBMISSION_STATUSES as readonly string[]).includes(status) ? (status as MpcSubmissionStatus) : null;
}

export function normalizeMpcFeedbackVerdict(value: unknown): MpcFeedbackVerdict | null {
  const verdict = String(value || "").trim().toLowerCase();
  return verdict === "good" || verdict === "bad" ? verdict : null;
}

export function normalizeMpcFeedbackReason(value: unknown): MpcFeedbackReason | "" {
  const reason = String(value || "").trim().toLowerCase();
  return (MPC_FEEDBACK_REASONS as readonly string[]).includes(reason) ? (reason as MpcFeedbackReason) : "";
}

function companyNameFromSubmissionKey(key: string): string {
  return key.startsWith("company:") ? key.slice("company:".length) : key;
}

/** Company names the matcher should drop so we don't pitch a live submission again. */
export function mpcSubmittedCompanyNames(submissions: Map<string, MpcSubmission>): string[] {
  const names: string[] = [];
  for (const [key, submission] of submissions) {
    if (!MPC_SUBMISSION_BLOCKS_REMATCH.has(submission.status)) continue;
    const name = submission.company_name || companyNameFromSubmissionKey(key);
    if (name) names.push(name);
  }
  return names;
}
