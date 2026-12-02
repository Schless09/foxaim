"use client";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTransition } from "react";
import { Handshake } from "lucide-react";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { splitFirstDegree } from "../actions";

/**
 * Shown when never-contacted prospects in a connection-request campaign are
 * already 1st-degree connections of a teammate: offers to move them into a
 * message-only campaign sent by the teammate who knows them.
 */
export function FirstDegreeBanner({ campaignId, count, teammates, stillSyncing, canManage }: { campaignId: string; count: number; teammates: string; stillSyncing: string[]; canManage: boolean }) {
  const router = useRouter();
  const [pending, start] = useTransition();
  return (
    <Alert className="mb-6">
      <Handshake />
      <AlertTitle>{count === 1 ? "1 prospect is" : `${count.toLocaleString()} prospects are`} already 1st connections of your team</AlertTitle>
      <AlertDescription>
        <p>
          Connected: {teammates}. Instead of a connection request, they can get a direct message from the teammate who knows them.
          {stillSyncing.length > 0 && ` Still importing connections for ${stillSyncing.join(", ")}, so there may be more.`}
        </p>
        {canManage && (
          <div className="mt-2 flex flex-wrap gap-2">
            <Button size="sm" disabled={pending} onClick={() => start(async () => {
              const r = await splitFirstDegree({ id: campaignId });
              if (!r.ok) {
                toast.error(r.error);
                return;
              }
              toast.success(`Moved ${r.data.moved} to “${r.data.name}”`, {
                description: "It's a draft: review the message, then launch it.",
                action: { label: "Open", onClick: () => router.push(`/campaigns/${r.data.campaignId}`) },
              });
              router.refresh();
            })}>Move to a message campaign</Button>
            <Button size="sm" variant="ghost" asChild><Link href={`/campaigns/${campaignId}?tab=prospects`}>Review prospects</Link></Button>
          </div>
        )}
      </AlertDescription>
    </Alert>
  );
}
