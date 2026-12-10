"use client";
import { AtSign, Hourglass, MessageSquareReply, Sparkles, UserCheck } from "lucide-react";
import { Pill } from "@/components/status";
import { cn } from "@/lib/utils";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { SequenceBuilder } from "./sequence-builder";
import { TRIGGER_KEY, TRIGGER_OPTIONS, TRIGGER_TRACKS, type CampaignTriggers, type StepTrack, type TriggerTrack } from "@/lib/campaigns/triggers";
import { INTENT_HELP, INTENT_LABEL, INTENT_TONE, intentTrack, REPLY_INTENTS, ROUTABLE_INTENTS, ROUTE_OPTIONS, routeFor, type ReplyIntent, type ReplyRoutes, type RoutableIntent } from "@/lib/campaigns/intents";
import type { SequenceIssue, StepInput } from "@/lib/campaigns/sequence";
import type { Template } from "@/lib/db/types";
import type { ProspectVariables } from "@/lib/personalization";

const META: Record<TriggerTrack, { icon: React.ComponentType<{ className?: string }>; title: string; help: Record<string, string> }> = {
  accepted: {
    icon: UserCheck,
    title: "When they accept the connection request",
    help: {
      continue: "The sequence goes on: steps after the invitation wait until they accept.",
      branch: "The sequence above runs only until they accept (its emails don't wait), then these steps take over. Great for an email the moment they connect.",
    },
  },
  not_accepted: {
    icon: Hourglass,
    title: "If they haven't accepted",
    help: {
      stop: "Their sequence ends.",
      branch: "These steps run instead, e.g. reach them by email. LinkedIn messages here only go out if they accept later; a late acceptance still starts the “accept” steps.",
    },
  },
  linkedin_reply: {
    icon: MessageSquareReply,
    title: "When they reply on LinkedIn",
    help: {
      stop: "Nothing else is sent automatically. Reply from the Unibox.",
      continue: "The reply is recorded and the sequence keeps going.",
      branch: "The sequence stops and these steps run instead. If they reply again while these run, everything stops.",
    },
  },
  email_reply: {
    icon: AtSign,
    title: "When they reply by email",
    help: {
      stop: "Nothing else is sent automatically.",
      continue: "The reply is recorded and the sequence keeps going.",
      branch: "The sequence stops and these steps run instead. If they reply again while these run, everything stops.",
    },
  },
};

type Props = {
  triggers: CampaignTriggers;
  onTriggersChange: (t: CampaignTriggers) => void;
  stepsFor: (t: StepTrack) => StepInput[];
  setStepsFor: (t: StepTrack, s: StepInput[]) => void;
  issues: SequenceIssue[];
  lockedTracks: Record<StepTrack, boolean>;
  lockedReach?: Record<StepTrack, { active: number; finished: number }>;
  hasInvite: boolean;
  hasMailbox: boolean;
  templates: Template[];
  customFields: string[];
  handoffTargets?: import("@/lib/handoffs/shared").HandoffTarget[];
  sample?: ProspectVariables;
  emailSender?: string | null;
  /** Reply classifier available on this deployment ("mock" = keyword rules, dev only). */
  aiMode: "gemini" | "claude" | "mock" | "off";
};

