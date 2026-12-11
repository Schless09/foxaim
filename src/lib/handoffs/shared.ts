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
 *
 * A hand-off can instead target another FoxAim campaign (`subject` = "FOXAIM",
 * `body` = that campaign's id), in any workspace of the same company: approving
 * adds the lead to that campaign (e.g. SDR seats connect, then the hiring
 * manager's own campaign takes over from their account).
 */
import { PLAY_LABEL, type Play } from "@/lib/intel/insights";

export const DEFAULT_AIMFOX_KEY_ENV = "AIMFOX_API_KEY";
export const AIMFOX_KEY_ENV_RE = /^[A-Z0-9_]*AIMFOX_API_KEY$/;
export const AIMFOX_CAMPAIGN_ID_RE = /^[A-Za-z0-9-]{8,100}$/;
export const AIMFOX_API = "https://api.aimfox.com/api/v3";

export const HANDOFF_APPROVE = "handoff_approve";
export const HANDOFF_DISMISS = "handoff_dismiss";
export const HANDOFF_ROUTE = "handoff_route";

export type HandoffStatus = "pending" | "sent" | "dismissed" | "failed";

/** `subject` of a hand-off step that targets a FoxAim campaign; also its hand-off rows' key_env. */
export const FOXAIM_HANDOFF = "FOXAIM";
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export type HandoffProvider = "aimfox" | "foxaim";
/** A FoxAim campaign a hand-off step can target (same company, one the editor manages). */
export type HandoffTarget = { id: string; name: string; workspace: string; status: string };

export function handoffConfig(step: { body: string; subject?: string | null }) {
  const subject = (step.subject ?? "").trim();
  const provider: HandoffProvider = subject.toUpperCase() === FOXAIM_HANDOFF ? "foxaim" : "aimfox";
  return { provider, targetCampaignId: step.body.trim(), keyEnv: provider === "foxaim" ? FOXAIM_HANDOFF : subject || DEFAULT_AIMFOX_KEY_ENV };
}

/** Where a hand-off goes, for people: "Aimfox" or "FoxAim campaign <name>". */
export function handoffDestination(provider: string | null | undefined, targetName?: string | null) {
  if (provider === "foxaim") return targetName ? `the FoxAim campaign “${targetName}”` : "a FoxAim campaign";
  return "Aimfox";
}

/** Problems with a hand-off step's settings, for the builder and server-side validation. */
export function handoffIssues(step: { body: string; subject?: string | null }): string[] {
  const { provider, targetCampaignId, keyEnv } = handoffConfig(step);
  const out: string[] = [];
  if (provider === "foxaim") {
    if (!targetCampaignId) out.push("Choose the FoxAim campaign to hand leads to.");
    else if (!UUID_RE.test(targetCampaignId)) out.push("The FoxAim campaign ID looks wrong.");
    return out;
  }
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
  /** Where approving sends the lead (default "Aimfox"), see handoffDestination. */
  destination?: string;
  /** A person moved the lead (a manual hand-off): their name, instead of the accept-and-wait wording. */
  movedBy?: string | null;
  /** The redirect note they wrote, if any. */
  note?: string | null;
  /** With interactivity: a button that sends the lead down the whole suggested route instead (see routeButtonLabel). */
  routeLabel?: string | null;
}) {
  const dest = h.destination ?? "Aimfox";
  const waited = h.waitedMinutes >= 120 ? `${Math.round(h.waitedMinutes / 60)} hours` : `${h.waitedMinutes} minutes`;
  const who = `<${h.profileUrl}|${esc(h.prospectName)}>`;
  const text = h.movedBy
    ? `${h.movedBy} wants to move ${h.prospectName} from ${h.campaignName} to ${dest}. Approve the hand-off?`
    : `${h.prospectName} accepted${h.senderName ? ` ${h.senderName}'s` : " the"} invitation (${h.campaignName}) and hasn't replied in ${waited}. Approve the hand-off to ${dest}?`;
  const destLabel = dest.replace(/^(the|a) /, "");
  const title = h.movedBy
    ? `:arrow_right: *${esc(h.movedBy)}* wants to move *${who}*`
    : `:wave: *${who}* accepted${h.senderName ? ` *${esc(h.senderName)}*'s` : " the"} invite · no reply in ${waited}`;
  const fields = [
    { type: "mrkdwn", text: `*Campaign*\n${esc(h.campaignName)}` },
    { type: "mrkdwn", text: `*Hand off to*\n${esc(destLabel.charAt(0).toUpperCase() + destLabel.slice(1))}` },
  ];
  const buttons: unknown[] = h.handoffId
    ? [
        {
          type: "button",
          action_id: HANDOFF_APPROVE,
          value: h.handoffId,
          style: "primary",
          text: { type: "plain_text", text: "Approve hand-off" },
          confirm: {
            title: { type: "plain_text", text: dest === "Aimfox" ? "Hand off to Aimfox?" : "Approve the hand-off?" },
            text: { type: "mrkdwn", text: `${esc(h.prospectName)} will be added to ${esc(h.destination ?? "the Aimfox campaign")}.` },
            confirm: { type: "plain_text", text: "Approve" },
            deny: { type: "plain_text", text: "Cancel" },
          },
        },
        ...(h.routeLabel
          ? [
              {
                type: "button",
                action_id: HANDOFF_ROUTE,
                value: h.handoffId,
                text: { type: "plain_text", text: h.routeLabel.slice(0, 75) },
                confirm: {
                  title: { type: "plain_text", text: "Send down the suggested route?" },
                  text: { type: "mrkdwn", text: `${esc(h.prospectName)}: ${esc(h.routeLabel)}. They're added right away and leave ${esc(h.campaignName)}.` },
                  confirm: { type: "plain_text", text: "Send" },
                  deny: { type: "plain_text", text: "Cancel" },
                },
              },
            ]
          : []),
        { type: "button", action_id: HANDOFF_DISMISS, value: h.handoffId, text: { type: "plain_text", text: "Dismiss" } },
        { type: "button", action_id: "handoff_review", text: { type: "plain_text", text: "Review in app" }, url: h.reviewUrl },
      ]
    : [{ type: "button", action_id: "handoff_review", text: { type: "plain_text", text: "Review hand-off" }, url: h.reviewUrl, style: "primary" }];
  if (h.conversationUrl) buttons.push({ type: "button", action_id: "handoff_unibox", text: { type: "plain_text", text: "Open in Unibox" }, url: h.conversationUrl });
  return {
    text,
    blocks: [
      { type: "section", text: { type: "mrkdwn", text: title } },
      ...(h.headline ? [{ type: "context", elements: [{ type: "mrkdwn", text: `_${esc(h.headline.slice(0, 150))}_` }] }] : []),
      ...(h.note ? [{ type: "context", elements: [{ type: "mrkdwn", text: `:memo: “${esc(h.note.slice(0, 300))}”` }] }] : []),
      { type: "section", fields },
      { type: "actions", elements: buttons },
      { type: "divider" },
    ],
  };
}

