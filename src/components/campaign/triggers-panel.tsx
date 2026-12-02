"use client";
import { AtSign, Hourglass, MessageSquareReply, UserCheck } from "lucide-react";
import { cn } from "@/lib/utils";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { SequenceBuilder } from "./sequence-builder";
import { TRIGGER_KEY, TRIGGER_OPTIONS, TRIGGER_TRACKS, type CampaignTriggers, type StepTrack, type TriggerTrack } from "@/lib/campaigns/triggers";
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
  hasInvite: boolean;
  hasMailbox: boolean;
  templates: Template[];
  customFields: string[];
  sample?: ProspectVariables;
  emailSender?: string | null;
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
                  issues={trackIssues.filter((i) => i.step !== null)}
                  locked={p.lockedTracks[track]}
                  sample={p.sample}
                  emailSender={p.emailSender}
                />
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}
