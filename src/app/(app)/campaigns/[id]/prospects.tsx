"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { ExternalLink, X } from "lucide-react";
import { useMemo, useState, useTransition } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ProspectStatusBadge } from "@/components/status";
import { PersonAvatar } from "@/components/person-avatar";
import type { CpStatus } from "@/lib/db/types";
import { prospectDisplayName } from "@/lib/prospects/display-name";
import { assignProspects, moveCampaignProspects, removeCampaignProspects } from "../actions";
import { MoveToCampaignDialog } from "@/components/campaign/move-dialog";
import type { HandoffTarget } from "@/lib/handoffs/shared";
import { inStage, STAGE_LABEL, type ProspectStage } from "./stages";

/** The connection request a prospect got (or is queued to get); note is the text exactly as sent. */
export type Invite = { status: string; note: string | null; at: string };

type Row = { id: string; status: string; connection: string; replied: boolean; intent: string | null; assigned: string | null; step: number; error: string | null; invite: Invite | null; prospect: { first_name: string | null; last_name: string | null; public_identifier: string | null; company: string | null; job_title: string | null; avatar_url: string | null; linkedin_url_normalized?: string | null } };

const INVITE_STATE: Record<string, string> = { scheduled: "Queued", executing: "Sending", succeeded: "Sent", unknown: "Sent (unconfirmed)", failed: "Failed", dead: "Failed" };

function profileUrl(p: Row["prospect"]): string | null {
  if (p.linkedin_url_normalized) return p.linkedin_url_normalized;
  return p.public_identifier ? `https://www.linkedin.com/in/${p.public_identifier}` : null;
}

