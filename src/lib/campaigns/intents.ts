/**
 * Reply intents and how campaigns route them (pure; shared by UI, actions and sync).
 *
 * Each reply is classified once (lib/ai/reply-classifier.ts). A campaign maps
 * intents to routes in `reply_routes`; an intent without a route uses the
 * channel's reply trigger (on_linkedin_reply / on_email_reply).
 *
 * Fixed safety rules, whatever the campaign says:
 *   - unsubscribe always stops every campaign and marks the prospect do-not-contact
 *   - a reply while reply/intent follow-ups run stops them (except an auto-reply)
 */
import { decideReply, isBranch, type CampaignTriggers, type ReplyChannel, type ReplyRule, type StepTrack, type TriggerTrack } from "./triggers";

export const REPLY_INTENTS = ["interested", "question", "not_now", "referral", "not_interested", "out_of_office", "unsubscribe", "other"] as const;
export type ReplyIntent = (typeof REPLY_INTENTS)[number];

/** Intents a campaign can attach its own follow-up steps to. */
export const ROUTABLE_INTENTS = ["interested", "question", "not_now", "referral", "not_interested"] as const;
export type RoutableIntent = (typeof ROUTABLE_INTENTS)[number];
export type IntentTrack = `intent_${RoutableIntent}`;
export const INTENT_TRACKS: readonly IntentTrack[] = ROUTABLE_INTENTS.map((i) => `intent_${i}` as IntentTrack);
export const intentTrack = (i: RoutableIntent): IntentTrack => `intent_${i}`;

export type IntentRoute = "channel" | "stop" | "continue" | "branch" | "snooze";
export type ReplyRoutes = Partial<Record<ReplyIntent, IntentRoute>>;

export const INTENT_LABEL: Record<ReplyIntent, string> = {
  interested: "Interested",
  question: "Has a question",
  not_now: "Not now",
  referral: "Referred someone",
  not_interested: "Not interested",
  out_of_office: "Out of office",
  unsubscribe: "Unsubscribe",
  other: "Other",
};
export const INTENT_HELP: Record<ReplyIntent, string> = {
  interested: "Wants to talk, asks for a call or a demo, or says yes.",
  question: "Asks for details (pricing, how it works) without committing.",
  not_now: "Timing is wrong: busy, next quarter, reach out later.",
  referral: "Points you to someone else, or offers to share people who might fit.",
  not_interested: "A clear no.",
  out_of_office: "An automatic away or vacation reply.",
  unsubscribe: "Asks you to stop contacting them. Always stops every campaign and marks them do not contact.",
  other: "Anything else. Uses the LinkedIn / email reply rule.",
};
export const INTENT_TONE: Record<ReplyIntent, "green" | "blue" | "amber" | "violet" | "gray" | "red"> = {
  interested: "green",
  question: "blue",
  not_now: "amber",
  referral: "violet",
  not_interested: "gray",
  out_of_office: "gray",
  unsubscribe: "red",
  other: "gray",
};

export const ROUTE_OPTIONS: Record<ReplyIntent, { value: IntentRoute; label: string }[]> = {
  interested: [
    { value: "channel", label: "Use the reply rule above" },
    { value: "stop", label: "Stop the sequence" },
    { value: "continue", label: "Keep the sequence going" },
    { value: "branch", label: "Stop and run these steps" },
  ],
  question: [
    { value: "channel", label: "Use the reply rule above" },
    { value: "stop", label: "Stop the sequence" },
    { value: "continue", label: "Keep the sequence going" },
    { value: "branch", label: "Stop and run these steps" },
  ],
  not_now: [
    { value: "channel", label: "Use the reply rule above" },
    { value: "stop", label: "Stop the sequence" },
    { value: "branch", label: "Stop and run these steps later" },
  ],
  referral: [
    { value: "channel", label: "Use the reply rule above" },
    { value: "stop", label: "Stop the sequence" },
    { value: "continue", label: "Keep the sequence going" },
    { value: "branch", label: "Stop and run these steps" },
  ],
  not_interested: [
    { value: "channel", label: "Use the reply rule above" },
    { value: "stop", label: "Stop the sequence" },
    { value: "branch", label: "Stop and run these steps" },
  ],
  out_of_office: [
    { value: "snooze", label: "Pause until they're back" },
    { value: "continue", label: "Ignore it, keep going" },
    { value: "channel", label: "Use the reply rule above" },
  ],
  unsubscribe: [{ value: "stop", label: "Stop everything (always)" }],
  other: [{ value: "channel", label: "Use the reply rule above" }],
};
export const DEFAULT_ROUTE: Record<ReplyIntent, IntentRoute> = {
  interested: "channel",
  question: "channel",
  not_now: "channel",
  referral: "channel",
  not_interested: "channel",
  out_of_office: "snooze",
  unsubscribe: "stop",
  other: "channel",
};

