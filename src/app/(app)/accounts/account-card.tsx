"use client";
import { useState, useTransition } from "react";
import { formatDistanceToNowStrict } from "date-fns";
import { CircleAlert, ExternalLink, MoreHorizontal, Pause, Play, Settings2, Star, StarOff, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { AccountStatusBadge } from "@/components/status";
import { PersonAvatar } from "@/components/person-avatar";
import { UsageBar } from "@/components/usage-bar";
import type { AccountSettings, DailyUsage, LinkedInAccount } from "@/lib/db/types";
import { ConnectAccountButton } from "./connect-button";
import { AccountSettingsDialog } from "./settings-dialog";
import { disconnectAccount, setAccountPaused, setPrimarySender } from "./actions";

export type AccountView = {
  account: LinkedInAccount;
  settings: AccountSettings;
  usage: DailyUsage | null;
  activeCampaigns: { id: string; name: string }[];
  recent: { id: number; action: string; outcome: string; created_at: string }[];
  errors: { id: number; created_at: string; error: string }[];
};

const ACTION_LABEL: Record<string, string> = { connection_request: "Invitation", message: "Message", inmail: "InMail", profile_visit: "Profile visit", manual_message: "Reply" };
const DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const ago = (d?: string | null) => (d ? formatDistanceToNowStrict(new Date(d), { addSuffix: true }) : "Never");

export function AccountCard({ view, canManage, canAdmin, isPrimary = false }: { view: AccountView; canManage: boolean; canAdmin: boolean; isPrimary?: boolean }) {
  const { account: a, settings: s, usage: u } = view;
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

  return (
    <div className="flex flex-col rounded-xl border bg-card">
      <div className="flex items-start gap-3 p-5 pb-4">
        <PersonAvatar name={a.display_name} src={a.avatar_url} className="size-10" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h3 className="truncate font-medium">{a.display_name ?? "LinkedIn account"}</h3>
            <AccountStatusBadge status={a.status} paused={a.is_paused} locked={a.is_locked} />
            {isPrimary && (
              <Tooltip>
                <TooltipTrigger asChild><Badge variant="secondary" className="gap-1 font-normal"><Star className="size-3" /> Primary sender</Badge></TooltipTrigger>
                <TooltipContent className="max-w-64">When several teammates are already connected to a lead, this account messages them whenever it can send.</TooltipContent>
              </Tooltip>
            )}
          </div>
          <p className="truncate text-xs text-muted-foreground">{a.headline ?? a.public_identifier ?? a.unipile_account_id}</p>
        </div>
        {canManage && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild><Button variant="ghost" size="icon-sm" aria-label="Account actions"><MoreHorizontal /></Button></DropdownMenuTrigger>
            <DropdownMenuContent align="end">
              <DropdownMenuItem onSelect={() => setSettingsOpen(true)}><Settings2 className="size-4" /> Limits & schedule</DropdownMenuItem>
              <DropdownMenuItem onSelect={togglePrimary} disabled={pending}>{isPrimary ? <><StarOff className="size-4" /> Remove as primary sender</> : <><Star className="size-4" /> Make primary sender</>}</DropdownMenuItem>
              <DropdownMenuItem onSelect={togglePause} disabled={pending}>{a.is_paused ? <><Play className="size-4" /> Resume sending</> : <><Pause className="size-4" /> Pause sending</>}</DropdownMenuItem>
              {a.profile_url && <DropdownMenuItem asChild><a href={a.profile_url} target="_blank" rel="noreferrer"><ExternalLink className="size-4" /> View on LinkedIn</a></DropdownMenuItem>}
              {canAdmin && (
                <>
                  <DropdownMenuSeparator />
                  <DropdownMenuItem variant="destructive" onSelect={() => setRemoveOpen(true)}><Trash2 className="size-4" /> Remove from workspace</DropdownMenuItem>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </div>

      {(needsReauth || a.is_locked || a.is_paused) && (
        <div className="mx-5 mb-4 flex items-start gap-2.5 rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm">
          <CircleAlert className="mt-0.5 size-4 shrink-0" />
          <div className="min-w-0 flex-1">
            <p className="font-medium">
              {a.is_locked ? "Unipile subscription inactive for this account" : needsReauth ? "Authentication required" : "Sending paused"}
            </p>
            <p className="text-xs text-muted-foreground">
              {needsReauth ? "Campaign actions for this account are stopped until it is reconnected." : a.paused_reason ?? "Resume to continue campaign activity."}
              {a.status_reason ? ` (${a.status_reason})` : ""}
            </p>
          </div>
          {canManage && needsReauth && <ConnectAccountButton reconnectId={a.id} size="sm" variant="outline" />}
          {canManage && !needsReauth && a.is_paused && <Button size="sm" variant="outline" onClick={togglePause} disabled={pending}><Play /> Resume</Button>}
        </div>
      )}

      <div className="grid gap-3 px-5 pb-4 sm:grid-cols-3">
        <UsageBar label="Invitations today" used={u?.invites ?? 0} limit={s?.daily_invite_limit ?? 0} />
        <UsageBar label="Messages today" used={u?.messages ?? 0} limit={s?.daily_message_limit ?? 0} />
        <UsageBar label="All actions" used={u?.total_actions ?? 0} limit={s?.daily_action_limit ?? 0} />
      </div>

      <dl className="grid grid-cols-2 gap-x-4 gap-y-2 border-t px-5 py-4 text-xs sm:grid-cols-4">
        <div><dt className="text-muted-foreground">Health</dt><dd className="mt-0.5 font-medium">{healthy ? "Good" : needsReauth ? "Needs reconnect" : a.is_paused ? "Paused" : "Attention"}</dd></div>
        <div><dt className="text-muted-foreground">Last success</dt><dd className="mt-0.5 font-medium">{ago(a.last_success_at)}</dd></div>
        <div><dt className="text-muted-foreground">Active campaigns</dt><dd className="mt-0.5 font-medium">{view.activeCampaigns.length}</dd></div>
        <div>
          <dt className="text-muted-foreground">Sending hours</dt>
          <dd className="mt-0.5 font-medium">{s ? `${s.window_start.slice(0, 5)}–${s.window_end.slice(0, 5)}` : "—"}</dd>
          <dd className="truncate text-[11px] text-muted-foreground">{s ? `${s.working_days.map((d) => DAYS[d - 1]).join(" ")} · ${s.timezone}` : ""}</dd>
        </div>
      </dl>

      {(view.recent.length > 0 || view.errors.length > 0) && (
        <div className="mt-auto space-y-3 border-t px-5 py-4">
          {view.errors.length > 0 && (
            <div className="space-y-1">
              <p className="text-xs font-medium text-destructive">Recent errors</p>
              {view.errors.map((e) => <p key={e.id} className="truncate text-xs text-muted-foreground" title={e.error}>{ago(e.created_at)} · {e.error}</p>)}
            </div>
          )}
          {view.recent.length > 0 && (
            <div className="space-y-1">
              <p className="text-xs font-medium">Recent activity</p>
              <ul className="space-y-0.5">
                {view.recent.map((r) => (
                  <li key={r.id} className="flex justify-between text-xs text-muted-foreground">
                    <span>{ACTION_LABEL[r.action] ?? r.action} · <span className={r.outcome === "failure" ? "text-destructive" : r.outcome === "simulated" ? "text-warning" : ""}>{r.outcome}</span></span>
                    <span>{ago(r.created_at)}</span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      {s && <AccountSettingsDialog open={settingsOpen} onOpenChange={setSettingsOpen} accountName={a.display_name ?? "Account"} settings={s} />}
      <AlertDialog open={removeOpen} onOpenChange={setRemoveOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {a.display_name ?? "this account"}?</AlertDialogTitle>
            <AlertDialogDescription>
              All pending campaign actions for this account stop immediately. Its conversations stay in the Unibox history. Prospects assigned to it are not moved to other accounts automatically.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-white hover:bg-destructive/90"
              onClick={() => start(async () => { const r = await disconnectAccount({ accountId: a.id }); if (r.ok) toast.success("Account removed"); else toast.error(r.error); })}
            >
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
