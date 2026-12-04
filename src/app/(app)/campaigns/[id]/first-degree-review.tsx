"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useMemo, useState, useTransition } from "react";
import { formatDistanceToNowStrict } from "date-fns";
import { ArrowDownLeft, ArrowUpRight, ExternalLink, MessageSquare, Star } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Pill } from "@/components/status";
import { PersonAvatar } from "@/components/person-avatar";
import type { OutreachTouch, OutreachVerdict, ProspectOutreach } from "@/lib/campaigns/prior-outreach";
import { removeCampaignProspects, splitFirstDegree } from "../actions";
import { openNetworkConversation } from "../../network/actions";

export type FirstDegreeRow = {
  cpId: string;
  prospectId: string;
  name: string;
  headline: string | null;
  avatarUrl: string | null;
  linkedinUrl: string;
  /** The person's LinkedIn id in the team's network (for opening a chat). */
  providerId: string | null;
  /** Connected teammates, best sender first. */
  teammates: { id: string; usable: boolean; primary: boolean }[];
  outreach: ProspectOutreach;
};

const VERDICT: Record<OutreachVerdict, { label: string; tone: "red" | "amber" | "gray" }> = {
  this_role: { label: "Already pitched this role", tone: "red" },
  contacted: { label: "Contacted, not about this role", tone: "amber" },
  none: { label: "Never contacted", tone: "gray" },
};
const ORDER: OutreachVerdict[] = ["this_role", "contacted", "none"];

const ago = (at: string | null) => (at ? formatDistanceToNowStrict(new Date(at), { addSuffix: true }) : "");

