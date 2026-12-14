"use client";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Field, FormError } from "@/components/forms";
import { DayPicker } from "@/components/day-picker";
import type { AccountSettings } from "@/lib/db/types";
import { COMMON_TIMEZONES } from "@/lib/engine/window";
import { isWarmingUp, WARMUP_FIRST_WEEK_INVITES, WARMUP_SECOND_WEEK_INVITES } from "@/lib/engine/warmup";
import { Switch } from "@/components/ui/switch";
import { format } from "date-fns";
import { DEFAULT_AUTO_WITHDRAW_DAYS, DEFAULT_DAILY_WITHDRAW_LIMIT, MIN_AUTO_WITHDRAW_DAYS } from "@/lib/accounts/pending-invites";
import { updateAccountSettings } from "./actions";

type NumKey = "daily_invite_limit" | "daily_message_limit" | "daily_inmail_limit" | "daily_profile_visit_limit" | "daily_action_limit" | "min_interval_seconds" | "max_interval_seconds" | "cooldown_after_actions" | "cooldown_minutes" | "max_pending_invites" | "auto_withdraw_after_days" | "daily_withdraw_limit";

export function AccountSettingsDialog({ open, onOpenChange, accountName, settings }: { open: boolean; onOpenChange: (o: boolean) => void; accountName: string; settings: AccountSettings }) {
  const [v, setV] = useState({
    ...settings,
    window_start: settings.window_start.slice(0, 5),
    window_end: settings.window_end.slice(0, 5),
    auto_withdraw_after_days: settings.auto_withdraw_after_days ?? 0,
    daily_withdraw_limit: settings.daily_withdraw_limit ?? DEFAULT_DAILY_WITHDRAW_LIMIT,
  });
  const autoWithdraw = v.auto_withdraw_after_days > 0;
  const warming = isWarmingUp(settings);
  const [warmup, setWarmup] = useState(warming);
  const [errors, setErrors] = useState<Record<string, string[]>>({});
  const [error, setError] = useState<string | null>(null);
  const [pending, start] = useTransition();
  const num = (k: NumKey, label: string, hint?: string) => (
    <Field label={label} error={errors[k]?.[0]} hint={hint}>
      <Input type="number" min={0} value={v[k]} onChange={(e) => setV({ ...v, [k]: Number(e.target.value) })} />
    </Field>
  );
  const zones = COMMON_TIMEZONES.includes(v.timezone) ? COMMON_TIMEZONES : [v.timezone, ...COMMON_TIMEZONES];
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[90svh] overflow-y-auto sm:max-w-2xl">
        <DialogHeader>
          <DialogTitle>Limits & schedule · {accountName}</DialogTitle>
          <DialogDescription>Applied to every campaign that uses this account. These are conservative safeguards, not guarantees of what LinkedIn allows.</DialogDescription>
        </DialogHeader>
        <FormError message={error} />
        <div className="space-y-6">
          <fieldset className="space-y-3">
            <legend className="text-sm font-medium">Daily ceilings</legend>
            <div className="grid gap-3 sm:grid-cols-3">
              {num("daily_invite_limit", "Invitations", "Recommended: 10–25")}
              {num("daily_message_limit", "Messages")}
              {num("daily_action_limit", "All actions")}
              {num("daily_profile_visit_limit", "Profile visits")}
              {num("daily_inmail_limit", "InMails")}
              {num("max_pending_invites", "Max pending invitations", "New invitations wait at this many. 0: no cap")}
            </div>
            <div className="flex items-start justify-between gap-4 rounded-md border p-3">
              <div className="space-y-0.5">
                <label htmlFor="warmup" className="text-sm font-medium">Warm up this account</label>
                <p className="text-xs text-muted-foreground">
                  For a new or rarely used LinkedIn profile: at most {WARMUP_FIRST_WEEK_INVITES} invitations a day for a week, then {WARMUP_SECOND_WEEK_INVITES} for a week, then the limit above.
                  {warming && settings.warmup_until && ` Warming up until ${format(new Date(settings.warmup_until), "MMM d")}.`}
                </p>
              </div>
              <Switch id="warmup" checked={warmup} onCheckedChange={setWarmup} />
            </div>
            <div className="space-y-3 rounded-md border p-3">
              <div className="flex items-start justify-between gap-4">
                <div className="space-y-0.5">
                  <label htmlFor="auto-withdraw" className="text-sm font-medium">Withdraw old invitations</label>
                  <p className="text-xs text-muted-foreground">
                    Withdraws pending invitations older than the age below, oldest first, including ones not sent by a campaign. Paced like any other action and counted in All actions. LinkedIn won&apos;t let you invite the same person again for about 3 weeks after.
                  </p>
                </div>
                <Switch
                  id="auto-withdraw"
                  checked={autoWithdraw}
                  onCheckedChange={(on) => setV({ ...v, auto_withdraw_after_days: on ? DEFAULT_AUTO_WITHDRAW_DAYS : 0 })}
                />
              </div>
              {autoWithdraw && (
                <div className="grid gap-3 sm:grid-cols-2">
                  {num("auto_withdraw_after_days", "Older than (days)", `At least ${MIN_AUTO_WITHDRAW_DAYS}`)}
                  {num("daily_withdraw_limit", "Withdrawals a day", "Varies by up to 20% each day (100: 80 to 120). Up to 100")}
                </div>
              )}
            </div>
          </fieldset>
          <fieldset className="space-y-3">
            <legend className="text-sm font-medium">Working hours</legend>
            <DayPicker value={v.working_days} onChange={(d) => setV({ ...v, working_days: d })} />
            {errors.working_days && <p className="text-xs text-destructive">{errors.working_days[0]}</p>}
            <div className="grid gap-3 sm:grid-cols-3">
              <Field label="Start" error={errors.window_start?.[0]}><Input type="time" value={v.window_start} onChange={(e) => setV({ ...v, window_start: e.target.value })} /></Field>
              <Field label="End" error={errors.window_end?.[0]}><Input type="time" value={v.window_end} onChange={(e) => setV({ ...v, window_end: e.target.value })} /></Field>
              <Field label="Timezone" error={errors.timezone?.[0]}>
                <Select value={v.timezone} onValueChange={(tz) => setV({ ...v, timezone: tz })}>
                  <SelectTrigger className="w-full"><SelectValue /></SelectTrigger>
                  <SelectContent>{zones.map((z) => <SelectItem key={z} value={z}>{z}</SelectItem>)}</SelectContent>
                </Select>
              </Field>
            </div>
          </fieldset>
          <fieldset className="space-y-3">
            <legend className="text-sm font-medium">Pacing</legend>
            <div className="grid gap-3 sm:grid-cols-2">
              {num("min_interval_seconds", "Min seconds between actions")}
              {num("max_interval_seconds", "Max seconds between actions", "A random interval within this range is used.")}
              {num("cooldown_after_actions", "Cooldown after N actions", "0 disables cooldowns")}
              {num("cooldown_minutes", "Cooldown length (minutes)")}
            </div>
          </fieldset>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
          <Button
            disabled={pending}
            onClick={() =>
              start(async () => {
                setError(null);
                const { account_id, workspace_id, warmup_until, ...rest } = v as AccountSettings & { updated_at?: string };
                void workspace_id;
                void warmup_until;
                delete (rest as { updated_at?: string }).updated_at;
                const r = await updateAccountSettings({ accountId: account_id, ...rest, ...(warmup !== warming ? { warmup } : {}) });
                if (!r.ok) {
                  setErrors(r.fieldErrors ?? {});
                  return setError(r.error);
                }
                toast.success("Settings saved");
                onOpenChange(false);
              })
            }
          >
            Save
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
