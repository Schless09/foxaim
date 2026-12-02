"use client";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useState, useTransition } from "react";
import { ChevronLeft, ChevronRight, ExternalLink, Search, Send, Trash2, Users } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { EmptyState } from "@/components/shell/page";
import { PersonAvatar } from "@/components/person-avatar";
import type { Prospect } from "@/lib/db/types";
import { addProspectsToCampaign, checkFirstDegree, deleteProspects } from "./actions";

type Row = Prospect & { tags: string[]; campaigns: { name: string; status: string }[] };

export function ProspectsTable(p: { rows: Row[]; total: number; page: number; pageSize: number; q: string; tag: string; tags: { id: string; name: string }[]; campaigns: { id: string; name: string; status: string }[]; canEdit: boolean; canManageCampaigns: boolean }) {
  const router = useRouter();
  const params = useSearchParams();
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [q, setQ] = useState(p.q);
  const [pending, start] = useTransition();
  const [warm, setWarm] = useState<{ campaignId: string; count: number; teammates: { name: string; count: number }[]; stillSyncing: string[] } | null>(null);
  const pages = Math.max(1, Math.ceil(p.total / p.pageSize));

  const nav = (patch: Record<string, string | null>) => {
    const sp = new URLSearchParams(params.toString());
    for (const [k, v] of Object.entries(patch)) {
      if (v) sp.set(k, v);
      else sp.delete(k);
    }
    router.push(`/prospects?${sp.toString()}`);
  };
  const toggle = (id: string) => setSelected((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const allOnPage = p.rows.length > 0 && p.rows.every((r) => selected.has(r.id));

  const add = (campaignId: string, firstDegree: "keep" | "split" | "skip") => start(async () => {
    const r = await addProspectsToCampaign({ ids: [...selected], campaignId, firstDegree });
    setWarm(null);
    if (!r.ok) {
      toast.error(r.error);
      return;
    }
    const parts = [`Added ${r.data.added} to campaign`];
    if (r.data.skippedFirstDegree) parts.push(`${r.data.skippedFirstDegree} 1st connections left out`);
    if (r.data.skipped > 0) parts.push(`${r.data.skipped} already there`);
    if (r.data.split) {
      const s = r.data.split;
      toast.success(parts.join(" · "), {
        description: `${s.moved} 1st connections moved to “${s.campaignName}”${s.created ? ", a new draft: review the message, then launch it" : ""}.`,
        action: { label: "Open", onClick: () => router.push(`/campaigns/${s.campaignId}`) },
      });
    } else toast.success(parts.join(" · "));
    setSelected(new Set());
    router.refresh();
  });

  // Before adding, check whether teammates already know some of these leads.
  const pickCampaign = (campaignId: string) => start(async () => {
    const c = await checkFirstDegree({ ids: [...selected], campaignId });
    if (c.ok && c.data.count > 0 && c.data.campaignSendsInvites) {
      setWarm({ campaignId, count: c.data.count, teammates: c.data.by_teammate, stillSyncing: c.data.still_syncing.map((a) => a.name) });
      return;
    }
    add(campaignId, "keep");
  });

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <form className="relative min-w-60 flex-1" onSubmit={(e) => { e.preventDefault(); nav({ q: q || null, page: null }); }}>
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search name, company, title, URL" className="pl-8" />
        </form>
        <Select value={p.tag || "all"} onValueChange={(v) => nav({ tag: v === "all" ? null : v, page: null })}>
          <SelectTrigger className="w-44"><SelectValue placeholder="All tags" /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">All tags</SelectItem>
            {p.tags.map((t) => <SelectItem key={t.id} value={t.id}>#{t.name}</SelectItem>)}
          </SelectContent>
        </Select>
      </div>

      {selected.size > 0 && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted/40 px-3 py-2 text-sm">
          <span className="font-medium">{selected.size} selected</span>
          {p.canManageCampaigns && p.campaigns.length > 0 && (
            <Select value="" disabled={pending} onValueChange={pickCampaign}>
              <SelectTrigger size="sm" className="w-52"><Send className="size-3.5" /><SelectValue placeholder="Add to campaign…" /></SelectTrigger>
              <SelectContent>{p.campaigns.map((c) => <SelectItem key={c.id} value={c.id}>{c.name} <span className="text-muted-foreground">· {c.status}</span></SelectItem>)}</SelectContent>
            </Select>
          )}
          {p.canEdit && (
            <Button variant="ghost" size="sm" className="text-destructive" disabled={pending} onClick={() => start(async () => {
              const r = await deleteProspects({ ids: [...selected] });
              if (r.ok) { toast.success("Deleted"); setSelected(new Set()); router.refresh(); } else toast.error(r.error);
            })}><Trash2 /> Delete</Button>
          )}
          <Button variant="ghost" size="sm" className="ml-auto" onClick={() => setSelected(new Set())}>Clear</Button>
        </div>
      )}

      <Dialog open={!!warm} onOpenChange={(o) => { if (!o && !pending) setWarm(null); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{warm?.count === 1 ? "1 lead is" : `${warm?.count} leads are`} already 1st connections</DialogTitle>
            <DialogDescription>
              Your team already knows {warm?.count === 1 ? "this person" : "these people"}, so a connection request isn&apos;t needed. Put them in a separate message campaign and each gets a direct message from the teammate who knows them.
            </DialogDescription>
          </DialogHeader>
          <ul className="space-y-1 text-sm">
            {warm?.teammates.map((t) => <li key={t.name} className="flex justify-between rounded-md bg-muted/50 px-3 py-1.5"><span>{t.name}</span><span className="tabular-nums text-muted-foreground">{t.count}</span></li>)}
          </ul>
          {!!warm?.stillSyncing.length && <p className="text-xs text-muted-foreground">Still importing connections for {warm.stillSyncing.join(", ")}, so there may be more.</p>}
          <DialogFooter className="gap-2 sm:justify-between">
            <div className="flex gap-2">
              <Button variant="ghost" disabled={pending} onClick={() => warm && add(warm.campaignId, "skip")}>Leave them out</Button>
              <Button variant="outline" disabled={pending} onClick={() => warm && add(warm.campaignId, "keep")}>Add all here</Button>
            </div>
            <Button disabled={pending} onClick={() => warm && add(warm.campaignId, "split")}>Create message campaign</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {p.rows.length === 0 ? (
        <EmptyState icon={Users} title={p.q || p.tag ? "No prospects match your filters" : "No prospects yet"} description="Import a CSV with LinkedIn profile URLs to get started." />
      ) : (
        <div className="overflow-x-auto rounded-xl border bg-card">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="w-10"><Checkbox checked={allOnPage} onCheckedChange={() => setSelected(allOnPage ? new Set() : new Set(p.rows.map((r) => r.id)))} aria-label="Select all" /></TableHead>
                <TableHead>Name</TableHead>
                <TableHead>Company</TableHead>
                <TableHead>Campaigns</TableHead>
                <TableHead>Tags</TableHead>
                <TableHead className="w-10" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {p.rows.map((r) => {
                const name = [r.first_name, r.last_name].filter(Boolean).join(" ") || r.public_identifier || "Unknown";
                return (
                  <TableRow key={r.id} data-state={selected.has(r.id) ? "selected" : undefined}>
                    <TableCell><Checkbox checked={selected.has(r.id)} onCheckedChange={() => toggle(r.id)} aria-label={`Select ${name}`} /></TableCell>
                    <TableCell>
                      <div className="flex items-center gap-2.5">
                        <PersonAvatar name={name} src={r.avatar_url} className="size-7" />
                        <div className="min-w-0">
                          <p className="truncate font-medium">{name}</p>
                          <p className="max-w-56 truncate text-xs text-muted-foreground">{r.job_title ?? r.headline ?? ""}</p>
                        </div>
                      </div>
                    </TableCell>
                    <TableCell className="text-muted-foreground">{r.company ?? "—"}</TableCell>
                    <TableCell>
                      <div className="flex max-w-64 flex-wrap gap-1">
                        {r.campaigns.length ? r.campaigns.map((c, i) => <Badge key={i} variant="secondary" className="font-normal">{c.name}</Badge>) : <span className="text-xs text-muted-foreground">—</span>}
                      </div>
                    </TableCell>
                    <TableCell><div className="flex flex-wrap gap-1">{r.tags.map((t) => <Badge key={t} variant="outline" className="font-normal">#{t}</Badge>)}</div></TableCell>
                    <TableCell>
                      <Button variant="ghost" size="icon-sm" asChild><a href={r.linkedin_url_normalized} target="_blank" rel="noreferrer" aria-label="Open LinkedIn profile"><ExternalLink /></a></Button>
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </div>
      )}
      {pages > 1 && (
        <div className="flex items-center justify-end gap-2 text-sm text-muted-foreground">
          Page {p.page} of {pages}
          <Button variant="outline" size="icon-sm" disabled={p.page <= 1} asChild={p.page > 1}>
            {p.page > 1 ? <Link href={`/prospects?${new URLSearchParams({ ...Object.fromEntries(params), page: String(p.page - 1) })}`} aria-label="Previous page"><ChevronLeft /></Link> : <ChevronLeft />}
          </Button>
          <Button variant="outline" size="icon-sm" disabled={p.page >= pages} asChild={p.page < pages}>
            {p.page < pages ? <Link href={`/prospects?${new URLSearchParams({ ...Object.fromEntries(params), page: String(p.page + 1) })}`} aria-label="Next page"><ChevronRight /></Link> : <ChevronRight />}
          </Button>
        </div>
      )}
    </div>
  );
}
