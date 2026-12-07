import { cn } from "@/lib/utils";
import type { AccountStatus, CampaignStatus, CpStatus } from "@/lib/db/types";
import { AUDIENCE_LABEL, type CampaignAudience } from "@/lib/campaigns/audience";

type Tone = "green" | "amber" | "red" | "gray" | "blue" | "violet";
const tones: Record<Tone, string> = {
  green: "bg-success/10 text-success ring-success/20",
  amber: "bg-warning/15 text-[color-mix(in_oklch,var(--warning),black_35%)] ring-warning/30 dark:text-warning",
  red: "bg-destructive/10 text-destructive ring-destructive/20",
  gray: "bg-muted text-muted-foreground ring-border",
  blue: "bg-brand/10 text-brand ring-brand/20",
  violet: "bg-violet-500/10 text-violet-600 ring-violet-500/20 dark:text-violet-400",
};

export function Pill({ tone = "gray", dot = true, children, className }: { tone?: Tone; dot?: boolean; children: React.ReactNode; className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-1.5 rounded-full px-2 py-0.5 text-xs font-medium ring-1 ring-inset whitespace-nowrap", tones[tone], className)}>
      {dot && <span className="size-1.5 rounded-full bg-current" />}
      {children}
    </span>
  );
}

const accountMap: Record<AccountStatus, [Tone, string]> = {
  pending: ["gray", "Connecting"],
  running: ["green", "Connected"],
  errored: ["red", "Error"],
  disconnected: ["red", "Disconnected"],
  degraded: ["amber", "Degraded"],
  partial: ["amber", "Needs re-auth"],
  removed: ["gray", "Removed"],
};

export function AccountStatusBadge({ status, paused, locked }: { status: AccountStatus; paused?: boolean; locked?: boolean }) {
  if (locked) return <Pill tone="red">Locked</Pill>;
  if (paused && status === "running") return <Pill tone="amber">Paused</Pill>;
  const [tone, label] = accountMap[status] ?? ["gray", status];
  return <Pill tone={tone}>{label}</Pill>;
}

const campaignMap: Record<CampaignStatus, [Tone, string]> = {
  draft: ["gray", "Draft"],
  active: ["green", "Active"],
  paused: ["amber", "Paused"],
  completed: ["blue", "Completed"],
  archived: ["gray", "Archived"],
};
export function CampaignStatusBadge({ status }: { status: CampaignStatus }) {
  const [tone, label] = campaignMap[status];
  return <Pill tone={tone}>{label}</Pill>;
}

export function AudienceBadge({ audience }: { audience: CampaignAudience | null }) {
  if (!audience) return <Pill tone="amber" dot={false}>Audience not set</Pill>;
  return <Pill tone={audience === "recruiting" ? "blue" : "violet"} dot={false}>{AUDIENCE_LABEL[audience]}</Pill>;
}

const cpMap: Record<CpStatus, [Tone, string]> = {
  pending: ["gray", "Queued"],
  in_progress: ["blue", "In sequence"],
  waiting_connection: ["violet", "Awaiting acceptance"],
  completed: ["green", "Completed"],
  replied: ["green", "Replied"],
  failed: ["red", "Failed"],
  skipped: ["amber", "Skipped"],
  paused: ["amber", "Paused"],
  unassigned: ["gray", "Unassigned"],
  handed_off: ["green", "Handed off"],
};
export function ProspectStatusBadge({ status }: { status: CpStatus }) {
  const [tone, label] = cpMap[status];
  return <Pill tone={tone}>{label}</Pill>;
}

export function initials(name?: string | null) {
  if (!name) return "?";
  return name.split(/\s+/).filter(Boolean).slice(0, 2).map((p) => p[0]!.toUpperCase()).join("");
}
