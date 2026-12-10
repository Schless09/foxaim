/**
 * RecruiterBrain's plays on a reply (pure; shared by the server and the Unibox).
 * See notes/recruiter-brain.md.
 *
 * Respond now: pitch | check_in | referral_ask | none (no reply).
 * Future action: pitch | check_in | referral_ask after N days, or nothing.
 */
export const REPLY_PLAYS = ["pitch", "check_in", "referral_ask", "none"] as const;
export type ReplyPlay = (typeof REPLY_PLAYS)[number];
export const NEXT_PLAYS = ["pitch", "check_in", "referral_ask", "none"] as const;
export type NextPlay = Exclude<(typeof NEXT_PLAYS)[number], "none">;

export const REPLY_PLAY_LABEL: Record<ReplyPlay, string> = { pitch: "Pitch", check_in: "Check in", referral_ask: "Ask for referrals", none: "No reply" };
