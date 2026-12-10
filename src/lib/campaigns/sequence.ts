/** Sequence validation (pure, shared by the builder UI and server actions). */
import { validateSpintax } from "@/lib/spintax";
import { handoffIssues } from "@/lib/handoffs/shared";
import { instantlyStepIssues } from "@/lib/instantly/step";
import type { StepAction } from "@/lib/db/types";
import { isTrackActive } from "./intents";
import { sendersWithoutSteps, type SenderMode } from "./step-senders";
import { stepsForTrack, STEP_TRACKS, TRACK_LABEL, type CampaignTriggers, type StepTrack } from "./triggers";

/** AI-written steps are always reviewed by a person before sending. */
export type AiMode = "review" | "smart";
export type StepInput = { id?: string; action: StepAction; delay_minutes: number; body: string; subject?: string | null; template_id?: string | null; track?: StepTrack; ai_mode?: AiMode | null; ai_instructions?: string | null; owner_campaign_id?: string | null; sender_mode?: SenderMode | null; sender_ids?: string[] };
/** Step types the AI can write. */
export const AI_WRITABLE: readonly StepAction[] = ["message", "inmail", "email"];
export type SequenceIssue = { step: number | null; level: "error" | "warning"; message: string; track?: StepTrack };

export const STEP_LABEL: Record<StepAction, string> = {
  connection_request: "Connection request",
  message: "Message",
  profile_visit: "Profile visit",
  inmail: "InMail",
  email: "Email",
  handoff: "Hand off (after approval)",
  instantly: "Add to Instantly",
};

export const EMAIL_SUBJECT_MAX = 200;

type ValidateOpts = {
  anySenderCanInmail?: boolean; hasEmailAccount?: boolean; track?: StepTrack; acceptBranch?: boolean; aiDrafting?: boolean;
  /** The campaign's senders by account id (display names). When given, trigger steps limited to some senders are checked against them. */
  senderNames?: Record<string, string>;
};

/** Validates ONE track's steps. `track` adapts connection-related checks to what's known about the prospect there. */
export function validateSequence(steps: StepInput[], opts: ValidateOpts = {}): SequenceIssue[] {
  const track = opts.track ?? "main";
  const issues: SequenceIssue[] = [];
  if (steps.length === 0) issues.push({ step: null, level: "error", message: "Add at least one step." });
  if (steps.length > 12) issues.push({ step: null, level: "error", message: "A sequence can have at most 12 steps." });
  const firstInvite = steps.findIndex((s) => s.action === "connection_request");
  if (steps.filter((s) => s.action === "connection_request").length > 1) issues.push({ step: null, level: "error", message: "Only one connection request step is allowed." });

  steps.forEach((s, i) => {
    const n = i + 1;
    if (s.sender_mode) {
      const ids = s.sender_ids ?? [];
      if (track === "main") issues.push({ step: n, level: "error", message: "Only steps that run after a trigger (accept, timeout, reply) can be limited to some senders." });
      else if (!ids.length) issues.push({ step: n, level: "error", message: "Choose at least one sender for this step, or run it for all senders." });
      else if (opts.senderNames) {
        const gone = ids.filter((id) => !(id in opts.senderNames!));
        if (gone.length === ids.length && s.sender_mode === "only") issues.push({ step: n, level: "warning", message: "None of the senders this step is limited to send in this campaign any more, so it never runs." });
      }
    }
    if (s.action === "handoff") {
      for (const m of handoffIssues(s)) issues.push({ step: n, level: "error", message: m });
      if (track === "main") issues.push({ step: n, level: "warning", message: "Hand-offs usually go in “When they accept”, so only people who accepted and stayed quiet are handed off." });
      if (s.delay_minutes < 0) issues.push({ step: n, level: "error", message: "Delay cannot be negative." });
      if (s.ai_mode && s.ai_mode !== "smart") issues.push({ step: n, level: "error", message: "A hand-off step can only use “RecruiterBrain checks first”." });
      if (s.ai_mode && opts.aiDrafting === false) issues.push({ step: n, level: "warning", message: "AI drafting isn't configured on this deployment (OPENAI_API_KEY): leads will be handed off without RecruiterBrain's check." });
      if ((s.ai_instructions ?? "").length > 4000) issues.push({ step: n, level: "error", message: "AI guidance can be at most 4000 characters." });
      return;
    }
    if (s.ai_mode) {
      // The body holds instructions for the AI, not message text: no spintax/variable/subject checks.
      if (!AI_WRITABLE.includes(s.action)) issues.push({ step: n, level: "error", message: "Only messages, InMails and emails can be written by AI." });
      if (!s.body.trim()) issues.push({ step: n, level: "error", message: "Tell the AI what this message should do." });
      if (opts.aiDrafting === false) issues.push({ step: n, level: "warning", message: "AI drafting isn't configured on this deployment (OPENAI_API_KEY): prospects will pause at this step." });
      if (s.action === "email" && opts.hasEmailAccount === false) issues.push({ step: n, level: "error", message: "Choose an email account to send from (Senders step)." });
      if (s.action === "inmail" && !opts.anySenderCanInmail) issues.push({ step: n, level: "warning", message: "None of the selected senders reported InMail credits; this step will be skipped for prospects if InMail is unavailable." });
      if (s.delay_minutes < 0) issues.push({ step: n, level: "error", message: "Delay cannot be negative." });
      return;
    }
    if (s.action === "instantly") {
      for (const m of instantlyStepIssues(s)) issues.push({ step: n, level: "error", message: m });
      if (track === "main") issues.push({ step: n, level: "warning", message: "Instantly steps usually go in “If not accepted”, so only people who didn't accept get the emails." });
      if (s.delay_minutes < 0) issues.push({ step: n, level: "error", message: "Delay cannot be negative." });
      return;
    }
    const v = validateSpintax(s.body ?? "");
    if (!v.valid) issues.push({ step: n, level: "error", message: v.errors[0].message });
    if ((s.action === "message" || s.action === "inmail") && !s.body.trim()) issues.push({ step: n, level: "error", message: "Message is empty." });
    if (s.action === "inmail" && !opts.anySenderCanInmail) issues.push({ step: n, level: "warning", message: "None of the selected senders reported InMail credits; this step will be skipped for prospects if InMail is unavailable." });
    if (s.action === "email") {
      const subject = (s.subject ?? "").trim();
      if (!subject) issues.push({ step: n, level: "error", message: "Email subject is empty." });
      else {
        const vs = validateSpintax(subject);
        if (!vs.valid) issues.push({ step: n, level: "error", message: `Subject: ${vs.errors[0].message}` });
        if (subject.length > EMAIL_SUBJECT_MAX) issues.push({ step: n, level: "error", message: `Subject is longer than ${EMAIL_SUBJECT_MAX} characters.` });
      }
      if (!s.body.trim()) issues.push({ step: n, level: "error", message: "Email body is empty." });
      if (opts.hasEmailAccount === false) issues.push({ step: n, level: "error", message: "Choose an email account to send from (Senders step)." });
      if (track === "main" && !opts.acceptBranch && (firstInvite === -1 || firstInvite > i)) {
        issues.push({ step: n, level: "warning", message: "No connection request before this email: it is sent after the delay, without waiting for a connection." });
      }
    }
    if (s.action === "message") {
      if (track === "main" && (firstInvite === -1 || firstInvite > i)) {
        issues.push({ step: n, level: "warning", message: "No connection request before this message: only prospects who are already 1st-degree connections will receive it." });
      } else if (track === "main" && opts.acceptBranch) {
        issues.push({ step: n, level: "warning", message: "Acceptance starts the “When they accept” steps, so this message never runs. Move it there." });
      } else if (track === "not_accepted") {
        issues.push({ step: n, level: "warning", message: "LinkedIn messages need a connection: this only sends if they accept later." });
      } else if (track === "email_reply" || track.startsWith("intent_")) {
        issues.push({ step: n, level: "warning", message: "Only sent if the prospect is a 1st-degree connection." });
      }
    }
    if (s.action === "connection_request" && track === "accepted") issues.push({ step: n, level: "error", message: "They're already connected at this point." });
    if (s.action === "connection_request" && track === "not_accepted") issues.push({ step: n, level: "error", message: "Their invitation is still pending at this point." });
    if (s.delay_minutes < 0) issues.push({ step: n, level: "error", message: "Delay cannot be negative." });
  });
  return issues;
}

