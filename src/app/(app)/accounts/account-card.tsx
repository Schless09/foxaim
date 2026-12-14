"use client";
import { useState, useTransition } from "react";
import { format, formatDistanceToNowStrict } from "date-fns";
import { ChevronRight, CircleAlert, ExternalLink, Filter, FilterX, MoreHorizontal, Pause, Play, RefreshCw, Settings2, Star, StarOff, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { AccountStatusBadge } from "@/components/status";
import { PersonAvatar } from "@/components/person-avatar";
import { cn } from "@/lib/utils";
import { effectiveInviteLimit, isWarmingUp, WARMUP_FIRST_WEEK_INVITES, WARMUP_SECOND_WEEK_INVITES } from "@/lib/engine/warmup";
import type { AccountSettings, DailyUsage, LinkedInAccount } from "@/lib/db/types";
import { DEFAULT_MAX_PENDING_INVITES, pendingInviteLevel, STALE_INVITE_DAYS } from "@/lib/accounts/pending-invites";
import { ConnectAccountButton, CopyReconnectLinkButton } from "./connect-button";
import { AccountSettingsDialog } from "./settings-dialog";
import { disconnectAccount, refreshAccountPendingInvites, setAccountContactScope, setAccountPaused, setPrimarySender } from "./actions";

export type AccountView = {
  account: LinkedInAccount;
  settings: AccountSettings;
  usage: DailyUsage | null;
  activeCampaigns: { id: string; name: string }[];
  recent: { id: number; action: string; outcome: string; created_at: string }[];
  errors: { id: number; created_at: string; error: string }[];
};

const ACTION_LABEL: Record<string, string> = { connection_request: "Invitation", message: "Message", inmail: "InMail", profile_visit: "Profile visit", manual_message: "Reply", withdraw_invite: "Withdrawal" };
const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const COLS = 12;
const ago = (d?: string | null) => (d ? formatDistanceToNowStrict(new Date(d), { addSuffix: true }) : "Never");

function AccountRow({ view, canManage, canAdmin, isPrimary = false }: { view: AccountView; canManage: boolean; canAdmin: boolean; isPrimary?: boolean }) {
  const { account: a, settings: s, usage: u } = view;
  const [open, setOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [removeOpen, setRemoveOpen] = useState(false);
  const [pending, start] = useTransition();
  const needsReauth = ["disconnected", "errored", "partial"].includes(a.status);
  const healthy = a.status === "running" && !a.is_paused && !a.is_locked;

  const togglePause = () =>
    start(async () => {
      const r = await setAccountPaused({ accountId: a.id, paused: !a.is_paused });
      if (r.ok) toast.success(a.is_paused ? "Sending resumed" : "Account paused; pending actions stopped");
      else toast.error(r.error);
    });

  const togglePrimary = () =>
    start(async () => {
      const r = await setPrimarySender({ accountId: isPrimary ? null : a.id });
      if (r.ok) toast.success(isPrimary ? "Primary sender removed" : `${a.display_name ?? "This account"} is now the primary sender`);
      else toast.error(r.error);
    });

  const restricted = a.contact_scope === "campaign_and_list";
  const toggleScope = () =>
    start(async () => {
      const r = await setAccountContactScope({ accountId: a.id, scope: restricted ? "all" : "campaign_and_list" });
      if (r.ok) toast.success(restricted ? "Now tracking all of this account's contacts" : "Now tracking only campaign and list contacts");
      else toast.error(r.error);
    });

  const checkPending = () =>
    start(async () => {
      const r = await refreshAccountPendingInvites({ accountId: a.id });
      if (r.ok) toast.success(`${r.data.count} pending invitation${r.data.count === 1 ? "" : "s"}${r.data.stale ? `, ${r.data.stale} older than ${STALE_INVITE_DAYS} days` : ""}`);
      else toast.error(r.error);
    });

  const pendingCap = s?.max_pending_invites ?? DEFAULT_MAX_PENDING_INVITES;
  const pendingOver = pendingInviteLevel(a.pending_invites_count, pendingCap) === "over";
  const hasDetails = view.recent.length > 0 || view.errors.length > 0;
  const blocked = needsReauth || a.is_locked || a.is_paused;
  const alert = blocked || pendingOver;
  const linkedinUrl = a.profile_url ?? (a.public_identifier ? `https://www.linkedin.com/in/${a.public_identifier}` : null);
  const health = healthy ? "Good" : needsReauth ? "Needs reconnect" : a.is_paused ? "Paused" : "Attention";

  return (
    <>
      <TableRow className={cn(alert && "border-b-0", "[&>td]:py-3")}>
        <TableCell className="w-8 pr-0">
          {hasDetails && (
            <Button variant="ghost" size="icon-sm" aria-label={open ? "Hide activity" : "Show activity"} aria-expanded={open} onClick={() => setOpen(!open)}>
              <ChevronRight className={cn("transition-transform", open && "rotate-90")} />
            </Button>
          )}
        </TableCell>
        <TableCell className="max-w-72">
          <div className="flex items-center gap-3">
            {linkedinUrl ? (
              <a href={linkedinUrl} target="_blank" rel="noreferrer" tabIndex={-1} aria-hidden className="shrink-0"><PersonAvatar name={a.display_name} src={a.avatar_url} className="size-8" /></a>
            ) : <PersonAvatar name={a.display_name} src={a.avatar_url} className="size-8" />}
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                {linkedinUrl ? (
                  <a href={linkedinUrl} target="_blank" rel="noreferrer" title="Open LinkedIn profile" className="group/li flex min-w-0 items-center gap-1 font-medium hover:text-brand hover:underline underline-offset-4">
                    <span className="truncate">{a.display_name ?? "LinkedIn account"}</span>
                    <ExternalLink className="size-3.5 shrink-0 text-muted-foreground group-hover/li:text-brand" />
                  </a>
                ) : <span className="truncate font-medium">{a.display_name ?? "LinkedIn account"}</span>}
                {isPrimary && (
                  <Tooltip>
                    <TooltipTrigger asChild><Star className="size-3.5 shrink-0 fill-current text-warning" aria-label="Primary sender" /></TooltipTrigger>
                    <TooltipContent className="max-w-64">Primary sender: when several teammates are already connected to a lead, this account messages them whenever it can send.</TooltipContent>
                  </Tooltip>
                )}
              </div>
              <p className="truncate text-xs text-muted-foreground" title={a.headline ?? undefined}>{a.headline ?? a.public_identifier ?? a.unipile_account_id}</p>
              {restricted && (
                <Tooltip>
                  <TooltipTrigger asChild><p className="mt-0.5 inline-flex items-center gap-1 text-[11px] text-muted-foreground"><Filter className="size-3" /> Campaign & list contacts only</p></TooltipTrigger>
                  <TooltipContent className="max-w-64">Only people this account reaches through a campaign, or who are on its part of the imported network list, are saved. Its personal connections and chats stay out of the app.</TooltipContent>
                </Tooltip>
              )}
            </div>
          </div>
        </TableCell>
        <TableCell><AccountStatusBadge status={a.status} paused={a.is_paused} locked={a.is_locked} /></TableCell>
        <TableCell>
          {s && isWarmingUp(s) ? (
            <Tooltip>
              <TooltipTrigger className="text-left"><UsageCell used={u?.invites ?? 0} limit={effectiveInviteLimit(s)} note="Warming up" /></TooltipTrigger>
              <TooltipContent className="max-w-64">Warm-up is on: at most {WARMUP_FIRST_WEEK_INVITES} invitations a day in its first week and {WARMUP_SECOND_WEEK_INVITES} in its second. From {format(new Date(s.warmup_until!), "MMM d")} it uses its own limit of {s.daily_invite_limit}.</TooltipContent>
            </Tooltip>
          ) : <UsageCell used={u?.invites ?? 0} limit={s?.daily_invite_limit ?? 0} />}
        </TableCell>
        <TableCell><PendingCell account={a} cap={pendingCap} /></TableCell>
        <TableCell><UsageCell used={u?.messages ?? 0} limit={s?.daily_message_limit ?? 0} /></TableCell>
        <TableCell><UsageCell used={u?.total_actions ?? 0} limit={s?.daily_action_limit ?? 0} /></TableCell>
        <TableCell className={cn("text-sm", !healthy && "text-warning")}>{health}</TableCell>
        <TableCell className="whitespace-nowrap text-sm text-muted-foreground">{ago(a.last_success_at)}</TableCell>
        <TableCell className="text-sm tabular-nums">
          {view.activeCampaigns.length > 0 ? (
            <Tooltip>
              <TooltipTrigger className="underline decoration-dotted underline-offset-4">{view.activeCampaigns.length}</TooltipTrigger>
              <TooltipContent className="max-w-64">{view.activeCampaigns.map((c) => c.name).join(", ")}</TooltipContent>
            </Tooltip>
          ) : <span className="text-muted-foreground">0</span>}
        </TableCell>
        <TableCell>
          {s ? (
            <div className="text-sm">
              <span className="whitespace-nowrap tabular-nums">{s.window_start.slice(0, 5)}–{s.window_end.slice(0, 5)}</span>
              <p className="whitespace-nowrap text-xs text-muted-foreground" title={s.timezone}>{dayRange(s.working_days)} · {shortZone(s.timezone)}</p>
            </div>
          ) : <span className="text-muted-foreground">—</span>}
        </TableCell>
        <TableCell className="w-10 text-right">
          {canManage && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild><Button variant="ghost" size="icon-sm" aria-label="Account actions"><MoreHorizontal /></Button></DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={() => setSettingsOpen(true)}><Settings2 className="size-4" /> Limits & schedule</DropdownMenuItem>
                <DropdownMenuItem onSelect={checkPending} disabled={pending || !healthy}><RefreshCw className="size-4" /> Check pending invitations</DropdownMenuItem>
                <DropdownMenuItem onSelect={togglePrimary} disabled={pending}>{isPrimary ? <><StarOff className="size-4" /> Remove as primary sender</> : <><Star className="size-4" /> Make primary sender</>}</DropdownMenuItem>
                <DropdownMenuItem onSelect={toggleScope} disabled={pending}>{restricted ? <><FilterX className="size-4" /> Track all contacts</> : <><Filter className="size-4" /> Track campaign & list contacts only</>}</DropdownMenuItem>
                <DropdownMenuItem onSelect={togglePause} disabled={pending}>{a.is_paused ? <><Play className="size-4" /> Resume sending</> : <><Pause className="size-4" /> Pause sending</>}</DropdownMenuItem>
                {linkedinUrl && <DropdownMenuItem asChild><a href={linkedinUrl} target="_blank" rel="noreferrer"><ExternalLink className="size-4" /> View on LinkedIn</a></DropdownMenuItem>}
                {canAdmin && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem variant="destructive" onSelect={() => setRemoveOpen(true)}><Trash2 className="size-4" /> Remove from workspace</DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
      {s && <AccountSettingsDialog open={settingsOpen} onOpenChange={setSettingsOpen} accountName={a.display_name ?? "Account"} settings={s} />}
      <AlertDialog open={removeOpen} onOpenChange={setRemoveOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {a.display_name ?? "this account"}?</AlertDialogTitle>
            <AlertDialogDescription>
              All pending campaign actions for this account stop immediately and it&apos;s signed out and deleted in Unipile. Its conversations stay in the Unibox history. Prospects assigned to it are not moved to other accounts automatically. To use it again, connect it again.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-white hover:bg-destructive/90"
              onClick={() => start(async () => { const r = await disconnectAccount({ accountId: a.id }); if (!r.ok) toast.error(r.error); else if (r.data.unipileDeleted) toast.success("Account removed"); else toast.warning("Account removed here, but it couldn't be deleted in Unipile. Delete it in the Unipile dashboard."); })}
            >
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
        </TableCell>
      </TableRow>

      {alert && (
        <TableRow className="hover:bg-transparent">
          <TableCell colSpan={COLS} className="pt-0 pb-3 whitespace-normal">
            <div className="flex items-center gap-2.5 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-sm">
              <CircleAlert className="size-4 shrink-0" />
              <p className="min-w-0 flex-1">
                {blocked ? (
                  <>
                    <span className="font-medium">{a.is_locked ? "Unipile subscription inactive for this account" : needsReauth ? "Authentication required" : "Sending paused"}</span>
                    <span className="text-muted-foreground">
                      {" · "}
                      {needsReauth ? "Campaign actions for this account are stopped until it is reconnected." : a.paused_reason ?? "Resume to continue campaign activity."}
                      {a.status_reason ? ` (${a.status_reason})` : ""}
                    </span>
                  </>
                ) : (
                  <>
                    <span className="font-medium">{a.pending_invites_count} pending invitations</span>
                    <span className="text-muted-foreground">
                      {" · "}New connection requests are on hold until this account is under {pendingCap}. Messages keep sending.
                      {s?.auto_withdraw_after_days
                        ? ` Withdrawing invitations older than ${s.auto_withdraw_after_days} days, up to ${s.daily_withdraw_limit} a day.`
                        : a.pending_invites_stale
                          ? ` ${a.pending_invites_stale} are older than ${STALE_INVITE_DAYS} days: turn on "Withdraw old invitations" in Limits & schedule, or set campaigns to withdraw after a few days.`
                          : ""}
                    </span>
                  </>
                )}
              </p>
              {canManage && needsReauth && <CopyReconnectLinkButton accountId={a.id} name={a.display_name} />}
              {canManage && needsReauth && <ConnectAccountButton reconnectId={a.id} size="sm" variant="outline" />}
              {canManage && !needsReauth && a.is_paused && <Button size="sm" variant="outline" onClick={togglePause} disabled={pending}><Play /> Resume</Button>}
              {canManage && !blocked && pendingOver && <Button size="sm" variant="outline" onClick={checkPending} disabled={pending}><RefreshCw /> Check again</Button>}
            </div>
          </TableCell>
        </TableRow>
      )}

      {open && hasDetails && (
        <TableRow className="bg-muted/30 hover:bg-muted/30">
          <TableCell />
          <TableCell colSpan={COLS - 1} className="py-3 whitespace-normal">
            <div className="grid max-w-4xl gap-6 sm:grid-cols-2">
              {view.recent.length > 0 && (
                <div className="space-y-1">
                  <p className="text-xs font-medium">Recent activity</p>
                  <ul className="space-y-0.5">
                    {view.recent.map((r) => (
                      <li key={r.id} className="flex justify-between gap-3 text-xs text-muted-foreground">
                        <span>{ACTION_LABEL[r.action] ?? r.action} · <span className={r.outcome === "failure" ? "text-destructive" : r.outcome === "simulated" ? "text-warning" : ""}>{r.outcome}</span></span>
                        <span>{ago(r.created_at)}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
              {view.errors.length > 0 && (
                <div className="min-w-0 space-y-1">
                  <p className="text-xs font-medium text-destructive">Recent errors</p>
                  {view.errors.map((e) => <p key={e.id} className="truncate text-xs text-muted-foreground" title={e.error}>{ago(e.created_at)} · {e.error}</p>)}
                </div>
              )}
            </div>
          </TableCell>
        </TableRow>
      )}
    </>
  );
}

export function AccountsTable({ views, canManage, canAdmin, primaryId }: { views: AccountView[]; canManage: boolean; canAdmin: boolean; primaryId: string | null }) {
  return (
    <div className="overflow-x-auto rounded-xl border bg-card">
      <Table>
        <TableHeader>
          <TableRow className="text-xs hover:bg-transparent [&>th]:font-normal [&>th]:whitespace-nowrap [&>th]:text-muted-foreground">
            <TableHead />
            <TableHead>Account</TableHead>
            <TableHead>Status</TableHead>
            <TableHead>Invites today</TableHead>
            <TableHead>Pending invites</TableHead>
            <TableHead>Messages today</TableHead>
            <TableHead>All actions</TableHead>
            <TableHead>Health</TableHead>
            <TableHead>Last success</TableHead>
            <TableHead>Campaigns</TableHead>
            <TableHead>Sending hours</TableHead>
            <TableHead />
          </TableRow>
        </TableHeader>
        <TableBody>
          {views.map((v) => <AccountRow key={v.account.id} view={v} canManage={canManage} canAdmin={canAdmin} isPrimary={v.account.id === primaryId} />)}
        </TableBody>
      </Table>
    </div>
  );
}

function UsageCell({ used, limit, note }: { used: number; limit: number; note?: string }) {
  const pct = limit > 0 ? Math.min(100, Math.round((used / limit) * 100)) : 100;
  const tone = pct >= 100 ? "bg-destructive" : pct >= 80 ? "bg-warning" : "bg-brand";
  return (
    <div className="w-20 space-y-1">
      <p className="text-sm tabular-nums"><span className="font-medium">{used}</span><span className="text-muted-foreground"> / {limit}</span></p>
      <div className="h-1 overflow-hidden rounded-full bg-muted"><div className={cn("h-full rounded-full", tone)} style={{ width: `${pct}%` }} /></div>
      {note && <p className="text-xs text-muted-foreground">{note}</p>}
    </div>
  );
}

/** Pending invitations against the account's cap, with the stale count and when it was read. */
function PendingCell({ account: a, cap }: { account: LinkedInAccount; cap: number }) {
  const level = pendingInviteLevel(a.pending_invites_count, cap);
  if (level === "unknown") {
    return (
      <Tooltip>
        <TooltipTrigger className="text-left text-sm text-muted-foreground">Not checked</TooltipTrigger>
        <TooltipContent className="max-w-64">Read from LinkedIn every few hours during sending hours. Use Check pending invitations in the menu to read it now.</TooltipContent>
      </Tooltip>
    );
  }
  const count = a.pending_invites_count ?? 0;
  const pct = cap > 0 ? Math.min(100, Math.round((count / cap) * 100)) : 0;
  const tone = level === "over" ? "bg-destructive" : level === "high" ? "bg-warning" : "bg-brand";
  return (
    <Tooltip>
      <TooltipTrigger className="w-24 space-y-1 text-left">
        <p className="text-sm tabular-nums">
          <span className={cn("font-medium", level === "over" && "text-destructive", level === "high" && "text-warning")}>{count}</span>
          <span className="text-muted-foreground">{cap > 0 ? ` / ${cap}` : ""}</span>
        </p>
        {cap > 0 && <div className="h-1 overflow-hidden rounded-full bg-muted"><div className={cn("h-full rounded-full", tone)} style={{ width: `${pct}%` }} /></div>}
        {(a.pending_invites_stale ?? 0) > 0 && <p className="text-xs text-muted-foreground">{a.pending_invites_stale} over {STALE_INVITE_DAYS}d</p>}
      </TooltipTrigger>
      <TooltipContent className="max-w-72">
        Connection requests waiting on LinkedIn.{" "}
        {cap > 0 ? `New requests wait at ${cap}; LinkedIn tends to restrict accounts with a large, old backlog.` : "No cap set for this account."}
        {a.pending_invites_oldest_at && ` Oldest sent ${format(new Date(a.pending_invites_oldest_at), "MMM d")}.`}
        {` Checked ${ago(a.pending_invites_checked_at)}.`}
      </TooltipContent>
    </Tooltip>
  );
}

// "Los Angeles" for "America/Los_Angeles" (the full zone is in the tooltip).
function shortZone(tz: string) {
  return (tz.split("/").pop() ?? tz).replace(/_/g, " ");
}

// "Mon–Fri" for a contiguous run, otherwise the short names.
function dayRange(days: number[]) {
  const d = [...days].sort((x, y) => x - y);
  if (d.length === 7) return "Every day";
  if (d.length > 2 && d.every((v, i) => i === 0 || v === d[i - 1] + 1)) return `${DAYS[d[0] - 1]}–${DAYS[d[d.length - 1] - 1]}`;
  return d.map((v) => DAYS[v - 1]).join(" ");
}
