/**
 * Hand-offs (pure, shared by the builder UI, server actions and the engine).
 *
 * A "handoff" campaign step doesn't contact anyone. When a prospect reaches it
 * (typically "When they accept", after a 30 minute wait, so anyone who replied
 * has already left the steps), the lead is queued on the Hand-offs page and
 * posted to Slack. A person approves it, and only then is the lead added to
 * another tool's campaign (Aimfox).
 *
 * The step stores the Aimfox campaign id in `body` and, in `subject`, the NAME
 * of the environment variable that holds the Aimfox API key. Only names ending
 * in AIMFOX_API_KEY are accepted, so a step can never point at another secret.
 */
import { DEFAULT_INSTANTLY_KEY_ENV, INSTANTLY_KEY_ENV_RE } from "@/lib/instantly/keys";
export { DEFAULT_INSTANTLY_KEY_ENV, INSTANTLY_KEY_ENV_RE };

export const DEFAULT_AIMFOX_KEY_ENV = "AIMFOX_API_KEY";
export const AIMFOX_KEY_ENV_RE = /^[A-Z0-9_]*AIMFOX_API_KEY$/;
export const AIMFOX_CAMPAIGN_ID_RE = /^[A-Za-z0-9-]{8,100}$/;
export const AIMFOX_API = "https://api.aimfox.com/api/v3";

export const HANDOFF_APPROVE = "handoff_approve";
export const HANDOFF_DISMISS = "handoff_dismiss";

export type HandoffStatus = "pending" | "sent" | "dismissed" | "failed";

export function handoffConfig(step: { body: string; subject?: string | null }) {
  return { targetCampaignId: step.body.trim(), keyEnv: (step.subject ?? "").trim() || DEFAULT_AIMFOX_KEY_ENV };
}

/** Problems with a hand-off step's settings, for the builder and server-side validation. */
export function handoffIssues(step: { body: string; subject?: string | null }): string[] {
  const { targetCampaignId, keyEnv } = handoffConfig(step);
  const out: string[] = [];
  if (!targetCampaignId) out.push("Enter the Aimfox campaign ID to hand leads to.");
  else if (!AIMFOX_CAMPAIGN_ID_RE.test(targetCampaignId)) out.push("The Aimfox campaign ID looks wrong (copy it from the campaign's URL in Aimfox).");
  if (!AIMFOX_KEY_ENV_RE.test(keyEnv)) out.push("The API key variable must be an environment variable name ending in AIMFOX_API_KEY.");
  return out;
}

/** Request body for Aimfox "Add Targets to Campaign" (POST /campaigns/:id/targets). */
export function aimfoxTargetsBody(profileUrl: string, customVariables: Record<string, string> = {}) {
  return { type: "profile_url", profiles: [{ profile_url: profileUrl, custom_variables: customVariables }] };
}

export type AimfoxOutcome = { ok: true; note: string } | { ok: false; error: string };

/**
 * Reads Aimfox's answer. A profile it couldn't add is listed in `failed`; one
 * already on the campaign's list appears in neither list, which is fine.
 */
export function readAimfoxResponse(status: number, json: unknown): AimfoxOutcome {
  const j = (json ?? {}) as { status?: string; profiles?: unknown[]; failed?: unknown[]; message?: string; error?: string };
  if (status === 401 || status === 403) return { ok: false, error: "Aimfox rejected the API key" };
  if (status === 404) return { ok: false, error: "Aimfox campaign not found" };
  if (status === 429) return { ok: false, error: "Aimfox rate limit reached; try again in a minute" };
  if (status < 200 || status >= 300) return { ok: false, error: `Aimfox error ${status}${j.message || j.error ? `: ${j.message ?? j.error}` : ""}` };
  if (Array.isArray(j.failed) && j.failed.length > 0) return { ok: false, error: "Aimfox could not add this profile" };
  if (Array.isArray(j.profiles) && j.profiles.length > 0) return { ok: true, note: "Added to the Aimfox campaign" };
  return { ok: true, note: "Already on the Aimfox campaign's list" };
}