/** Validates the main sequence and every trigger's steps; issues carry their track. */
export function validateCampaign(steps: StepInput[], triggers: CampaignTriggers, opts: Omit<ValidateOpts, "track" | "acceptBranch"> = {}): SequenceIssue[] {
  const issues: SequenceIssue[] = [];
  const main = stepsForTrack(steps, "main");
  const hasInvite = main.some((s) => s.action === "connection_request");
  for (const track of STEP_TRACKS) {
    const list = stepsForTrack(steps, track);
    if (track === "main") {
      issues.push(...validateSequence(list, { ...opts, track, acceptBranch: triggers.on_accept === "branch" }).map((i) => ({ ...i, track })));
      continue;
    }
    const on = isTrackActive(triggers, track);
    if (!on) {
      if (list.length) issues.push({ step: null, track, level: "warning", message: `${TRACK_LABEL[track]}: ${list.length} step${list.length === 1 ? "" : "s"} won't run because the trigger isn't set to run steps.` });
      continue;
    }
    if ((track === "accepted" || track === "not_accepted") && !hasInvite) {
      issues.push({ step: null, track, level: "error", message: `${TRACK_LABEL[track]}: add a connection request to the sequence to use this trigger.` });
    }
    if (!list.length) {
      issues.push({ step: null, track, level: "error", message: `${TRACK_LABEL[track]}: add at least one step, or choose another option.` });
      continue;
    }
    issues.push(...validateSequence(list, { ...opts, track }).map((i) => ({ ...i, track })));
    if (opts.senderNames) {
      const idle = sendersWithoutSteps(list, Object.keys(opts.senderNames));
      if (idle.length) {
        const names = idle.map((id) => opts.senderNames![id]).join(", ");
        issues.push({ step: null, track, level: "warning", message: `${TRACK_LABEL[track]}: none of these steps run for ${names}, so for their leads this trigger does nothing.` });
      }
    }
  }
  return issues;
}

export const issueLabel = (i: SequenceIssue) => `${i.track && i.track !== "main" && i.step ? `${TRACK_LABEL[i.track]}, step ${i.step}: ` : i.step ? `Step ${i.step}: ` : ""}${i.message}`;

/**
 * Whether a live track's edit only adds steps after the saved ones (same steps,
 * same order, new unsaved steps at the end). That's the one structural change
 * allowed once prospects are on a track: nobody skips or repeats a step.
 */
export function isAppendOnly(before: { id?: unknown; action?: unknown }[], after: { id?: string; action: string }[]) {
  if (after.length < before.length) return false;
  if (before.some((s, i) => s.id !== after[i].id || s.action !== after[i].action)) return false;
  return after.slice(before.length).every((s) => !s.id);
}
