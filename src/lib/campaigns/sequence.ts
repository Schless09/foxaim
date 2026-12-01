/** Sequence validation (pure, shared by the builder UI and server actions). */
import { validateSpintax } from "@/lib/spintax";
import type { StepAction } from "@/lib/db/types";

export type StepInput = { id?: string; action: StepAction; delay_minutes: number; body: string; subject?: string | null; template_id?: string | null };
export type SequenceIssue = { step: number | null; level: "error" | "warning"; message: string };

export const STEP_LABEL: Record<StepAction, string> = {
  connection_request: "Connection request",
  message: "Message",
  profile_visit: "Profile visit",
  inmail: "InMail",
};

export function validateSequence(steps: StepInput[], opts: { anySenderCanInmail?: boolean } = {}): SequenceIssue[] {
  const issues: SequenceIssue[] = [];
  if (steps.length === 0) issues.push({ step: null, level: "error", message: "Add at least one step." });
  if (steps.length > 12) issues.push({ step: null, level: "error", message: "A sequence can have at most 12 steps." });
  const firstInvite = steps.findIndex((s) => s.action === "connection_request");
  if (steps.filter((s) => s.action === "connection_request").length > 1) issues.push({ step: null, level: "error", message: "Only one connection request step is allowed." });

  steps.forEach((s, i) => {
    const n = i + 1;
    const v = validateSpintax(s.body ?? "");
    if (!v.valid) issues.push({ step: n, level: "error", message: v.errors[0].message });
    if ((s.action === "message" || s.action === "inmail") && !s.body.trim()) issues.push({ step: n, level: "error", message: "Message is empty." });
    if (s.action === "inmail" && !opts.anySenderCanInmail) issues.push({ step: n, level: "warning", message: "None of the selected senders reported InMail credits; this step will be skipped for prospects if InMail is unavailable." });
    if (s.action === "message" && (firstInvite === -1 || firstInvite > i)) {
      issues.push({ step: n, level: "warning", message: "No connection request before this message: only prospects who are already 1st-degree connections will receive it." });
    }
    if (s.delay_minutes < 0) issues.push({ step: n, level: "error", message: "Delay cannot be negative." });
  });
  return issues;
}
