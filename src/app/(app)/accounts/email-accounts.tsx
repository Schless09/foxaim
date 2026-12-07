"use client";
import { useState, useTransition } from "react";
import { formatDistanceToNowStrict } from "date-fns";
import { ChevronRight, CircleAlert, Mail, MoreHorizontal, Pause, Play, Plus, RefreshCw, Settings2, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Field, FormError } from "@/components/forms";
import { AccountStatusBadge } from "@/components/status";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { COMMON_TIMEZONES } from "@/lib/engine/window";
import type { EmailAccount } from "@/lib/db/types";
import { connectEmailAccount, reconnectEmailAccount, removeEmailAccount, setEmailAccountPaused, updateEmailAccountSettings } from "./actions";

export type EmailAccountView = {
  account: EmailAccount;
  sentToday: number;
  campaigns: { id: string; name: string }[];
  recent: { id: number; outcome: string; created_at: string; subject: string | null }[];
};

const PROVIDER_LABEL: Record<string, string> = { google: "Google", outlook: "Microsoft", imap: "IMAP" };
const EMAIL_COLS = 8;
const ago = (d?: string | null) => (d ? formatDistanceToNowStrict(new Date(d), { addSuffix: true }) : "Never");

export function ConnectEmailButton({ reconnectId, size = "default", variant = "outline" }: { reconnectId?: string; size?: "default" | "sm"; variant?: "default" | "outline" }) {
  const [pending, start] = useTransition();
  return (
    <Button
      size={size}
      variant={variant}
      disabled={pending}
      onClick={() =>
        start(async () => {
          const r = reconnectId ? await reconnectEmailAccount({ emailAccountId: reconnectId }) : await connectEmailAccount({});
          if (!r.ok) return void toast.error(r.error);
          window.location.href = r.data.link; // Unipile hosted auth (Google, Microsoft or IMAP)
        })
      }
    >
      {reconnectId ? <RefreshCw /> : <Plus />}
      {pending ? "Opening secure login…" : reconnectId ? "Reconnect" : "Connect email"}
    </Button>
  );
}