/*
 * "Add to Instantly" steps (action "instantly"). Like a hand-off, the step
 * contacts no one on LinkedIn, but it needs no approval: when a prospect
 * reaches it (typically "If not accepted"), the engine adds the lead to an
 * Instantly campaign, which emails them. The step stores the Instantly campaign
 * id in `body` and the NAME of the key variable (INSTANTLY*_API_KEY) in
 * `subject`. Each push is recorded as a hand-off row (provider "instantly"), so
 * a lead that couldn't be added (no email, say) shows on the Hand-offs page,
 * where Retry adds it once fixed.
 */
export const INSTANTLY_CAMPAIGN_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function instantlyStepConfig(step: { body: string; subject?: string | null }) {
  return { targetCampaignId: step.body.trim(), keyEnv: (step.subject ?? "").trim() || DEFAULT_INSTANTLY_KEY_ENV };
}

/** Problems with an "Add to Instantly" step's settings, for the builder and server-side validation. */
export function instantlyStepIssues(step: { body: string; subject?: string | null }): string[] {
  const { targetCampaignId, keyEnv } = instantlyStepConfig(step);
  const out: string[] = [];
  if (!targetCampaignId) out.push("Enter the Instantly campaign ID to add leads to.");
  else if (!INSTANTLY_CAMPAIGN_ID_RE.test(targetCampaignId)) out.push("The Instantly campaign ID looks wrong (copy it from the campaign's URL in Instantly).");
  if (!INSTANTLY_KEY_ENV_RE.test(keyEnv)) out.push("The API key variable must be an environment variable name like INSTANTLY_API_KEY or INSTANTLY_<NAME>_API_KEY.");
  return out;
}

/** Instantly custom variable names are plain identifiers; values must be strings, numbers, booleans or null. */
const varName = (k: string) => k.trim().toLowerCase().replace(/[^a-z0-9_]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 64);

/**
 * Request body for Instantly "Create lead" (POST /leads). The lead's custom
 * fields become custom variables (so {{personalization_line}} works), plus
 * linkedin_url. A lead already in the Instantly workspace is not added again,
 * so nobody gets the same email from two campaigns.
 */
export function instantlyLeadBody(
  campaignId: string,
  p: { email: string; first_name: string | null; last_name: string | null; company: string | null; job_title: string | null; linkedin_url: string },
  custom: Record<string, string> = {},
) {
  const vars: Record<string, string> = {};
  for (const [k, v] of Object.entries(custom)) {
    const name = varName(k);
    if (name && typeof v === "string" && v.trim()) vars[name] = v.trim();
  }
  vars.linkedin_url = p.linkedin_url;
  const personalization = vars.personalization_line ?? vars.personalization;
  return {
    campaign: campaignId,
    email: p.email,
    ...(p.first_name ? { first_name: p.first_name } : {}),
    ...(p.last_name ? { last_name: p.last_name } : {}),
    ...(p.company ? { company_name: p.company } : {}),
    ...(p.job_title ? { job_title: p.job_title } : {}),
    ...(personalization ? { personalization } : {}),
    custom_variables: vars,
    skip_if_in_workspace: true,
    skip_if_in_campaign: true,
  };
}

/**
 * Reads Instantly's answer to "Create lead". `transient` means try again later
 * (rate limit, Instantly down); anything else is final until a person retries.
 */
export function readInstantlyResponse(status: number, json: unknown): AimfoxOutcome & { transient?: boolean } {
  const j = (json ?? {}) as { id?: string; message?: string; error?: string };
  if (status === 401 || status === 403) return { ok: false, error: "Instantly rejected the API key" };
  if (status === 404) return { ok: false, error: "Instantly campaign not found" };
  if (status === 429) return { ok: false, transient: true, error: "Instantly rate limit reached; trying again shortly" };
  if (status >= 500) return { ok: false, transient: true, error: `Instantly error ${status}; trying again shortly` };
  if (status < 200 || status >= 300) return { ok: false, error: `Instantly error ${status}${j.message || j.error ? `: ${j.message ?? j.error}` : ""}` };
  if (j.id) return { ok: true, note: "Added to the Instantly campaign" };
  return { ok: true, note: "Already in Instantly, not added again" };
}

