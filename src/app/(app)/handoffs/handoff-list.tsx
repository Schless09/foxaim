"use client";
import { CompanyBriefLine } from "@/components/intel/company-brief";
import type { CompanyBrief } from "@/lib/intel/company-brief";
import { useState, useTransition } from "react";
import Link from "next/link";
import { formatDistanceToNowStrict } from "date-fns";
import { AlertTriangle, Check, ExternalLink, Forward, Inbox, Loader2, Sparkles, X } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { MoveToCampaignDialog } from "@/components/campaign/move-dialog";
import type { HandoffTarget } from "@/lib/handoffs/shared";
import { approveHandoffs, approveToRoute, dismissHandoffs, redirectHandoffs } from "./actions";

export type HandoffView = {
  id: string;
  status: string;
  error: string | null;
  name: string;
  headline: string | null;
  avatarUrl: string | null;
  profileUrl: string;
  campaign: { id: string; name: string } | null;
  sender: string | null;
  connectedAt: string | null;
  repliedAt: string | null;
  queuedAt: string;
  targetCampaignId: string;
  conversationId: string | null;
  provider: string;
  /** FoxAim targets: "<campaign> (<workspace>)". */
  targetName: string | null;
  /** "step": a hand-off step queued it; "manual": a teammate moved the lead. */
  source: "step" | "manual";
  movedBy: string | null;
  note: string | null;
  /** Their campaign's suggested route, when it adds to this hand-off: e.g. "Approve + Andy intro". */
  routeLabel?: string | null;
  /** "RecruiterBrain checks first" hand-off steps: why RecruiterBrain handed them off. */
  aiReason?: string | null;
  /** The company brief the AI decided with. */
  company?: CompanyBrief | null;
};

const ago = (iso: string | null) => (iso ? `${formatDistanceToNowStrict(new Date(iso))} ago` : null);

