/**
 * Campaign triggers (pure, shared by the builder UI, server actions, the
 * scheduler/executor and the sync layer).
 *
 * The main sequence runs from the start. Four events can change course:
 *   accepted      the invitation was accepted        continue | branch
 *   not_accepted  no acceptance after N days          stop     | branch
 *   linkedin_reply / email_reply                      stop | continue | branch
 * "branch" ends the current steps and starts that trigger's own steps (its track).
 * A reply while reply follow-ups run always ends the sequence, so automation
 * never talks over a live conversation.
 */
import type { StepAction } from "@/lib/db/types";

export const STEP_TRACKS = ["main", "accepted", "not_accepted", "linkedin_reply", "email_reply"] as const;
export type StepTrack = (typeof STEP_TRACKS)[number];
export type TriggerTrack = Exclude<StepTrack, "main">;
export const TRIGGER_TRACKS: readonly TriggerTrack[] = ["accepted", "not_accepted", "linkedin_reply", "email_reply"];
export type ReplyChannel = "linkedin" | "email";
export type ReplyRule = "stop" | "continue" | "branch";

export type CampaignTriggers = {
  on_accept: "continue" | "branch";
  on_not_accepted: "stop" | "branch";
  invite_timeout_days: number;
  on_linkedin_reply: ReplyRule;
  on_email_reply: ReplyRule;
};

export const DEFAULT_TRIGGERS: CampaignTriggers = { on_accept: "continue", on_not_accepted: "stop", invite_timeout_days: 30, on_linkedin_reply: "stop", on_email_reply: "stop" };
export const TRIGGER_KEY: Record<TriggerTrack, Exclude<keyof CampaignTriggers, "invite_timeout_days">> = {
  accepted: "on_accept",
  not_accepted: "on_not_accepted",
  linkedin_reply: "on_linkedin_reply",
  email_reply: "on_email_reply",
};
export const TRIGGER_OPTIONS: Record<TriggerTrack, { value: string; label: string }[]> = {
  accepted: [
    { value: "continue", label: "Continue the sequence" },
    { value: "branch", label: "Run these steps instead" },
  ],
  not_accepted: [
    { value: "stop", label: "End the sequence" },
    { value: "branch", label: "Run these steps" },
  ],
  linkedin_reply: [
    { value: "stop", label: "Stop the sequence" },
    { value: "continue", label: "Keep the sequence going" },
    { value: "branch", label: "Stop and run these steps" },
  ],
  email_reply: [
    { value: "stop", label: "Stop the sequence" },
    { value: "continue", label: "Keep the sequence going" },
    { value: "branch", label: "Stop and run these steps" },
  ],
};
export const TRACK_LABEL: Record<StepTrack, string> = {
  main: "Sequence",
  accepted: "When they accept",
  not_accepted: "If not accepted",
  linkedin_reply: "After a LinkedIn reply",
  email_reply: "After an email reply",
};
export const CHANNEL_TRACK: Record<ReplyChannel, TriggerTrack> = { linkedin: "linkedin_reply", email: "email_reply" };
const REPLY_TRACKS: readonly StepTrack[] = ["linkedin_reply", "email_reply"];
const OPEN = ["pending", "in_progress", "waiting_connection"];
/** Campaigns with trigger steps stay open this long after the last prospect finishes, so late events still fire. */
export const TRIGGER_GRACE_DAYS = 14;

export const isBranch = (t: CampaignTriggers, track: TriggerTrack) => t[TRIGGER_KEY[track]] === "branch";
export const anyBranch = (t: CampaignTriggers) => TRIGGER_TRACKS.some((k) => isBranch(t, k));
export const trackOf = (s: { track?: string | null }): StepTrack => ((STEP_TRACKS as readonly string[]).includes(s.track ?? "") ? (s.track as StepTrack) : "main");
export const triggersOf = (c: Partial<CampaignTriggers> | null | undefined): CampaignTriggers => ({ ...DEFAULT_TRIGGERS, ...Object.fromEntries(Object.entries(c ?? {}).filter(([, v]) => v != null)) });

/** Steps of one track, in sequence order. */
export function stepsForTrack<T extends { track?: string | null; position?: number }>(steps: T[], track: StepTrack): T[] {
  const list = steps.filter((s) => trackOf(s) === track);
  return list.every((s) => typeof s.position === "number") ? [...list].sort((a, b) => a.position! - b.position!) : list;
}

/** Orders steps main first, then each trigger's steps, keeping order within each track. */
export function orderByTrack<T extends { track?: string | null }>(steps: T[]): T[] {
  return STEP_TRACKS.flatMap((t) => steps.filter((s) => trackOf(s) === t));
}

/**
 * Whether a step must wait while the invitation is pending.
 * LinkedIn messages always need a connection. Emails wait only on the main
 * track in "continue" mode (that's how "email them once they accept" works
 * without a trigger); elsewhere they go out regardless.
 */
export function waitsForConnection(action: StepAction, track: StepTrack, t: Pick<CampaignTriggers, "on_accept">): boolean {
  if (action === "message") return true;
  if (action === "email") return track === "main" && t.on_accept === "continue";
  return false;
}

export type Decision = "stop" | "record" | "branch";

/** What a reply does to one enrollment. */
export function decideReply(args: { rule: ReplyRule; track: StepTrack; status: string; followUpSteps: number }): Decision {
  const open = OPEN.includes(args.status);
  if (REPLY_TRACKS.includes(args.track)) return open ? "stop" : "record";
  if (args.rule === "branch" && args.followUpSteps > 0) return "branch";
  if (args.rule === "continue") return "record";
  return open ? "stop" : "record";
}

/**
 * What an acceptance does. "resume" = the existing behaviour (a prospect
 * waiting for the connection continues the main sequence). A late acceptance
 * after the "not accepted" path still starts the accepted steps.
 */
export function decideAccept(args: { rule: CampaignTriggers["on_accept"]; track: StepTrack; status: string; acceptedSteps: number }): "branch" | "resume" | "none" {
  const eligible = (args.track === "main" || args.track === "not_accepted") && (OPEN.includes(args.status) || args.status === "completed");
  if (args.rule === "branch" && args.acceptedSteps > 0 && eligible) return "branch";
  return args.status === "waiting_connection" ? "resume" : "none";
}

/** What the invitation timeout does. */
export function decideTimeout(args: { rule: CampaignTriggers["on_not_accepted"]; track: StepTrack; status: string; notAcceptedSteps: number }): "branch" | "stop" | "none" {
  if (args.track !== "main" || !OPEN.includes(args.status)) return "none";
  return args.rule === "branch" && args.notAcceptedSteps > 0 ? "branch" : "stop";
}

export function describeTriggers(t: CampaignTriggers): string[] {
  const out: string[] = [];
  out.push(t.on_accept === "branch" ? "On acceptance: run the “When they accept” steps" : "On acceptance: continue the sequence");
  out.push(t.on_not_accepted === "branch" ? `Not accepted in ${t.invite_timeout_days} days: run the “If not accepted” steps` : `Not accepted in ${t.invite_timeout_days} days: end`);
  const r = (x: ReplyRule, what: string) => `${what}: ${x === "stop" ? "stop" : x === "continue" ? "keep going" : "run follow-up steps"}`;
  out.push(r(t.on_linkedin_reply, "LinkedIn reply"), r(t.on_email_reply, "Email reply"));
  return out;
}
