"use client";
import { useTransition } from "react";
import Link from "next/link";
import { formatDistanceToNowStrict } from "date-fns";
import { Ban, Hourglass, Loader2, MessageSquare, SkipForward } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { overrideHeldPlay } from "@/app/(app)/drafts/actions";
import type { Play } from "@/lib/intel/insights";
import type { Assessment } from "@/lib/campaigns/recruiter-brain-assessment";
import { AssessmentLine } from "./assessment";

export type HeldView = {
  id: string;
  play: "wait" | "skip" | "suppress";
  reason: string | null;
  revisitAt: string | null;
  createdAt: string;
  prospectName: string;
  /** The lead's LinkedIn profile. */
  prospectUrl?: string | null;
  prospectLine: string | null;
  campaign: { id: string; name: string } | null;
  /** Held on a hand-off step ("RecruiterBrain checks first"): pitching means handing them off. */
  handoff?: boolean;
  /** RecruiterBrain's fit and timing behind the decision. */
  assessment?: Assessment | null;
};

/** Leads RecruiterBrain decided not to message for now, with a way to write to them anyway (or undo a suppression). */
export function HeldBack({ items, canReview }: { items: HeldView[]; canReview: boolean }) {
  return (
    <div className="divide-y rounded-xl border bg-card">
      {items.map((h) => <Row key={h.id} h={h} canReview={canReview} />)}
    </div>
  );
}

function Row({ h, canReview }: { h: HeldView; canReview: boolean }) {
  const [pending, start] = useTransition();
  const override = (play: Play) =>
    start(async () => {
      const r = await overrideHeldPlay({ decisionId: h.id, play });
      if (!r.ok) return void toast.error(r.error ?? "Something went wrong");
      toast.success(r.data.message);
    });
  const Icon = h.play === "wait" ? Hourglass : h.play === "suppress" ? Ban : SkipForward;
  return (
    <div className="flex flex-wrap items-start gap-3 px-4 py-3 text-sm">
      <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
      <div className="min-w-0 flex-1 space-y-0.5">
        <p>
          {h.prospectUrl ? (
            <a href={h.prospectUrl} target="_blank" rel="noopener noreferrer" className="font-medium underline-offset-2 hover:text-brand hover:underline">{h.prospectName}</a>
          ) : (
            <span className="font-medium">{h.prospectName}</span>
          )}
          {h.prospectLine && <span className="text-xs text-muted-foreground"> · {h.prospectLine}</span>}
        </p>
        <p className="text-xs text-muted-foreground">
          {h.play === "wait" ? <>Waiting{h.revisitAt ? <> until {new Date(h.revisitAt).toLocaleDateString()}</> : null}</> : h.play === "suppress" ? "Suppressed everywhere (asked not to be contacted)" : "Skipped"}
          {h.campaign ? <> · <Link href={`/campaigns/${h.campaign.id}`} className="underline-offset-2 hover:underline">{h.campaign.name}</Link></> : null}
          {" · "}decided {formatDistanceToNowStrict(new Date(h.createdAt), { addSuffix: true })}
        </p>
        {h.reason && <p className="text-xs">{h.reason}</p>}
        <AssessmentLine assessment={h.assessment} />
      </div>
      {canReview && (
        <div className="flex shrink-0 gap-1.5">
          <Button size="sm" variant="outline" disabled={pending} onClick={() => override("check_in")}>
            {pending ? <Loader2 className="animate-spin" /> : <MessageSquare />} {h.play === "suppress" ? "Undo and check in" : "Check in anyway"}
          </Button>
          <Button size="sm" variant="ghost" disabled={pending} onClick={() => override("pitch")}>{h.play === "suppress" ? (h.handoff ? "Undo and hand off" : "Undo and pitch") : h.handoff ? "Hand off anyway" : "Pitch anyway"}</Button>
        </div>
      )}
    </div>
  );
}