function EmailAccountRow({ view, canManage, canAdmin }: { view: EmailAccountView; canManage: boolean; canAdmin: boolean }) {
  const a = view.account;
  const [open, setOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [removeOpen, setRemoveOpen] = useState(false);
  const [pending, start] = useTransition();
  const needsReauth = ["disconnected", "errored", "partial"].includes(a.status);

  const togglePause = () =>
    start(async () => {
      const r = await setEmailAccountPaused({ emailAccountId: a.id, paused: !a.is_paused });
      if (r.ok) toast.success(a.is_paused ? "Email sending resumed" : "Mailbox paused; campaign emails are on hold");
      else toast.error(r.error);
    });

  const hasDetails = view.recent.length > 0 || !!a.last_error;
  const alert = needsReauth || a.is_paused;
  const pct = a.daily_email_limit > 0 ? Math.min(100, Math.round((view.sentToday / a.daily_email_limit) * 100)) : 100;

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
        <TableCell className="max-w-80">
          <div className="flex items-center gap-3">
            <div className="grid size-8 shrink-0 place-items-center rounded-full bg-brand/10 text-brand"><Mail className="size-4" /></div>
            <div className="min-w-0">
              <p className="truncate font-medium">{a.email_address ?? a.display_name ?? "Email account"}</p>
              <p className="truncate text-xs text-muted-foreground">{PROVIDER_LABEL[a.provider] ?? a.provider}{a.display_name && a.display_name !== a.email_address ? ` · ${a.display_name}` : ""}</p>
            </div>
          </div>
        </TableCell>
        <TableCell><AccountStatusBadge status={a.status} paused={a.is_paused} /></TableCell>
        <TableCell>
          <div className="w-24 space-y-1">
            <p className="text-sm tabular-nums"><span className="font-medium">{view.sentToday}</span><span className="text-muted-foreground"> / {a.daily_email_limit}</span></p>
            <div className="h-1 overflow-hidden rounded-full bg-muted"><div className={cn("h-full rounded-full", pct >= 100 ? "bg-destructive" : pct >= 80 ? "bg-warning" : "bg-brand")} style={{ width: `${pct}%` }} /></div>
          </div>
        </TableCell>
        <TableCell className="text-sm text-muted-foreground">{ago(a.last_success_at)}</TableCell>
        <TableCell className="text-sm tabular-nums">{Math.round(a.min_interval_seconds / 60 * 10) / 10}–{Math.round(a.max_interval_seconds / 60 * 10) / 10} min</TableCell>
        <TableCell className="text-sm tabular-nums">
          {view.campaigns.length > 0 ? (
            <Tooltip>
              <TooltipTrigger className="underline decoration-dotted underline-offset-4">{view.campaigns.length}</TooltipTrigger>
              <TooltipContent className="max-w-64">{view.campaigns.map((c) => c.name).join(", ")}</TooltipContent>
            </Tooltip>
          ) : <span className="text-muted-foreground">0</span>}
        </TableCell>
        <TableCell className="w-10 text-right">
          {canManage && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild><Button variant="ghost" size="icon-sm" aria-label="Email account actions"><MoreHorizontal /></Button></DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={() => setSettingsOpen(true)}><Settings2 className="size-4" /> Limits & pacing</DropdownMenuItem>
                <DropdownMenuItem onSelect={togglePause} disabled={pending}>{a.is_paused ? <><Play className="size-4" /> Resume sending</> : <><Pause className="size-4" /> Pause sending</>}</DropdownMenuItem>
                {canAdmin && (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem variant="destructive" onSelect={() => setRemoveOpen(true)}><Trash2 className="size-4" /> Remove from workspace</DropdownMenuItem>
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
      <EmailSettingsDialog open={settingsOpen} onOpenChange={setSettingsOpen} account={a} />
      <AlertDialog open={removeOpen} onOpenChange={setRemoveOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {a.email_address ?? "this mailbox"}?</AlertDialogTitle>
            <AlertDialogDescription>
              Campaigns using it stop sending email steps, and it&apos;s disconnected and deleted in Unipile. Prospects waiting for an email are put on hold until you pick another mailbox in the campaign. LinkedIn steps are not affected.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-white hover:bg-destructive/90"
              onClick={() => start(async () => { const r = await removeEmailAccount({ emailAccountId: a.id }); if (!r.ok) toast.error(r.error); else if (r.data.unipileDeleted) toast.success("Mailbox removed"); else toast.warning("Mailbox removed here, but it couldn't be deleted in Unipile. Delete it in the Unipile dashboard."); })}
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
          <TableCell colSpan={EMAIL_COLS} className="pt-0 pb-3 whitespace-normal">
            <div className="flex items-center gap-2.5 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-sm">
              <CircleAlert className="size-4 shrink-0" />
              <p className="min-w-0 flex-1">
                <span className="font-medium">{needsReauth ? "Authentication required" : "Sending paused"}</span>
                <span className="text-muted-foreground"> · {needsReauth ? "Campaign emails from this mailbox are on hold until it is reconnected." : "Campaign emails wait until you resume."}{a.status_reason ? ` (${a.status_reason})` : ""}</span>
              </p>
              {canManage && needsReauth && <ConnectEmailButton reconnectId={a.id} size="sm" />}
              {canManage && !needsReauth && a.is_paused && <Button size="sm" variant="outline" onClick={togglePause} disabled={pending}><Play /> Resume</Button>}
            </div>
          </TableCell>
        </TableRow>
      )}

      {open && hasDetails && (
        <TableRow className="bg-muted/30 hover:bg-muted/30">
          <TableCell />
          <TableCell colSpan={EMAIL_COLS - 1} className="py-3 whitespace-normal">
            <div className="max-w-2xl space-y-2">
              {a.last_error && <p className="truncate text-xs text-destructive" title={a.last_error}>Last error {ago(a.last_error_at)} · {a.last_error}</p>}
              {view.recent.length > 0 && (
                <ul className="space-y-0.5">
                  {view.recent.map((r) => (
                    <li key={r.id} className="flex justify-between gap-3 text-xs text-muted-foreground">
                      <span className="truncate">{r.subject ?? "Email"} · <span className={r.outcome === "failure" ? "text-destructive" : r.outcome === "simulated" ? "text-warning" : ""}>{r.outcome}</span></span>
                      <span className="shrink-0">{ago(r.created_at)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </TableCell>
        </TableRow>
      )}
    </>
  );
}

export function EmailAccountsTable({ views, canManage, canAdmin }: { views: EmailAccountView[]; canManage: boolean; canAdmin: boolean }) {
  return (
    <div className="overflow-x-auto rounded-xl border bg-card">
      <Table>
        <TableHeader>
          <TableRow className="text-xs hover:bg-transparent [&>th]:font-normal [&>th]:text-muted-foreground">
            <TableHead />
            <TableHead>Mailbox</TableHead>
            <TableHead>Status</TableHead>
            <TableHead>Emails today</TableHead>
            <TableHead>Last sent</TableHead>
            <TableHead>Pacing</TableHead>
            <TableHead>Campaigns</TableHead>
            <TableHead />
          </TableRow>
        </TableHeader>
        <TableBody>
          {views.map((v) => <EmailAccountRow key={v.account.id} view={v} canManage={canManage} canAdmin={canAdmin} />)}
        </TableBody>
      </Table>
    </div>
  );
}

function EmailSettingsDialog({ open, onOpenChange, account }: { open: boolean; onOpenChange: (o: boolean) => void; account: EmailAccount }) {
  const [v, setV] = useState({ daily_email_limit: account.daily_email_limit, min_interval_seconds: account.min_interval_seconds, max_interval_seconds: account.max_interval_seconds, timezone: account.timezone });
  const [errors, setErrors] = useState<Record<string, string[]>>({});
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const zones = COMMON_TIMEZONES.includes(v.timezone) ? COMMON_TIMEZONES : [v.timezone, ...COMMON_TIMEZONES];
  const num = (k: "daily_email_limit" | "min_interval_seconds" | "max_interval_seconds", label: string, hint?: string) => (
    <Field label={label} error={errors[k]?.[0]} hint={hint}>
      <Input type="number" min={0} value={v[k]} onChange={(e) => setV({ ...v, [k]: Number(e.target.value) })} />
    </Field>
  );
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Limits & pacing · {account.email_address ?? "Mailbox"}</DialogTitle>
          <DialogDescription>Shared by every campaign that sends from this mailbox. Emails also only go out inside each campaign&apos;s sending window.</DialogDescription>
        </DialogHeader>
        <FormError message={error} />
        <div className="grid gap-3 sm:grid-cols-3">
          {num("daily_email_limit", "Emails per day", "Recommended: 30–80")}
          {num("min_interval_seconds", "Min gap (s)")}
          {num("max_interval_seconds", "Max gap (s)")}
        </div>
        <Field label="Day boundary timezone" hint="When the daily counter resets.">
          <Select value={v.timezone} onValueChange={(tz) => setV({ ...v, timezone: tz })}>
            <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
            <SelectContent>{zones.map((z) => <SelectItem key={z} value={z}>{z}</SelectItem>)}</SelectContent>
          </Select>
        </Field>
        <DialogFooter>
          <Button variant="ghost" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button
            disabled={pending}
            onClick={() =>
              start(async () => {
                setError(null);
                const r = await updateEmailAccountSettings({ emailAccountId: account.id, ...v });
                if (!r.ok) {
                  setError(r.error);
                  setErrors(r.fieldErrors ?? {});
                  return;
                }
                toast.success("Saved");
                onOpenChange(false);
              })
            }
          >
            {pending ? "Saving…" : "Save"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
