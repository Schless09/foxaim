"use client";
import { useRouter } from "next/navigation";
import { useTransition } from "react";
import { Archive, Pause, Play } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import type { CampaignStatus } from "@/lib/db/types";
import { archiveCampaign, launchCampaign, pauseCampaign } from "../actions";

export function CampaignControls({ id, status }: { id: string; status: CampaignStatus }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  const run = (fn: () => Promise<{ ok: boolean; error?: string }>, msg: string) =>
    start(async () => {
      const r = await fn();
      if (r.ok) toast.success(msg);
      else toast.error(r.error);
      router.refresh();
    });
  return (
    <>
      {status === "active" && <Button variant="outline" disabled={pending} onClick={() => run(() => pauseCampaign({ id }), "Campaign paused; pending actions stopped")}><Pause /> Pause</Button>}
      {status === "paused" && <Button disabled={pending} onClick={() => run(() => launchCampaign({ id }), "Campaign resumed")}><Play /> Resume</Button>}
      {status === "draft" && <Button disabled={pending} onClick={() => router.push(`/campaigns/${id}/edit?step=5`)}><Play /> Review & launch</Button>}
      {["completed", "paused", "draft"].includes(status) && (
        <Button variant="ghost" disabled={pending} onClick={() => { if (confirm(status === "draft" ? "Delete this draft?" : "Archive this campaign? Pending actions will stop.")) run(async () => { const r = await archiveCampaign({ id }); if (r.ok) router.push("/campaigns"); return r; }, status === "draft" ? "Draft deleted" : "Archived"); }}><Archive /> {status === "draft" ? "Delete" : "Archive"}</Button>
      )}
    </>
  );
}
