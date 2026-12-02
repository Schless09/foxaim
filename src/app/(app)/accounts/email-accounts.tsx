"use client";
import { useState, useTransition } from "react";
import { formatDistanceToNowStrict } from "date-fns";
import { CircleAlert, Mail, MoreHorizontal, Pause, Play, Plus, RefreshCw, Settings2, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Field, FormError } from "@/components/forms";
import { AccountStatusBadge } from "@/components/status";
import { UsageBar } from "@/components/usage-bar";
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

export function EmailAccountCard({ view, canManage, canAdmin }: { view: EmailAccountView; canManage: boolean; canAdmin: boolean }) {
  const a = view.account;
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

  return (
    <div className="flex flex-col rounded-xl border bg-card">
      <div className="flex items-start gap-3 p-5 pb-4">
        <div className="grid size-10 shrink-0 place-items-center rounded-full bg-brand/10 text-brand"><Mail className="size-5" /></div>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <h3 className="truncate font-medium">{a.email_address ?? a.display_name ?? "Email account"}</h3>
            <AccountStatusBadge status={a.status} paused={a.is_paused} />
          </div>
          <p className="truncate text-xs text-muted-foreground">{PROVIDER_LABEL[a.provider] ?? a.provider}{a.display_name && a.display_name !== a.email_address ? ` · ${a.display_name}` : ""}</p>
        </div>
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
      </div>

      {(needsReauth || a.is_paused) && (
        <div className="mx-5 mb-4 flex items-start gap-2.5 rounded-lg border border-warning/40 bg-warning/10 p-3 text-sm">
          <CircleAlert className="mt-0.5 size-4 shrink-0" />
          <div className="min-w-0 flex-1">
            <p className="font-medium">{needsReauth ? "Authentication required" : "Sending paused"}</p>
            <p className="text-xs text-muted-foreground">{needsReauth ? "Campaign emails from this mailbox are on hold until it is reconnected." : "Campaign emails wait until you resume."}{a.status_reason ? ` (${a.status_reason})` : ""}</p>
          </div>
          {canManage && needsReauth && <ConnectEmailButton reconnectId={a.id} size="sm" />}
          {canManage && !needsReauth && a.is_paused && <Button size="sm" variant="outline" onClick={togglePause} disabled={pending}><Play /> Resume</Button>}
        </div>
      )}

      <div className="px-5 pb-4">
        <UsageBar label="Emails today" used={view.sentToday} limit={a.daily_email_limit} />
      </div>

      <dl className="grid grid-cols-2 gap-x-4 gap-y-2 border-t px-5 py-4 text-xs sm:grid-cols-3">
        <div><dt className="text-muted-foreground">Last sent</dt><dd className="mt-0.5 font-medium">{ago(a.last_success_at)}</dd></div>
        <div><dt className="text-muted-foreground">Pacing</dt><dd className="mt-0.5 font-medium">{Math.round(a.min_interval_seconds / 60 * 10) / 10}–{Math.round(a.max_interval_seconds / 60 * 10) / 10} min</dd></div>
        <div>
          <dt className="text-muted-foreground">Used by</dt>
          <dd className="mt-0.5 truncate font-medium" title={view.campaigns.map((c) => c.name).join(", ")}>{view.campaigns.length ? `${view.campaigns.length} campaign${view.campaigns.length === 1 ? "" : "s"}` : "No campaigns"}</dd>
        </div>
      </dl>

      {(view.recent.length > 0 || a.last_error) && (
        <div className="mt-auto space-y-2 border-t px-5 py-4">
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
      )}

      <EmailSettingsDialog open={settingsOpen} onOpenChange={setSettingsOpen} account={a} />
      <AlertDialog open={removeOpen} onOpenChange={setRemoveOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Remove {a.email_address ?? "this mailbox"}?</AlertDialogTitle>
            <AlertDialogDescription>
              Campaigns using it stop sending email steps. Prospects waiting for an email are put on hold until you pick another mailbox in the campaign. LinkedIn steps are not affected.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction
              className="bg-destructive text-white hover:bg-destructive/90"
              onClick={() => start(async () => { const r = await removeEmailAccount({ emailAccountId: a.id }); if (r.ok) toast.success("Mailbox removed"); else toast.error(r.error); })}
            >
              Remove
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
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
