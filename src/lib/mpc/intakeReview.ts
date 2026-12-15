/**
 * Add candidate → review: a new candidate's profile is built first and matching waits until
 * the recruiter checks it and presses Start matching. The hold lives in `profile_json`.
 */

const REVIEW_PENDING_KEY = "intake_review_pending_since";

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

/** When the hold started, or "" when matching isn't waiting on review. */
export function mpcReviewPendingSince(profileJson: unknown): string {
  const value = asRecord(profileJson)[REVIEW_PENDING_KEY];
  return typeof value === "string" ? value : "";
}

export function isMpcReviewPending(profileJson: unknown): boolean {
  return Boolean(mpcReviewPendingSince(profileJson));
}

export function withMpcReviewPending(profileJson: unknown, at: Date): Record<string, unknown> {
  return { ...asRecord(profileJson), [REVIEW_PENDING_KEY]: at.toISOString() };
}

export function withoutMpcReviewPending(profileJson: unknown): Record<string, unknown> {
  const next = { ...asRecord(profileJson) };
  delete next[REVIEW_PENDING_KEY];
  return next;
}

/**
 * Held for review and the profile hasn't been built from what was just imported: there is no
 * profile yet, or the one stored was built before this hold began (a re-import of someone
 * already in Candidates, whose new notes would otherwise never be read).
 */
export function mpcProfileBuildPending(profileJson: unknown): boolean {
  const since = mpcReviewPendingSince(profileJson);
  if (!since) return false;
  const profile = asRecord(asRecord(profileJson).candidate_profile);
  if (!Object.keys(profile).length) return true;
  const builtAt = Date.parse(String(profile.built_at || ""));
  const heldAt = Date.parse(since);
  if (!Number.isFinite(heldAt)) return false;
  return !Number.isFinite(builtAt) || builtAt < heldAt;
}