function InviteCell({ invite, name }: { invite: Invite | null; name: string }) {
  if (!invite) return <span className="text-xs text-muted-foreground">—</span>;
  const state = INVITE_STATE[invite.status] ?? invite.status;
  const when = new Date(invite.at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
  return (
    <Popover>
      <PopoverTrigger asChild>
        <button type="button" className="block max-w-64 truncate text-left text-xs text-muted-foreground hover:text-foreground hover:underline">
          {invite.note ?? <span className="italic">No note</span>}
        </button>
      </PopoverTrigger>
      <PopoverContent align="start" className="w-96 space-y-2">
        <p className="text-xs text-muted-foreground">Connection request to {name} · {state} · {when}</p>
        {invite.note
          ? <p className="whitespace-pre-wrap text-sm">{invite.note}</p>
          : <p className="text-sm italic text-muted-foreground">{invite.status === "scheduled" ? "Note is generated when it sends." : "Sent without a note."}</p>}
      </PopoverContent>
    </Popover>
  );
}

export function CampaignProspects({ campaignId, stage, intent, rows, senders, canManage, moveTargets = [] }: { campaignId: string; stage: ProspectStage; intent: { value: string; label: string } | null; rows: Row[]; senders: { id: string; name: string }[]; canManage: boolean; moveTargets?: HandoffTarget[] }) {
  const router = useRouter();
  const [moving, setMoving] = useState(false);
  const [status, setStatus] = useState("all");
  const [sender, setSender] = useState("all");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [pending, start] = useTransition();
  const visible = useMemo(() => rows.filter((r) => inStage(r, stage) && (!intent || r.intent === intent.value) && (status === "all" || r.status === status) && (sender === "all" || (sender === "none" ? !r.assigned : r.assigned === sender))), [rows, stage, intent, status, sender]);
  const stageFilter = intent ? `Replied · ${intent.label}` : stage !== "all" ? STAGE_LABEL[stage] : null;
  const shown = visible.slice(0, 500);
  const senderName = (id: string | null) => senders.find((s) => s.id === id)?.name ?? (id ? "Removed sender" : "Unassigned");

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        {stageFilter && (
          <Link href={`/campaigns/${campaignId}?tab=prospects`} className="inline-flex h-9 items-center gap-1.5 rounded-md border bg-card px-3 text-sm font-medium hover:bg-accent" title="Clear filter">
            {stageFilter}<X className="size-3.5 text-muted-foreground" />
          </Link>
        )}
        <Select value={status} onValueChange={setStatus}>
          <SelectTrigger className="w-48"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All statuses</SelectItem>
            {["unassigned", "pending", "in_progress", "waiting_connection", "replied", "handed_off", "completed", "skipped", "failed", "paused"].map((s) => <SelectItem key={s} value={s}>{s.replace("_", " ")}</SelectItem>)}
          </SelectContent>
        </Select>
        <Select value={sender} onValueChange={setSender}>
          <SelectTrigger className="w-48"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All senders</SelectItem>
            <SelectItem value="none">Unassigned</SelectItem>
            {senders.map((s) => <SelectItem key={s.id} value={s.id}>{s.name}</SelectItem>)}
          </SelectContent>
        </Select>
        <span className="text-sm text-muted-foreground">{visible.length.toLocaleString()} prospects</span>
        {canManage && selected.size > 0 && (
          <div className="ml-auto flex items-center gap-2">
            <span className="text-sm">{selected.size} selected</span>
            <Select onValueChange={(acc) => start(async () => {
              const r = await assignProspects({ id: campaignId, campaignProspectIds: [...selected], accountId: acc === "none" ? null : acc });
              if (r.ok) toast.success(`${r.data.updated} reassigned${r.data.skipped ? ` · ${r.data.skipped} skipped (already contacted)` : ""}`); else toast.error(r.error);
              setSelected(new Set());
              router.refresh();
            })}>
              <SelectTrigger size="sm" className="w-44"><SelectValue placeholder="Assign to…" /></SelectTrigger>
              <SelectContent>
                {senders.map((s) => <SelectItem key={s.id} value={s.id}>{s.name}</SelectItem>)}
                <SelectItem value="none">Unassign</SelectItem>
              </SelectContent>
            </Select>
            <Button variant="outline" size="sm" disabled={pending || selected.size > 200} title={selected.size > 200 ? "Move up to 200 at a time" : undefined} onClick={() => setMoving(true)}>Move to…</Button>
            <Button variant="ghost" size="sm" className="text-destructive" disabled={pending} onClick={() => start(async () => {
              const r = await removeCampaignProspects({ id: campaignId, campaignProspectIds: [...selected] });
              if (r.ok) toast.success("Removed from campaign"); else toast.error(r.error);
              setSelected(new Set());
              router.refresh();
            })}>Remove</Button>
          </div>
        )}
      </div>
      <MoveToCampaignDialog
        open={moving}
        onOpenChange={setMoving}
        targets={moveTargets}
        count={selected.size}
        title={`Move ${selected.size === 1 ? "1 lead" : `${selected.size} leads`} to other campaigns`}
        description="Each campaign you choose gets a hand-off on the Hand-offs page. Once one is approved, the lead leaves this campaign and the new campaign's senders take over."
        submitLabel="Queue for approval"
        onSubmit={async (targetIds, note) => {
          const r = await moveCampaignProspects({ id: campaignId, campaignProspectIds: [...selected], targetIds, note: note || undefined });
          if (!r.ok) return r.error;
          const { queued, alreadyQueued, skipped } = r.data;
          toast.success(`${queued} hand-off${queued === 1 ? "" : "s"} waiting for approval${alreadyQueued ? ` · ${alreadyQueued} already waiting` : ""}${skipped ? ` · ${skipped} skipped` : ""}`, { action: { label: "Review", onClick: () => router.push("/handoffs") } });
          setSelected(new Set());
          router.refresh();
          return null;
        }}
      />
      <div className="overflow-x-auto rounded-xl border bg-card">
        <Table>
          <TableHeader>
            <TableRow>
              {canManage && <TableHead className="w-10"><Checkbox checked={shown.length > 0 && shown.every((r) => selected.has(r.id))} onCheckedChange={(v) => setSelected(v ? new Set(shown.map((r) => r.id)) : new Set())} aria-label="Select all" /></TableHead>}
              <TableHead>Prospect</TableHead><TableHead>Status</TableHead><TableHead>Sender</TableHead><TableHead>Step</TableHead><TableHead>Connection request</TableHead><TableHead>Note</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {shown.map((r) => {
              const name = prospectDisplayName(r.prospect);
              const url = profileUrl(r.prospect);
              return (
                <TableRow key={r.id}>
                  {canManage && <TableCell><Checkbox checked={selected.has(r.id)} onCheckedChange={() => setSelected((s) => { const n = new Set(s); if (n.has(r.id)) n.delete(r.id); else n.add(r.id); return n; })} /></TableCell>}
                  <TableCell>
                    <div className="flex items-center gap-2.5">
                      <PersonAvatar name={name} src={r.prospect.avatar_url} className="size-7" />
                      <div className="min-w-0">{url
                        ? <a href={url} target="_blank" rel="noreferrer" className="group flex items-center gap-1 truncate font-medium hover:underline">{name}<ExternalLink className="size-3 shrink-0 text-muted-foreground opacity-0 group-hover:opacity-100" /></a>
                        : <p className="truncate font-medium">{name}</p>}<p className="max-w-56 truncate text-xs text-muted-foreground">{[r.prospect.job_title, r.prospect.company].filter(Boolean).join(" · ")}</p></div>
                    </div>
                  </TableCell>
                  <TableCell><ProspectStatusBadge status={r.status as CpStatus} /></TableCell>
                  <TableCell className="text-muted-foreground">{senderName(r.assigned)}</TableCell>
                  <TableCell className="tabular-nums text-muted-foreground">{r.step + 1}</TableCell>
                  <TableCell><InviteCell invite={r.invite} name={name} /></TableCell>
                  <TableCell className="max-w-64 truncate text-xs text-muted-foreground" title={r.error ?? ""}>{r.error ?? ""}</TableCell>
                </TableRow>
              );
            })}
            {shown.length === 0 && <TableRow><TableCell colSpan={7} className="py-10 text-center text-sm text-muted-foreground">No prospects match.</TableCell></TableRow>}
          </TableBody>
        </Table>
      </div>
      {visible.length > shown.length && <p className="text-xs text-muted-foreground">Showing first 500. Use filters to narrow down.</p>}
    </div>
  );
}