export function HandoffList({ items, canDecide, targets }: { items: HandoffView[]; canDecide: boolean; targets: HandoffTarget[] }) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [pending, start] = useTransition();
  /** Hand-offs being sent to other campaigns than queued. */
  const [redirecting, setRedirecting] = useState<string[] | null>(null);
  // A lead who replied is only handed off when a teammate moved them on purpose.
  const blocked = (i: HandoffView) => i.source === "step" && Boolean(i.repliedAt);
  const decidable = items.filter((i) => !blocked(i));
  const allOn = decidable.length > 0 && decidable.every((i) => selected.has(i.id));

  const toggle = (id: string) => setSelected((s) => {
    const n = new Set(s);
    if (n.has(id)) n.delete(id);
    else n.add(id);
    return n;
  });

  const approve = (ids: string[]) =>
    start(async () => {
      for (let i = 0; i < ids.length; i += 50) {
        const r = await approveHandoffs({ ids: ids.slice(i, i + 50) });
        if (!r.ok) return void toast.error(r.error ?? "Something went wrong");
        if (r.data.sent) toast.success(`${r.data.sent} handed off`);
        if (r.data.replied) toast.message(`${r.data.replied} replied in the meantime and were not handed off`);
        for (const e of r.data.errors) toast.error(e);
      }
      setSelected(new Set());
    });
  const sendRoute = (ids: string[]) =>
    start(async () => {
      const r = await approveToRoute({ ids });
      if (!r.ok) return void toast.error(r.error ?? "Something went wrong");
      if (r.data.sent) toast.success(`${r.data.sent} sent down the suggested route`);
      for (const e of r.data.errors) toast.error(e);
      setSelected(new Set());
    });
  const dismiss = (ids: string[]) =>
    start(async () => {
      const r = await dismissHandoffs({ ids });
      if (!r.ok) return void toast.error(r.error ?? "Something went wrong");
      toast.success(`${r.data.dismissed} dismissed`);
      setSelected(new Set());
    });

  return (
    <div className="space-y-3">
      {canDecide && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted/30 px-3 py-2 text-sm">
          <Checkbox checked={allOn} onCheckedChange={(v) => setSelected(v ? new Set(decidable.map((i) => i.id)) : new Set())} aria-label="Select all" />
          <span className="text-muted-foreground">{selected.size ? `${selected.size} selected` : `${items.length} waiting`}</span>
          <div className="ml-auto flex gap-2">
            <Button size="sm" variant="outline" disabled={pending || selected.size === 0} onClick={() => dismiss([...selected])}><X /> Dismiss</Button>
            <Button size="sm" variant="outline" disabled={pending || selected.size === 0 || selected.size > 50} onClick={() => setRedirecting([...selected])}><Forward /> Send elsewhere…</Button>
            <Button size="sm" disabled={pending || selected.size === 0} onClick={() => approve([...selected])}>{pending ? <Loader2 className="animate-spin" /> : <Check />} Approve hand-off</Button>
          </div>
        </div>
      )}
      <MoveToCampaignDialog
        open={redirecting !== null}
        onOpenChange={(o) => !o && setRedirecting(null)}
        targets={targets}
        count={redirecting?.length ?? 0}
        title="Send to other campaigns"
        description="Approve the hand-off to the campaigns you choose instead of the one queued. Each lead is added to every campaign you pick, right away, and leaves the campaign they came from."
        submitLabel="Approve to these campaigns"
        onSubmit={async (targetIds, note) => {
          const r = await redirectHandoffs({ ids: redirecting ?? [], targetIds, note: note || undefined });
          if (!r.ok) return r.error;
          if (r.data.sent) toast.success(`${r.data.sent} hand-off${r.data.sent === 1 ? "" : "s"} approved`);
          for (const e of r.data.errors) toast.error(e);
          setSelected(new Set());
          return null;
        }}
      />
      {items.map((h) => (
        <div key={h.id} className={cn("flex items-start gap-3 rounded-xl border bg-card p-4", h.status === "failed" && "border-destructive/40")}>
          {canDecide && <Checkbox className="mt-1" disabled={blocked(h)} checked={selected.has(h.id)} onCheckedChange={() => toggle(h.id)} aria-label={`Select ${h.name}`} />}
          {h.avatarUrl ? (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={h.avatarUrl} alt="" className="size-10 shrink-0 rounded-full object-cover" />
          ) : (
            <div className="grid size-10 shrink-0 place-items-center rounded-full bg-muted text-sm font-medium">{h.name.slice(0, 1)}</div>
          )}
          <div className="min-w-0 flex-1 space-y-1">
            <div className="flex flex-wrap items-center gap-2">
              <a href={h.profileUrl} target="_blank" rel="noreferrer" className="font-medium hover:underline">{h.name}</a>
              <ExternalLink className="size-3 text-muted-foreground" />
              {h.repliedAt && <span className="rounded-full bg-warning/15 px-2 py-0.5 text-[11px] font-medium text-warning">Replied {ago(h.repliedAt)}</span>}
              {h.status === "failed" && <span className="inline-flex items-center gap-1 rounded-full bg-destructive/10 px-2 py-0.5 text-[11px] font-medium text-destructive"><AlertTriangle className="size-3" /> Failed</span>}
            </div>
            {h.headline && <p className="truncate text-xs text-muted-foreground">{h.headline}</p>}
            <p className="text-xs text-muted-foreground">
              {h.source === "manual"
                ? <>Moved by <span className="font-medium text-brand">{h.movedBy}</span>{h.sender ? <> · was with <span className="font-medium">{h.sender}</span></> : null} · {ago(h.queuedAt)}</>
                : <>Accepted {h.sender ? <><span className="font-medium text-brand">{h.sender}</span>&apos;s invitation</> : "the invitation"}{h.connectedAt ? ` ${ago(h.connectedAt)}` : ""}</>}
              {h.campaign && <> · <Link href={`/campaigns/${h.campaign.id}`} className="font-medium text-success hover:underline">{h.campaign.name}</Link></>}
              {" · "}to {h.provider === "foxaim"
                ? <>FoxAim campaign <span className="font-medium text-violet-600 dark:text-violet-400">{h.targetName ?? h.targetCampaignId.slice(0, 8)}</span></>
                : <>Aimfox campaign <span className="font-mono text-violet-600 dark:text-violet-400">{h.targetCampaignId.slice(0, 8)}</span></>}
            </p>
            {h.note && <p className="text-xs text-muted-foreground">Note: “{h.note}”</p>}
            {h.aiReason && <p className="flex items-start gap-1 text-xs"><Sparkles className="mt-0.5 size-3 shrink-0 text-brand" /><span><span className="font-medium">AI checked first:</span> {h.aiReason}</span></p>}
            {h.company?.name && <CompanyBriefLine brief={h.company} />}
            {h.error && <p className="text-xs text-destructive">{h.error}</p>}
          </div>
          <div className="flex shrink-0 gap-1">
            {h.conversationId && (
              <Button asChild size="sm" variant="ghost"><Link href={`/unibox?c=${h.conversationId}`}><Inbox /> Unibox</Link></Button>
            )}
            {canDecide && !blocked(h) && (
              <>
                <Button size="sm" variant="ghost" disabled={pending} onClick={() => dismiss([h.id])} aria-label="Dismiss"><X /></Button>
                <Button size="sm" variant="outline" disabled={pending} onClick={() => setRedirecting([h.id])}>Send elsewhere…</Button>
                <Button size="sm" disabled={pending} onClick={() => approve([h.id])}>{h.status === "failed" ? "Retry" : "Approve"}</Button>
              </>
            )}
            {canDecide && h.routeLabel && (
              <Button size="sm" variant={blocked(h) ? "default" : "secondary"} disabled={pending} onClick={() => sendRoute([h.id])} title="Adds them to every campaign on their campaign's suggested route right away">
                <Forward /> {h.routeLabel}
              </Button>
            )}
            {canDecide && blocked(h) && <Button size="sm" variant="ghost" disabled={pending} onClick={() => dismiss([h.id])}>Dismiss</Button>}
          </div>
        </div>
      ))}
    </div>
  );
}
