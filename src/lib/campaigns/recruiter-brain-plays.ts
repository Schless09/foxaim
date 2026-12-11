/**
 * RecruiterBrain's plays on a reply (pure; shared by the server and the Unibox).
 * See notes/recruiter-brain.md.
 *
 * Respond now: pitch | check_in | referral_ask | reengage | qualify | none (no reply).
 * Future action: pitch | check_in | referral_ask | reengage | qualify after N days, or nothing.
 * Re-engaging is for a relationship that went quiet: as a now play only when a
 * planned follow-up fires, never as the answer to a reply they just sent.
 */
export const REPLY_PLAYS = ["pitch", "check_in", "referral_ask", "reengage", "qualify", "none"] as const;
export type ReplyPlay = (typeof REPLY_PLAYS)[number];
export const NEXT_PLAYS = ["pitch", "check_in", "referral_ask", "reengage", "qualify", "none"] as const;
export type NextPlay = Exclude<(typeof NEXT_PLAYS)[number], "none">;

export const REPLY_PLAY_LABEL: Record<ReplyPlay, string> = { pitch: "Pitch", check_in: "Check in", referral_ask: "Ask for referrals", reengage: "Re-engage", qualify: "Qualify (ask first)", none: "No reply" };
