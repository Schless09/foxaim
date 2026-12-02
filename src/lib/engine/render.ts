/**
 * Generates the final text for one prospect + one step. Called ONCE when the
 * job is created; the result is stored on the job and reused on every retry.
 */
import { renderMessage, type ProspectVariables } from "@/lib/personalization";
import type { Campaign, CampaignStep, Prospect } from "@/lib/db/types";

export const CONNECTION_NOTE_MAX = 300; // LinkedIn paid accounts (free accounts: 200)

export function prospectVariables(p: Prospect, custom: Record<string, string>): ProspectVariables {
  return {
    first_name: p.first_name,
    last_name: p.last_name,
    company: p.company,
    job_title: p.job_title,
    linkedin_url: p.linkedin_url,
    custom,
  };
}

export type StepRender =
  | { ok: true; message: string | null; subject: string | null }
  | { ok: false; error: string };

export function renderStep(args: {
  step: Pick<CampaignStep, "id" | "action" | "body" | "subject">;
  campaign: Pick<Campaign, "missing_variable_policy" | "variable_fallbacks">;
  campaignProspectId: string;
  vars: ProspectVariables;
}): StepRender {
  const { step, campaign, vars } = args;
  if (step.action === "profile_visit") return { ok: true, message: null, subject: null };

  const body = step.body.trim();
  if (!body) {
    // A connection request without a note is valid.
    if (step.action === "connection_request") return { ok: true, message: null, subject: null };
    return { ok: false, error: "Step has no message" };
  }

  const opts = {
    seed: `${args.campaignProspectId}:${step.id}`,
    policy: campaign.missing_variable_policy,
    fallbacks: campaign.variable_fallbacks ?? {},
  };
  const r = renderMessage(body, vars, opts);
  if (!r.ok) {
    return { ok: false, error: r.reason === "missing_variables" ? `Missing variables: ${r.missing.join(", ")}` : `Invalid spintax: ${r.errors.join("; ")}` };
  }
  let subject: string | null = null;
  if ((step.action === "inmail" || step.action === "email") && step.subject?.trim()) {
    const s = renderMessage(step.subject, vars, { ...opts, seed: `${opts.seed}:subject` });
    if (!s.ok) return { ok: false, error: s.reason === "missing_variables" ? `Missing variables in subject: ${s.missing.join(", ")}` : "Subject could not be personalized" };
    subject = s.text.replace(/\s+/g, " ").trim();
  }
  if (step.action === "email" && !subject) return { ok: false, error: "Email step has no subject" };
  const text = r.text.trim();
  if (step.action === "connection_request" && text.length > CONNECTION_NOTE_MAX) {
    return { ok: false, error: `Connection note is ${text.length} characters (max ${CONNECTION_NOTE_MAX})` };
  }
  return { ok: true, message: text, subject };
}

/** Plain-text email body -> minimal, safe HTML (escaped, paragraphs and line breaks kept). */
export function emailHtmlFromText(text: string): string {
  const esc = (x: string) => x.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  return text
    .trim()
    .split(/\n{2,}/)
    .map((p) => `<p>${esc(p).replace(/\n/g, "<br>")}</p>`)
    .join("\n");
}