export function FirstDegreeReview({ campaignId, rows, accounts, canManage, canMessage, stillSyncing }: {
  campaignId: string;
  rows: FirstDegreeRow[];
  /** account id -> teammate name */
  accounts: Record<string, string>;
  canManage: boolean;
  canMessage: boolean;
  stillSyncing: string[];
}) {
  const router = useRouter();
  const [verdict, setVerdict] = useState<"all" | OutreachVerdict>("all");
  const [teammate, setTeammate] = useState("all");
  // Everyone not yet contacted about this role starts selected.
  const [selected, setSelected] = useState<Set<string>>(() => new Set(rows.filter((r) => r.outreach.verdict !== "this_role").map((r) => r.prospectId)));
  const [confirm, setConfirm] = useState(false);
  const [pending, start] = useTransition();
  const who = (id: string | null) => (id ? accounts[id] ?? "a removed account" : "someone");

  const counts = useMemo(() => {
    const c: Record<OutreachVerdict, number> = { this_role: 0, contacted: 0, none: 0 };
    for (const r of rows) c[r.outreach.verdict]++;
    return c;
  }, [rows]);
  const teammates = useMemo(() => {
    const m = new Map<string, number>();
    for (const r of rows) for (const t of r.teammates) m.set(t.id, (m.get(t.id) ?? 0) + 1);
    return [...m].sort((a, b) => b[1] - a[1]);
  }, [rows]);
  const visible = useMemo(
    () =>
      rows
        .filter((r) => (verdict === "all" || r.outreach.verdict === verdict) && (teammate === "all" || r.teammates.some((t) => t.id === teammate)))
        .sort((a, b) => ORDER.indexOf(a.outreach.verdict) - ORDER.indexOf(b.outreach.verdict) || a.name.localeCompare(b.name)),
    [rows, verdict, teammate],
  );
  const chosen = rows.filter((r) => selected.has(r.prospectId));
  const chosenThisRole = chosen.filter((r) => r.outreach.verdict === "this_role").length;
  const toggle = (id: string) => setSelected((s) => { const n = new Set(s); if (n.has(id)) n.delete(id); else n.add(id); return n; });

  const move = () => start(async () => {
    const r = await splitFirstDegree({ id: campaignId, prospectIds: chosen.map((x) => x.prospectId) });
    setConfirm(false);
    if (!r.ok) {
      toast.error(r.error);
      return;
    }
    toast.success(`Moved ${r.data.moved} to “${r.data.name}”`, {
      description: "It's a draft: review the message, then launch it.",
      action: { label: "Open", onClick: () => router.push(`/campaigns/${r.data.campaignId}`) },
    });
    setSelected(new Set());
    router.refresh();
  });
  const remove = () => start(async () => {
    const r = await removeCampaignProspects({ id: campaignId, campaignProspectIds: chosen.map((x) => x.cpId) });
    if (r.ok) toast.success(`Removed ${chosen.length} from this campaign`); else toast.error(r.error);
    setSelected(new Set());
    router.refresh();
  });
  const message = (r: FirstDegreeRow) => start(async () => {
    if (!r.providerId) return;
    const sender = r.teammates.find((t) => t.usable) ?? r.teammates[0];
    const res = await openNetworkConversation({ providerId: r.providerId, accountId: sender?.id });
    if (!res.ok) {
      toast.error(res.error);
      return;
    }
    router.push(`/unibox?c=${res.data.conversationId}`);
  });

  if (rows.length === 0) {
    return <p className="rounded-xl border bg-card px-5 py-10 text-center text-sm text-muted-foreground">No never-contacted prospects here are 1st connections of your team.</p>;
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-2">
        <FilterChip active={verdict === "all"} onClick={() => setVerdict("all")}>All · {rows.length}</FilterChip>
        {ORDER.map((v) => counts[v] > 0 && (
          <FilterChip key={v} active={verdict === v} onClick={() => setVerdict(v)}>{VERDICT[v].label} · {counts[v]}</FilterChip>
        ))}
      </div>
      {counts.this_role > 0 && (
        <p className="text-sm text-muted-foreground">
          {counts.this_role === 1 ? "1 person has" : `${counts.this_role} people have`} already had a message about this role, so they start unselected. The highlighted text shows what matched.
        </p>
      )}
      <p className="text-xs text-muted-foreground">
        A message counts as this role when it names the company from the campaign name or reuses this campaign&apos;s copy. Invites without a note and Aimfox hand-offs have no text to check.
      </p>
      {stillSyncing.length > 0 && <p className="text-xs text-muted-foreground">Still importing connections for {stillSyncing.join(", ")}, so there may be more.</p>}

      <div className="flex flex-wrap items-center gap-2">
        <Select value={teammate} onValueChange={setTeammate}>
          <SelectTrigger className="w-56"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="all">Connected with anyone</SelectItem>
            {teammates.map(([id, n]) => <SelectItem key={id} value={id}>{who(id)} · {n}</SelectItem>)}
          </SelectContent>
        </Select>
        <span className="text-sm text-muted-foreground">{visible.length} shown</span>
        {canManage && selected.size > 0 && (
          <div className="ml-auto flex items-center gap-2">
            <span className="text-sm">{selected.size} selected</span>
            <Button size="sm" disabled={pending} onClick={() => setConfirm(true)}>Message from their teammate</Button>
            <Button variant="ghost" size="sm" className="text-destructive" disabled={pending} onClick={remove}>Remove from campaign</Button>
          </div>
        )}
      </div>

      <div className="overflow-x-auto rounded-xl border bg-card">
        <Table>
          <TableHeader>
            <TableRow>
              {canManage && (
                <TableHead className="w-10">
                  <Checkbox
                    checked={visible.length > 0 && visible.every((r) => selected.has(r.prospectId))}
                    onCheckedChange={(v) => setSelected((s) => { const n = new Set(s); for (const r of visible) { if (v) n.add(r.prospectId); else n.delete(r.prospectId); } return n; })}
                    aria-label="Select all shown"
                  />
                </TableHead>
              )}
              <TableHead>Prospect</TableHead><TableHead>Connected with</TableHead><TableHead>Prior outreach</TableHead><TableHead>Last message</TableHead><TableHead className="w-28" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {visible.map((r) => {
              const chat = r.outreach.touches.find((t) => t.kind === "conversation");
              return (
                <TableRow key={r.prospectId} className="align-top">
                  {canManage && <TableCell><Checkbox checked={selected.has(r.prospectId)} onCheckedChange={() => toggle(r.prospectId)} aria-label={`Select ${r.name}`} /></TableCell>}
                  <TableCell>
                    <div className="flex items-start gap-2.5">
                      <PersonAvatar name={r.name} src={r.avatarUrl} className="size-7" />
                      <div className="min-w-0">
                        <a href={r.linkedinUrl} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-medium hover:underline">{r.name}<ExternalLink className="size-3 text-muted-foreground" /></a>
                        {r.headline && <p className="max-w-64 truncate text-xs text-muted-foreground" title={r.headline}>{r.headline}</p>}
                      </div>
                    </div>
                  </TableCell>
                  <TableCell className="text-sm">
                    {r.teammates.map((t) => (
                      <p key={t.id} className={t.usable ? "" : "text-muted-foreground"} title={t.usable ? undefined : "Can't send right now (disconnected, paused or locked)"}>
                        {who(t.id)}{t.primary && <Star className="ml-1 inline size-3 fill-current text-warning" aria-label="Primary sender" />}
                      </p>
                    ))}
                  </TableCell>
                  <TableCell className="min-w-64">
                    <Pill tone={VERDICT[r.outreach.verdict].tone}>{VERDICT[r.outreach.verdict].label}</Pill>
                    <TouchList touches={r.outreach.touches} who={who} />
                  </TableCell>
                  <TableCell className="max-w-72">
                    {chat ? (
                      <div className="text-xs">
                        <p className="flex items-center gap-1 text-muted-foreground">
                          {chat.direction === "inbound" ? <ArrowDownLeft className="size-3" /> : <ArrowUpRight className="size-3" />}
                          {chat.direction === "inbound" ? "From them" : `From ${who(chat.accountId)}`} · {ago(chat.at)}
                        </p>
                        {chat.preview && <p className="line-clamp-2" title={chat.preview}>{chat.preview}</p>}
                      </div>
                    ) : <span className="text-xs text-muted-foreground">No messages</span>}
                  </TableCell>
                  <TableCell className="text-right">
                    {chat?.conversationId ? (
                      <Button size="sm" variant="outline" asChild><Link href={`/unibox?c=${chat.conversationId}`}><MessageSquare /> Open chat</Link></Button>
                    ) : canMessage && r.providerId ? (
                      <Button size="sm" variant="outline" disabled={pending} onClick={() => message(r)}><MessageSquare /> Message</Button>
                    ) : null}
                  </TableCell>
                </TableRow>
              );
            })}
            {visible.length === 0 && <TableRow><TableCell colSpan={6} className="py-10 text-center text-sm text-muted-foreground">No prospects match.</TableCell></TableRow>}
          </TableBody>
        </Table>
      </div>

      <AlertDialog open={confirm} onOpenChange={setConfirm}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Move {chosen.length} to a message campaign?</AlertDialogTitle>
            <AlertDialogDescription>
              They leave this campaign and go into a draft message campaign, each assigned to the teammate who knows them. Nothing is sent until you review the message and launch it.
              {chosenThisRole > 0 && ` ${chosenThisRole} of them ${chosenThisRole === 1 ? "was" : "were"} already contacted about this role.`}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction disabled={pending} onClick={(e) => { e.preventDefault(); move(); }}>Move {chosen.length}</AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

function FilterChip({ active, onClick, children }: { active: boolean; onClick: () => void; children: React.ReactNode }) {
  return (
    <button type="button" onClick={onClick} className={`rounded-full border px-3 py-1 text-xs font-medium ${active ? "border-foreground bg-foreground text-background" : "text-muted-foreground hover:text-foreground"}`}>
      {children}
    </button>
  );
}

function TouchList({ touches, who }: { touches: OutreachTouch[]; who: (id: string | null) => string }) {
  if (!touches.length) return null;
  // Lead with the touch that pitched this role, if any.
  const ordered = [...touches.filter((t) => t.sameRole), ...touches.filter((t) => !t.sameRole)];
  const [first, ...rest] = ordered;
  const line = (t: OutreachTouch) => (
    <div className="mt-1">
      <p>
        <span className="font-medium text-foreground">{t.label}</span>
        {t.campaignName && <> · {t.campaignName}</>}
        {" "}· {t.direction === "inbound" && t.kind === "conversation" ? "with" : "by"} {who(t.accountId)} · {ago(t.at)}
      </p>
      {t.match ? (
        <p className="mt-0.5 rounded bg-destructive/5 px-1.5 py-1 text-foreground">
          <span className="font-medium text-destructive">{t.match.reason}:</span> {t.match.excerpt}
        </p>
      ) : !t.hasText ? (
        <p className="italic">No message text to check</p>
      ) : t.kind === "conversation" && !t.historyLoaded ? (
        <p className="italic">Only recent messages checked; open the chat to load older ones</p>
      ) : null}
    </div>
  );
  return (
    <div className="mt-1 text-xs text-muted-foreground">
      {line(first)}
      {rest.length > 0 && (
        <details className="mt-1">
          <summary className="cursor-pointer select-none hover:text-foreground">{rest.length} more</summary>
          {rest.map((t, i) => <div key={i}>{line(t)}</div>)}
        </details>
      )}
    </div>
  );
}
