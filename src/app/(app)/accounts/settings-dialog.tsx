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
import { updateAccountSettings } from "./actions";

type NumKey = "daily_invite_limit" | "daily_message_limit" | "daily_inmail_limit" | "daily_profile_visit_limit" | "daily_action_limit" | "min_interval_seconds" | "max_interval_seconds" | "cooldown_after_actions" | "cooldown_minutes";

export function AccountSettingsDialog({ open, onOpenChange, accountName, settings }: { open: boolean; onOpenChange: (o: boolean) => void; accountName: string; settings: AccountSettings }) {
  const [v, setV] = useState({ ...settings, window_start: settings.window_start.slice(0, 5), window_end: settings.window_end.slice(0, 5) });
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
                const { account_id, workspace_id, ...rest } = v as AccountSettings & { updated_at?: string };
                void workspace_id;
                delete (rest as { updated_at?: string }).updated_at;
                const r = await updateAccountSettings({ accountId: account_id, ...rest });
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