/**
 * The original Slack message with its buttons replaced by what happened, so
 * nobody approves the same lead twice.
 */
export function decidedSlackBlocks(original: unknown[] | undefined, note: string) {
  const kept = (original ?? []).filter((b) => !["actions", "divider"].includes((b as { type?: string }).type ?? ""));
  return [...kept, { type: "context", elements: [{ type: "mrkdwn", text: note }] }, { type: "divider" }];
}

/** The line that replaces a decided hand-off's buttons in Slack. */
export function handoffDecidedNote(d: { status: "sent" | "dismissed" | "skipped"; by: string; note: string }) {
  if (d.status === "sent") return `:large_orange_circle: *Hand-off approved* by *${esc(d.by)}* (${d.note})`;
  if (d.status === "dismissed") return `:no_entry_sign: Dismissed by *${esc(d.by)}*`;
  return `:information_source: ${d.note}`;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Check in, referral ask or wait on a hand-off step with a relationship owner campaign: the owner takes the lead. */
export const routesToOwner = (step: { action: string; owner_campaign_id?: string | null }, play: Play) =>
  step.action === "handoff" && !!step.owner_campaign_id && (play === "check_in" || play === "referral_ask" || play === "reengage" || play === "qualify" || play === "wait");

/** Pure: the "Handed to you" line. */
export function handedOffLine(h: { on: string; from: string | null; sdr: string | null; manual: boolean; note?: string | null; decision: { play: Play; reason: string | null; revisit_at: string | null } | null }): string {
  const parts = [`Handed to you on ${h.on.slice(0, 10)}${h.from ? ` from the campaign ${h.from}` : ""}.`];
  if (h.manual) parts.push(`A teammate moved them here${h.note?.trim() ? `: ${h.note.trim()}` : "."}`);
  else if (h.sdr) parts.push(`They accepted ${h.sdr}'s invitation there and hadn't replied.`);
  if (h.decision) {
    parts.push(`RecruiterBrain's check there chose "${PLAY_LABEL[h.decision.play]}"${h.decision.reason ? `: ${h.decision.reason}` : "."}`);
    if (h.decision.play === "wait" && h.decision.revisit_at) parts.push(`It suggested waiting until ${h.decision.revisit_at.slice(0, 10)}.`);
  }
  return parts.join(" ");
}


/**
 * A campaign's suggested hand-off route (pure): the FoxAim campaigns its
 * hand-off steps send leads to, then their relationship owner campaigns (e.g.
 * "Andy intro"), without repeats or the campaign itself.
 */
export function routeTargetIds(steps: { action: string; subject?: string | null; body: string | null; owner_campaign_id?: string | null }[], ownCampaignId?: string | null): string[] {
  const hand = steps.filter((s) => s.action === "handoff");
  const ids = [
    ...hand.filter((s) => (s.subject ?? "").trim().toUpperCase() === FOXAIM_HANDOFF).map((s) => (s.body ?? "").trim()),
    ...hand.map((s) => (s.owner_campaign_id ?? "").trim()),
  ].filter((id) => UUID_RE.test(id) && id !== ownCampaignId);
  return [...new Set(ids)];
}

/**
 * The route button's label (pure). From a hand-off already going to one of the
 * route's campaigns: "Approve + <the others>"; otherwise "Hand off to <all>".
 * Null when the route adds nothing to that hand-off.
 */
export function routeButtonLabel(route: { id: string; name: string }[], queuedTargetId?: string | null): string | null {
  if (!route.length) return null;
  const others = route.filter((r) => r.id !== queuedTargetId);
  if (!others.length) return null;
  const names = others.map((r) => r.name).join(" + ");
  return others.length < route.length ? `Approve + ${names}` : `Hand off to ${names}`;
}