/** Slack Block Kit message for a lead waiting for approval. */
export function handoffSlackMessage(h: {
  prospectName: string;
  headline?: string | null;
  profileUrl: string;
  senderName: string | null;
  campaignName: string;
  waitedMinutes: number;
  reviewUrl: string;
  conversationUrl?: string | null;
  /** With Slack interactivity set up: Approve / Dismiss right in Slack. */
  handoffId?: string | null;
}) {
  const waited = h.waitedMinutes >= 120 ? `${Math.round(h.waitedMinutes / 60)} hours` : `${h.waitedMinutes} minutes`;
  const who = `<${h.profileUrl}|${esc(h.prospectName)}>`;
  const text = `${h.prospectName} accepted${h.senderName ? ` ${h.senderName}'s` : " the"} invitation (${h.campaignName}) and hasn't replied in ${waited}. Approve the hand-off to Aimfox?`;
  const buttons: unknown[] = h.handoffId
    ? [
        {
          type: "button",
          action_id: HANDOFF_APPROVE,
          value: h.handoffId,
          style: "primary",
          text: { type: "plain_text", text: "Approve hand-off" },
          confirm: {
            title: { type: "plain_text", text: "Hand off to Aimfox?" },
            text: { type: "mrkdwn", text: `${esc(h.prospectName)} will be added to the Aimfox campaign.` },
            confirm: { type: "plain_text", text: "Approve" },
            deny: { type: "plain_text", text: "Cancel" },
          },
        },
        { type: "button", action_id: HANDOFF_DISMISS, value: h.handoffId, text: { type: "plain_text", text: "Dismiss" } },
        { type: "button", action_id: "handoff_review", text: { type: "plain_text", text: "Review in app" }, url: h.reviewUrl },
      ]
    : [{ type: "button", action_id: "handoff_review", text: { type: "plain_text", text: "Review hand-off" }, url: h.reviewUrl, style: "primary" }];
  if (h.conversationUrl) buttons.push({ type: "button", action_id: "handoff_unibox", text: { type: "plain_text", text: "Open in Unibox" }, url: h.conversationUrl });
  return {
    text,
    blocks: [
      {
        type: "section",
        text: {
          type: "mrkdwn",
          text: `*${who}* accepted${h.senderName ? ` *${esc(h.senderName)}*'s` : " the"} invitation and hasn't replied in ${waited}.${h.headline ? `\n_${esc(h.headline.slice(0, 150))}_` : ""}\nCampaign: ${esc(h.campaignName)}. Approve the hand-off to Aimfox?`,
        },
      },
      { type: "actions", elements: buttons },
    ],
  };
}

/**
 * The original Slack message with its buttons replaced by what happened, so
 * nobody approves the same lead twice.
 */
export function decidedSlackBlocks(original: unknown[] | undefined, note: string) {
  const kept = (original ?? []).filter((b) => (b as { type?: string }).type !== "actions");
  return [...kept, { type: "context", elements: [{ type: "mrkdwn", text: note }] }];
}

/** The line that replaces a decided hand-off's buttons in Slack. */
export function handoffDecidedNote(d: { status: "sent" | "dismissed" | "skipped"; by: string; note: string }) {
  if (d.status === "sent") return `:large_orange_circle: *Hand-off approved* by *${esc(d.by)}* (${d.note})`;
  if (d.status === "dismissed") return `:no_entry_sign: Dismissed by *${esc(d.by)}*`;
  return `:information_source: ${d.note}`;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
