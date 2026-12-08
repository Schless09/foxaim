"use client";
import { useState, useTransition } from "react";
import Link from "next/link";
import { formatDistanceToNowStrict } from "date-fns";
import { AlertTriangle, Check, ExternalLink, Inbox, Loader2, X } from "lucide-react";
import { toast } from "sonner";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { approveHandoffs, dismissHandoffs } from "./actions";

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
  /** "aimfox" (waits for approval) or "instantly" (added automatically; only failures wait here). */
  provider: string;
  email: string | null;
};

const ago = (iso: string | null) => (iso ? `${formatDistanceToNowStrict(new Date(iso))} ago` : null);

export function HandoffList({ items, canDecide }: { items: HandoffView[]; canDecide: boolean }) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [pending, start] = useTransition();
  const decidable = items.filter((i) => !i.repliedAt);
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
            <Button size="sm" disabled={pending || selected.size === 0} onClick={() => approve([...selected])}>{pending ? <Loader2 className="animate-spin" /> : <Check />} Approve hand-off</Button>
          </div>
        </div>
      )}
      {items.map((h) => (
        <div key={h.id} className={cn("flex items-start gap-3 rounded-xl border bg-card p-4", h.status === "failed" && "border-destructive/40")}>
          {canDecide && <Checkbox className="mt-1" disabled={Boolean(h.repliedAt)} checked={selected.has(h.id)} onCheckedChange={() => toggle(h.id)} aria-label={`Select ${h.name}`} />}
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
              {h.provider === "instantly"
                ? `Didn't accept ${h.sender ? `${h.sender}'s invitation` : "the invitation"} in time`
                : <>Accepted {h.sender ? `${h.sender}'s invitation` : "the invitation"}{h.connectedAt ? ` ${ago(h.connectedAt)}` : ""}</>}
              {h.campaign && <> · <Link href={`/campaigns/${h.campaign.id}`} className="hover:underline">{h.campaign.name}</Link></>}
              {" · "}to {h.provider === "instantly" ? "Instantly" : "Aimfox"} campaign <span className="font-mono">{h.targetCampaignId.slice(0, 8)}</span>
              {h.provider === "instantly" && <> · {h.email ?? "no email"}</>}
            </p>
            {h.error && <p className="text-xs text-destructive">{h.error}</p>}
          </div>
          <div className="flex shrink-0 gap-1">
            {h.conversationId && (
              <Button asChild size="sm" variant="ghost"><Link href={`/unibox?c=${h.conversationId}`}><Inbox /> Unibox</Link></Button>
            )}
            {canDecide && !h.repliedAt && (
              <>
                <Button size="sm" variant="ghost" disabled={pending} onClick={() => dismiss([h.id])} aria-label="Dismiss"><X /></Button>
                <Button size="sm" disabled={pending} onClick={() => approve([h.id])}>{h.status === "failed" ? "Retry" : h.provider === "instantly" ? "Add now" : "Approve"}</Button>
              </>
            )}
            {canDecide && h.repliedAt && <Button size="sm" variant="ghost" disabled={pending} onClick={() => dismiss([h.id])}>Dismiss</Button>}
          </div>
        </div>
      ))}
    </div>
  );
}
