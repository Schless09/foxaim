"use client";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import { useState, useTransition } from "react";
import { Briefcase, ChevronDown, Factory, MapPin, ChevronLeft, ChevronRight, ExternalLink, Loader2, MessageSquare, Network, Search, Star, UserPlus } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { Badge } from "@/components/ui/badge";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { EmptyState } from "@/components/shell/page";
import { PersonAvatar } from "@/components/person-avatar";
import type { NetworkPerson } from "@/lib/network";
import { openNetworkConversation, saveConnectionsAsProspects } from "./actions";

export function NetworkTable(p: {
  people: NetworkPerson[];
  total: number;
  page: number;
  pageSize: number;
  filters: { q: string; headline: string; location: string; industry: string; teammate: string; connected: string; status: string; shared: string; sort: string };
  filtered: boolean;
  teammates: { id: string; name: string }[];
  primaryAccountId: string | null;
  importing: string[];
  canAct: boolean;
}) {
  const router = useRouter();
  const params = useSearchParams();
  const [q, setQ] = useState(p.filters.q);
  const [headline, setHeadline] = useState(p.filters.headline);
  const [location, setLocation] = useState(p.filters.location);
  const [industry, setIndustry] = useState(p.filters.industry);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [opening, setOpening] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const pages = Math.max(1, Math.ceil(p.total / p.pageSize));

  const nav = (patch: Record<string, string | null>) => {
    const sp = new URLSearchParams(params.toString());
    for (const [k, v] of Object.entries(patch)) {
      if (v) sp.set(k, v);
      else sp.delete(k);
    }
    router.push(`/network?${sp.toString()}`);
  };
  const toggle = (id: string) => setSelected((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });
  const allOnPage = p.people.length > 0 && p.people.every((r) => selected.has(r.provider_id));

  const message = (providerId: string, accountId?: string) => {
    setOpening(providerId);
    start(async () => {
      const r = await openNetworkConversation({ providerId, accountId });
      setOpening(null);
      if (!r.ok) {
        toast.error(r.error);
        return;
      }
      router.push(`/unibox?c=${r.data.conversationId}`);
    });
  };

  const save = () => start(async () => {
    const r = await saveConnectionsAsProspects({ providerIds: [...selected] });
    if (!r.ok) {
      toast.error(r.error);
      return;
    }
    const tagId = r.data.tagId;
    toast.success(`${r.data.created} new prospects saved${r.data.existing ? `, ${r.data.existing} already were` : ""}${r.data.skipped ? ` · ${r.data.skipped} skipped (no public profile URL)` : ""}`, {
      description: "Tagged #network. Add them to a campaign from Prospects.",
      action: tagId ? { label: "Open", onClick: () => router.push(`/prospects?tag=${tagId}`) } : undefined,
    });
    setSelected(new Set());
    router.refresh();
  });

  const fmt = (d: string | null) => (d ? new Date(d).toLocaleDateString(undefined, { year: "numeric", month: "short", day: "numeric" }) : "—");

  return (
    <div className="space-y-3">
      {p.importing.length > 0 && (
        <p className="rounded-lg border bg-muted/40 px-3 py-2 text-sm text-muted-foreground">
          Still importing connections for {p.importing.join(", ")}. About 500 connections per account are added each hour, so the list fills in over the next few hours.
        </p>
      )}
      <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); nav({ q: q.trim() || null, headline: headline.trim() || null, location: location.trim() || null, industry: industry.trim() || null, page: null }); }}>
        <div className="relative min-w-56 flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search name or LinkedIn username" className="pl-8" />
        </div>
        <div className="relative min-w-56 flex-1">
          <Briefcase className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input value={headline} onChange={(e) => setHeadline(e.target.value)} placeholder="Title or company, e.g. VP Sales Stripe" className="pl-8" />
        </div>
        <div className="relative min-w-44 flex-1">
          <MapPin className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input value={location} onChange={(e) => setLocation(e.target.value)} placeholder="Location" className="pl-8" />
        </div>
        <div className="relative min-w-44 flex-1">
          <Factory className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input value={industry} onChange={(e) => setIndustry(e.target.value)} placeholder="Industry" className="pl-8" />
        </div>
        <Button type="submit" variant="secondary">Search</Button>
      </form>
      <div className="flex flex-wrap items-center gap-2">
        <Filter value={p.filters.teammate} onChange={(v) => nav({ teammate: v, page: null })} all="All teammates" options={p.teammates.map((t) => [t.id, `Connected to ${t.name}`])} />
        <Filter value={p.filters.connected} onChange={(v) => nav({ connected: v, page: null })} all="Connected any time" options={[["7d", "Last 7 days"], ["30d", "Last 30 days"], ["90d", "Last 90 days"], ["1y", "Last year"], ["older", "Over a year ago"]]} />
        <Filter value={p.filters.status} onChange={(v) => nav({ status: v, page: null })} all="Any FoxAim status" options={[["not_in_foxaim", "Not in FoxAim yet"], ["prospect", "Saved as prospect"], ["in_campaign", "In a campaign"], ["not_in_campaign", "Not in any campaign"], ["has_conversation", "Has a conversation"], ["no_conversation", "No conversation yet"]]} />
        <Filter value={p.filters.shared} onChange={(v) => nav({ shared: v, page: null })} all="Any number of teammates" options={[["2", "Known by 2+ teammates"]]} />
        <Filter value={p.filters.sort === "recent" ? "" : p.filters.sort} onChange={(v) => nav({ sort: v, page: null })} all="Newest connections" options={[["oldest", "Oldest connections"], ["name", "Name A to Z"], ["most_shared", "Most shared"]]} />
        {p.filtered && <Button variant="ghost" size="sm" onClick={() => { setQ(""); setHeadline(""); setLocation(""); setIndustry(""); router.push("/network"); }}>Clear filters</Button>}
      </div>

      {selected.size > 0 && p.canAct && (
        <div className="flex flex-wrap items-center gap-2 rounded-lg border bg-muted/40 px-3 py-2 text-sm">
          <span className="font-medium">{selected.size} selected</span>
          <Button size="sm" variant="outline" disabled={pending} onClick={save}><UserPlus /> Save as prospects</Button>
          <Button variant="ghost" size="sm" className="ml-auto" onClick={() => setSelected(new Set())}>Clear</Button>
        </div>
      )}

      {p.people.length === 0 ? (
        <EmptyState
          icon={Network}
          title={p.filtered ? "Nobody matches your filters" : "No connections yet"}
          description={p.filtered ? "Try fewer filters or a different search." : "Connections appear here as each LinkedIn account's network is imported."}
        />
      ) : (
        <div className="overflow-x-auto rounded-xl border bg-card">
          <Table>
            <TableHeader>
              <TableRow>
                {p.canAct && <TableHead className="w-10"><Checkbox checked={allOnPage} onCheckedChange={() => setSelected(allOnPage ? new Set() : new Set(p.people.map((r) => r.provider_id)))} aria-label="Select all" /></TableHead>}
                <TableHead>Person</TableHead>
                <TableHead>Connected to</TableHead>
                <TableHead>In FoxAim</TableHead>
                <TableHead>Connected</TableHead>
                <TableHead className="w-40" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {p.people.map((r) => {
                const name = r.name ?? r.public_identifier ?? "LinkedIn member";
                const conv = r.conversations[0];
                return (
                  <TableRow key={r.provider_id} data-state={selected.has(r.provider_id) ? "selected" : undefined}>
                    {p.canAct && <TableCell><Checkbox checked={selected.has(r.provider_id)} onCheckedChange={() => toggle(r.provider_id)} aria-label={`Select ${name}`} /></TableCell>}
                    <TableCell>
                      <div className="flex items-center gap-2.5">
                        <PersonAvatar name={name} src={r.avatar_url} className="size-7" />
                        <div className="min-w-0">
                          <p className="truncate font-medium">{name}</p>
                          <p className="max-w-72 truncate text-xs text-muted-foreground">{r.headline ?? ""}</p>
                          {(r.location || r.industry) && <p className="max-w-72 truncate text-[11px] text-muted-foreground/80">{[r.location, r.industry].filter(Boolean).join(" · ")}</p>}
                        </div>
                      </div>
                    </TableCell>
                    <TableCell>
                      <div className="flex max-w-64 flex-wrap gap-1">
                        {r.teammates.map((t) => (
                          <Badge key={t.account_id} variant="secondary" className="gap-1 font-normal">
                            {t.account_id === p.primaryAccountId && <Star className="size-3" />}{t.name}
                          </Badge>
                        ))}
                      </div>
                    </TableCell>
                    <TableCell>
                      {r.prospect ? (
                        <div className="flex max-w-56 flex-wrap gap-1">
                          {r.prospect.campaigns.length
                            ? r.prospect.campaigns.map((c) => <Badge key={c.campaign_id} variant="outline" className="font-normal">{c.name ?? "Campaign"} · {c.status.replace("_", " ")}</Badge>)
                            : <span className="text-xs text-muted-foreground">Prospect</span>}
                        </div>
                      ) : <span className="text-xs text-muted-foreground">—</span>}
                    </TableCell>
                    <TableCell className="text-xs text-muted-foreground tabular-nums">{fmt(r.connected_at)}</TableCell>
                    <TableCell>
                      <div className="flex items-center justify-end gap-1">
                        {conv ? (
                          <Button size="sm" variant="outline" asChild><Link href={`/unibox?c=${conv.conversation_id}`}><MessageSquare /> Open chat</Link></Button>
                        ) : p.canAct && (
                          r.teammates.length > 1 ? (
                            <DropdownMenu>
                              <DropdownMenuTrigger asChild>
                                <Button size="sm" variant="outline" disabled={pending}>{opening === r.provider_id ? <Loader2 className="animate-spin" /> : <MessageSquare />} Message <ChevronDown className="size-3" /></Button>
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="end">
                                <DropdownMenuLabel>Send as</DropdownMenuLabel>
                                {r.teammates.map((t) => (
                                  <DropdownMenuItem key={t.account_id} onSelect={() => message(r.provider_id, t.account_id)}>
                                    {t.name}{t.account_id === p.primaryAccountId ? " (primary)" : ""}
                                  </DropdownMenuItem>
                                ))}
                              </DropdownMenuContent>
                            </DropdownMenu>
                          ) : (
                            <Button size="sm" variant="outline" disabled={pending} onClick={() => message(r.provider_id)}>
                              {opening === r.provider_id ? <Loader2 className="animate-spin" /> : <MessageSquare />} Message
                            </Button>
                          )
                        )}
                        {r.profile_url && <Button variant="ghost" size="icon-sm" asChild><a href={r.profile_url} target="_blank" rel="noreferrer" aria-label="Open LinkedIn profile"><ExternalLink /></a></Button>}
                      </div>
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
          <span>Page {p.page} of {pages}</span>
          <Button variant="outline" size="icon-sm" disabled={p.page <= 1} onClick={() => nav({ page: String(p.page - 1) })} aria-label="Previous page"><ChevronLeft /></Button>
          <Button variant="outline" size="icon-sm" disabled={p.page >= pages} onClick={() => nav({ page: String(p.page + 1) })} aria-label="Next page"><ChevronRight /></Button>
        </div>
      )}
    </div>
  );
}

/** A select that maps "" to its "all" option and back. */
function Filter({ value, onChange, all, options }: { value: string; onChange: (v: string | null) => void; all: string; options: [string, string][] }) {
  return (
    <Select value={value || "all"} onValueChange={(v) => onChange(v === "all" ? null : v)}>
      <SelectTrigger className="w-auto min-w-44"><SelectValue /></SelectTrigger>
      <SelectContent>
        <SelectItem value="all">{all}</SelectItem>
        {options.map(([v, label]) => <SelectItem key={v} value={v}>{label}</SelectItem>)}
      </SelectContent>
    </Select>
  );
}