export function TriggersPanel(p: Props) {
  return (
    <div className="space-y-3">
      <div>
        <h2 className="text-sm font-medium">Triggers</h2>
        <p className="text-xs text-muted-foreground">Each prospect follows their own path. These events change what happens next for that prospect, across LinkedIn and email.</p>
      </div>
      {TRIGGER_TRACKS.map((track) => {
        const key = TRIGGER_KEY[track];
        const value = p.triggers[key];
        const m = META[track];
        const needsInvite = (track === "accepted" || track === "not_accepted") && !p.hasInvite;
        const trackIssues = p.issues.filter((i) => i.track === track);
        const Icon = m.icon;
        return (
          <div key={track} className={cn("rounded-xl border p-4", value === "branch" && "border-brand/40 bg-brand/[0.02]")}>
            <div className="flex flex-wrap items-start gap-3">
              <Icon className="mt-1 size-4 shrink-0 text-brand" />
              <div className="min-w-0 flex-1 space-y-1">
                <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
                  {m.title}
                  {track === "not_accepted" && (
                    <span className="flex items-center gap-1.5 text-xs font-normal text-muted-foreground">
                      within
                      <Input
                        type="number"
                        min={1}
                        max={90}
                        value={p.triggers.invite_timeout_days}
                        onChange={(e) => p.onTriggersChange({ ...p.triggers, invite_timeout_days: Math.min(90, Math.max(1, Number(e.target.value) || 1)) })}
                        className="h-7 w-16"
                        aria-label="Days to wait for acceptance"
                      />
                      days
                    </span>
                  )}
                </p>
                <p className="text-xs text-muted-foreground">{needsInvite ? "Add a connection request to the sequence to use this trigger." : m.help[value]}</p>
                {track === "not_accepted" && !needsInvite && (
                  <label className="flex items-center gap-2 pt-1 text-xs">
                    <Checkbox
                      checked={p.triggers.withdraw_on_timeout}
                      onCheckedChange={(v) => p.onTriggersChange({ ...p.triggers, withdraw_on_timeout: v === true })}
                      aria-label="Withdraw the invitation"
                    />
                    <span>
                      Withdraw the invitation on LinkedIn
                      <span className="text-muted-foreground"> (keeps pending invitations low; LinkedIn won&apos;t let you invite them again for about 3 weeks)</span>
                    </span>
                  </label>
                )}
                {track === "not_accepted" && !needsInvite && p.triggers.withdraw_on_timeout && (
                  <p className="flex flex-wrap items-center gap-1.5 pl-6 text-xs text-muted-foreground">
                    Withdraw after
                    <Input
                      type="number"
                      min={1}
                      max={90}
                      value={p.triggers.withdraw_after_days ?? p.triggers.invite_timeout_days}
                      onChange={(e) => {
                        const days = Math.min(90, Math.max(1, Number(e.target.value) || 1));
                        p.onTriggersChange({ ...p.triggers, withdraw_after_days: days === p.triggers.invite_timeout_days ? null : days });
                      }}
                      className="h-7 w-16"
                      aria-label="Days before withdrawing the invitation"
                    />
                    days (counted from the invitation; the steps above can start earlier)
                  </p>
                )}
                {track === "email_reply" && !p.hasMailbox && <p className="text-xs text-muted-foreground">Email replies are detected in the campaign&apos;s mailbox: choose one in the Senders step.</p>}
              </div>
              <Select value={value} disabled={needsInvite} onValueChange={(v) => p.onTriggersChange({ ...p.triggers, [key]: v } as CampaignTriggers)}>
                <SelectTrigger className="w-full sm:w-64"><SelectValue /></SelectTrigger>
                <SelectContent>{TRIGGER_OPTIONS[track].map((o) => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            {trackIssues.filter((i) => i.step === null).map((i, k) => (
              <p key={k} className={cn("mt-2 text-xs", i.level === "error" ? "text-destructive" : "text-warning")}>{i.message}</p>
            ))}
            {value === "branch" && !needsInvite && (
              <div className="mt-4">
                <SequenceBuilder
                  track={track}
                  steps={p.stepsFor(track)}
                  onChange={(s) => p.setStepsFor(track, s)}
                  templates={p.templates}
                  customFields={p.customFields}
                  handoffTargets={p.handoffTargets}
                  issues={trackIssues.filter((i) => i.step !== null)}
                  locked={p.lockedTracks[track]}
                  lockedReach={p.lockedReach?.[track]}
                  sample={p.sample}
                  emailSender={p.emailSender}
                />
              </div>
            )}
          </div>
        );
      })}
      <IntentRouting {...p} />
    </div>
  );
}

function IntentRouting(p: Props) {
  const routes = p.triggers.reply_routes as ReplyRoutes;
  const setRoute = (intent: ReplyIntent, value: string) => p.onTriggersChange({ ...p.triggers, reply_routes: { ...p.triggers.reply_routes, [intent]: value } });
  return (
    <div className="rounded-xl border p-4">
      <div className="flex items-start gap-3">
        <Sparkles className="mt-1 size-4 shrink-0 text-brand" />
        <div className="min-w-0 flex-1 space-y-1">
          <p className="text-sm font-medium">Route replies by what they say</p>
          <p className="text-xs text-muted-foreground">
            Each reply is read by AI and labelled. Choose what each kind of reply does; anything left on “Use the reply rule above” follows the LinkedIn / email reply settings. On LinkedIn, RecruiterBrain then drafts a response for you to review and plans a follow-up date, unless you set steps for that kind of reply here.
          </p>
          {p.aiMode === "off" && <p className="text-xs text-warning">AI reply classification is off on this deployment (no GEMINI_API_KEY or ANTHROPIC_API_KEY), so replies use the reply rules above.</p>}
          {p.aiMode === "mock" && <p className="text-xs text-muted-foreground">Development mode: replies are labelled with simple keyword rules, not AI.</p>}
        </div>
      </div>
      <div className="mt-4 divide-y rounded-lg border">
        {REPLY_INTENTS.map((intent) => {
          const value = routeFor(routes, intent);
          const options = ROUTE_OPTIONS[intent];
          const routable = (ROUTABLE_INTENTS as readonly string[]).includes(intent);
          const track = routable ? intentTrack(intent as RoutableIntent) : null;
          const trackIssues = track ? p.issues.filter((i) => i.track === track) : [];
          return (
            <div key={intent} className="p-3">
              <div className="flex flex-wrap items-center gap-3">
                <div className="min-w-0 flex-1">
                  <Pill tone={INTENT_TONE[intent]} className="mb-1">{INTENT_LABEL[intent]}</Pill>
                  <p className="text-xs text-muted-foreground">{INTENT_HELP[intent]}</p>
                </div>
                <Select value={value} disabled={options.length < 2} onValueChange={(v) => setRoute(intent, v)}>
                  <SelectTrigger className="w-full sm:w-64"><SelectValue /></SelectTrigger>
                  <SelectContent>{options.map((o) => <SelectItem key={o.value} value={o.value}>{o.label}</SelectItem>)}</SelectContent>
                </Select>
              </div>
              {trackIssues.filter((i) => i.step === null).map((i, k) => (
                <p key={k} className={cn("mt-2 text-xs", i.level === "error" ? "text-destructive" : "text-warning")}>{i.message}</p>
              ))}
              {track && value === "branch" && (
                <div className="mt-3">
                  <SequenceBuilder
                    track={track}
                    steps={p.stepsFor(track)}
                    onChange={(s) => p.setStepsFor(track, s)}
                    templates={p.templates}
                    customFields={p.customFields}
                  handoffTargets={p.handoffTargets}
                    issues={trackIssues.filter((i) => i.step !== null)}
                    locked={p.lockedTracks[track]}
                    lockedReach={p.lockedReach?.[track]}
                    sample={p.sample}
                    emailSender={p.emailSender}
                  />
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