/** The route a campaign uses for an intent (invalid or missing values fall back to the default). */
export function routeFor(routes: ReplyRoutes | null | undefined, intent: ReplyIntent): IntentRoute {
  const r = routes?.[intent];
  return r && ROUTE_OPTIONS[intent].some((o) => o.value === r) ? r : DEFAULT_ROUTE[intent];
}

export const isIntentTrack = (t: string): t is IntentTrack => (INTENT_TRACKS as readonly string[]).includes(t);
export const isFollowUpTrack = (t: StepTrack | IntentTrack | string) => t === "linkedin_reply" || t === "email_reply" || isIntentTrack(t);
/** Days to pause for an out-of-office reply without a return date. */
export const SNOOZE_DEFAULT_DAYS = 7;

export type ReplyAction =
  | { kind: "stop" }
  | { kind: "record" }
  | { kind: "ignore" }
  | { kind: "snooze" }
  | { kind: "branch"; track: StepTrack | IntentTrack };

const OPEN = ["pending", "in_progress", "waiting_connection"];

/**
 * What one reply does to one enrollment, given its intent (null when the
 * reply wasn't classified) and the campaign's rules.
 */
export function resolveReplyAction(args: {
  channel: ReplyChannel;
  channelRule: ReplyRule;
  intent: ReplyIntent | null;
  routes: ReplyRoutes | null | undefined;
  track: string;
  status: string;
  /** Number of steps on a track. */
  stepCount: (track: StepTrack | IntentTrack) => number;
}): ReplyAction {
  const open = OPEN.includes(args.status);
  const channelTrack: StepTrack = args.channel === "linkedin" ? "linkedin_reply" : "email_reply";
  const viaChannel = (): ReplyAction => {
    const d = decideReply({ rule: args.channelRule, track: isFollowUpTrack(args.track) ? "linkedin_reply" : (args.track as StepTrack), status: args.status, followUpSteps: args.stepCount(channelTrack) });
    return d === "branch" ? { kind: "branch", track: channelTrack } : { kind: d };
  };
  if (!args.intent) return viaChannel();
  if (args.intent === "unsubscribe") return open ? { kind: "stop" } : { kind: "record" };

  const route = routeFor(args.routes, args.intent);
  if (args.intent === "out_of_office") {
    if (route === "snooze") return open ? { kind: "snooze" } : { kind: "ignore" };
    if (route === "continue") return { kind: "ignore" };
  }
  // A human reply while follow-ups run: stop, so automation never talks over a live conversation.
  if (isFollowUpTrack(args.track)) return open ? { kind: "stop" } : { kind: "record" };

  switch (route) {
    case "channel":
    case "snooze":
      return viaChannel();
    case "stop":
      return open ? { kind: "stop" } : { kind: "record" };
    case "continue":
      return { kind: "record" };
    case "branch": {
      const t = intentTrack(args.intent as RoutableIntent);
      if (args.stepCount(t) > 0) return { kind: "branch", track: t };
      return open ? { kind: "stop" } : { kind: "record" };
    }
  }
}

/**
 * When a branch's first step should run. "Not now" follow-ups start on the
 * date the prospect mentioned, when there is one in the future; otherwise
 * after the first step's wait.
 */
export function branchStart(args: { at: string; firstDelayMinutes: number; track: string; followUpOn?: string | null }): string {
  const after = Date.parse(args.at) + args.firstDelayMinutes * 60_000;
  if (args.track === "intent_not_now" && args.followUpOn) {
    const d = Date.parse(`${args.followUpOn}T09:00:00Z`);
    if (Number.isFinite(d) && d > Date.parse(args.at)) return new Date(d).toISOString();
  }
  return new Date(after).toISOString();
}

/** End of an out-of-office pause: the return date when known and sensible, else a week. */
export function snoozeUntil(at: string, followUpOn?: string | null): string {
  const base = Date.parse(at);
  if (followUpOn) {
    const d = Date.parse(`${followUpOn}T09:00:00Z`);
    if (Number.isFinite(d) && d > base && d - base < 90 * 86400_000) return new Date(d).toISOString();
  }
  return new Date(base + SNOOZE_DEFAULT_DAYS * 86400_000).toISOString();
}

/** Whether a non-main track's steps can ever run with these settings. */
export function isTrackActive(t: CampaignTriggers, track: StepTrack): boolean {
  if (track === "main") return true;
  if (isIntentTrack(track)) return routeFor(t.reply_routes as ReplyRoutes, track.slice("intent_".length) as ReplyIntent) === "branch";
  return isBranch(t, track as TriggerTrack);
}
