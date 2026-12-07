"use client";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { MoreHorizontal, Pause, Play, UserMinus } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { AccountStatusBadge, Pill } from "@/components/status";
import { PersonAvatar } from "@/components/person-avatar";
import { Section } from "@/components/shell/page";
import type { LinkedInAccount } from "@/lib/db/types";
import { removeSender, setSenderPaused } from "../actions";

type SenderView = { account: LinkedInAccount; isPaused: boolean; assigned: number; invited: number; connected: number; replied: number; sent: number };

export function SendersPanel({ campaignId, senders, canManage }: { campaignId: string; senders: SenderView[]; canManage: boolean }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const [removing, setRemoving] = useState<SenderView | null>(null);
  const [reassign, setReassign] = useState("reassign");
  return (
    <Section title="Senders" description="Per-account activity in this campaign">
      {senders.length === 0 ? <p className="px-5 py-8 text-center text-sm text-muted-foreground">No senders. Edit the campaign to add LinkedIn accounts.</p> : (
        <div className="overflow-x-auto">
          <table className="w-full text-sm">
            <thead className="text-xs text-muted-foreground">
              <tr className="border-b"><th className="px-5 py-2 text-left font-medium">Account</th><th className="px-3 text-right font-medium">Assigned</th><th className="px-3 text-right font-medium">Invited</th><th className="px-3 text-right font-medium">Connected</th><th className="px-3 text-right font-medium">Replied</th><th className="w-10" /></tr>
            </thead>
            <tbody>
              {senders.map((s) => (
                <tr key={s.account.id} className="border-b last:border-0">
                  <td className="px-5 py-2.5">
                    <div className="flex items-center gap-2.5">
                      <PersonAvatar name={s.account.display_name} src={s.account.avatar_url} className="size-7" />
                      <span className="font-medium">{s.account.display_name ?? "Account"}</span>
                      {s.isPaused ? <Pill tone="amber">Paused here</Pill> : <AccountStatusBadge status={s.account.status} paused={s.account.is_paused} locked={s.account.is_locked} />}
                    </div>
                  </td>
                  <td className="px-3 text-right tabular-nums">{s.assigned}</td>
                  <td className="px-3 text-right tabular-nums">{s.invited}</td>
                  <td className="px-3 text-right tabular-nums">{s.connected}</td>
                  <td className="px-3 text-right tabular-nums">{s.replied}</td>
                  <td className="pr-3">
                    {canManage && (
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild><Button variant="ghost" size="icon-sm" aria-label="Sender actions"><MoreHorizontal /></Button></DropdownMenuTrigger>
                        <DropdownMenuContent align="end">
                          <DropdownMenuItem disabled={pending} onSelect={() => start(async () => { const r = await setSenderPaused({ id: campaignId, accountId: s.account.id, paused: !s.isPaused }); if (!r.ok) toast.error(r.error); router.refresh(); })}>
                            {s.isPaused ? <><Play className="size-4" /> Resume in this campaign</> : <><Pause className="size-4" /> Pause in this campaign</>}
                          </DropdownMenuItem>
                          <DropdownMenuItem variant="destructive" onSelect={() => setRemoving(s)}><UserMinus className="size-4" /> Remove sender</DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      <Dialog open={!!removing} onOpenChange={(o) => !o && setRemoving(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Remove {removing?.account.display_name ?? "sender"}?</DialogTitle>
            <DialogDescription>Pending actions from this account stop. Prospects it already contacted stay with it and are paused.</DialogDescription>
          </DialogHeader>
          <RadioGroup value={reassign} onValueChange={setReassign} className="gap-3">
            <label className="flex items-start gap-3 rounded-lg border p-3"><RadioGroupItem value="reassign" className="mt-0.5" /><span><span className="block text-sm font-medium">Split them across the other senders</span><span className="text-xs text-muted-foreground">With round robin, the leads nobody has contacted yet are re-split evenly.</span></span></label>
            <label className="flex items-start gap-3 rounded-lg border p-3"><RadioGroupItem value="pause" className="mt-0.5" /><span><span className="block text-sm font-medium">Pause its uncontacted prospects</span><span className="text-xs text-muted-foreground">You can reassign them manually later.</span></span></label>
          </RadioGroup>
          <DialogFooter>
            <Button variant="outline" onClick={() => setRemoving(null)}>Cancel</Button>
            <Button variant="destructive" disabled={pending} onClick={() => start(async () => {
              const r = await removeSender({ id: campaignId, accountId: removing!.account.id, reassign: reassign === "reassign" });
              if (r.ok) toast.success("Sender removed"); else toast.error(r.error);
              setRemoving(null);
              router.refresh();
            })}>Remove sender</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Section>
  );
}
