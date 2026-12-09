import "server-only";
/**
 * Hand-offs: queueing (engine) and sending (after a person approves).
 * See ./shared for what a hand-off is.
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";
import { appUrl } from "@/lib/env";
import { postToUniboxChannelDetailed, slackConfigured, slackInteractive, updateSlackMessage } from "@/lib/slack";
import { notifyWorkspace, recordActivity } from "@/lib/audit";
import type { Campaign, CampaignProspect, CampaignStep, Prospect } from "@/lib/db/types";
import { stepsForTrack, trackOf } from "@/lib/campaigns/triggers";
import { advanceFor } from "@/lib/campaigns/step-senders";
import { parseLinkedInProfileUrl } from "@/lib/prospects/linkedin-url";
import { ingestProspects } from "@/lib/prospects/ingest";
import { requestInstantlyRemoval } from "@/lib/instantly/cross-stop";
import type { Play } from "@/lib/intel/insights";
import {
  AIMFOX_API,
  AIMFOX_KEY_ENV_RE,
  aimfoxTargetsBody,
  decidedSlackBlocks,
  FOXAIM_HANDOFF,
  handoffConfig,
  handoffDecidedNote,
  handedOffLine,
  handoffDestination,
  handoffAllowsReplied,
  handoffSlackMessage,
  hasBookingLink,
  readAimfoxResponse,
} from "./shared";

export type HandoffRow = {
  id: string;
  workspace_id: string;
  campaign_id: string;
  campaign_prospect_id: string;
  prospect_id: string;
  account_id: string | null;
  target_campaign_id: string;
  key_env: string;
  profile_url: string;
  status: string;
  created_at: string;
  /** "aimfox" (default) or "foxaim" (another FoxAim campaign, same company). */
  provider?: string | null;
  /** "step" (a hand-off step queued it), "manual" (a person moved the lead) or "booking" (sent a booking link after they replied). */
  source?: string | null;
  /** Manual moves: an optional line for the new campaign's copy, as {{redirect_note}}. */
  note?: string | null;
  requested_by?: string | null;
};

/** Each hand-off's notification links to it, so deciding it can clear the notification for everyone. */
const handoffLink = (id: string | null) => (id ? `/handoffs?h=${id}` : "/handoffs");

/**
 * Once a hand-off is decided (in the app or from Slack) it's no longer a task
 * for anyone: mark its "ready to hand off" notifications read. Older
 * notifications, created before they linked to the hand-off, match by title.
 */
export async function clearHandoffNotifications(workspaceId: string, handoffIds: string[]) {
  if (!handoffIds.length) return;
  const admin = createAdminClient();
  const now = new Date().toISOString();
  await admin
    .from("notifications")
    .update({ read_at: now })
    .eq("workspace_id", workspaceId)
    .eq("kind", "handoff_pending")
    .is("read_at", null)
    .in("link", handoffIds.map((id) => handoffLink(id)));
  const { data: rows } = await admin.from("handoffs").select("prospects(first_name, last_name)").eq("workspace_id", workspaceId).in("id", handoffIds);
  const titles = (rows ?? []).map((r) => `${fullName((r.prospects as unknown as Pick<Prospect, "first_name" | "last_name">) ?? { first_name: null, last_name: null })} is ready to hand off to Aimfox`);
  if (titles.length) {
    await admin.from("notifications").update({ read_at: now }).eq("workspace_id", workspaceId).eq("kind", "handoff_pending").is("read_at", null).eq("link", "/handoffs").in("title", titles);
  }
}

const fullName = (p: Pick<Prospect, "first_name" | "last_name">) => [p.first_name, p.last_name].filter(Boolean).join(" ") || "A lead";

/**
 * A prospect reached a hand-off step: queue the lead for approval, tell people
 * (in the app and on Slack) and move the prospect past the step. Never contacts
 * anyone and never calls Aimfox. Safe to call twice (unique per prospect and step).
 */
export async function queueHandoff(
  c: Campaign,
  steps: CampaignStep[],
  step: CampaignStep,
  cp: CampaignProspect,
  opts: { decisionId?: string | null; reason?: string | null; /** The step's relationship owner campaign instead of its target. */ toOwner?: boolean } = {},
): Promise<"queued" | "skipped" | "exists"> {
  const admin = createAdminClient();
  const { data: prospect } = await admin.from("prospects").select("*").eq("id", cp.prospect_id).eq("workspace_id", c.workspace_id).single();
  const p = prospect as Prospect | null;
  const { provider, targetCampaignId, keyEnv } = opts.toOwner && step.owner_campaign_id ? { provider: "foxaim" as const, targetCampaignId: step.owner_campaign_id, keyEnv: FOXAIM_HANDOFF } : handoffConfig(step);

  let outcome: "queued" | "skipped" | "exists" = "skipped";
  let handoffId: string | null = null;
  if (!p || p.deleted_at || p.do_not_contact) {
    outcome = "skipped";
  } else if (cp.replied_at) {
    // They answered (the reply trigger was set to keep going): this is a live conversation, not a hand-off.
    outcome = "skipped";
  } else {
    const { data: inserted, error } = await admin
      .from("handoffs")
      .insert({
        workspace_id: c.workspace_id,
        campaign_id: c.id,
        campaign_prospect_id: cp.id,
        step_id: step.id,
        prospect_id: p.id,
        account_id: cp.assigned_account_id,
        provider,
        target_campaign_id: targetCampaignId,
        key_env: provider === "foxaim" ? FOXAIM_HANDOFF : AIMFOX_KEY_ENV_RE.test(keyEnv) ? keyEnv : "AIMFOX_API_KEY",
        profile_url: p.linkedin_url,
        ...(opts.decisionId ? { decision_id: opts.decisionId } : {}),
      })
      .select("id")
      .maybeSingle();
    if (error && error.code !== "23505") throw new Error(`handoff insert failed: ${error.message}`);
    outcome = inserted ? "queued" : "exists";
    handoffId = (inserted as { id: string } | null)?.id ?? null;
  }

  // Move past the step: the next step on this track, or done.
  const track = trackOf(cp);
  const { index, step: next } = advanceFor(stepsForTrack(steps, track), cp.current_step, cp.assigned_account_id);
  const now = new Date();
  await admin
    .from("campaign_prospects")
    .update(
      next
        ? { current_step: index, status: "in_progress", next_action_at: new Date(now.getTime() + next.delay_minutes * 60_000).toISOString() }
        : { current_step: index, status: "completed", completed_at: now.toISOString(), next_action_at: null },
    )
    .eq("id", cp.id);

  if (outcome === "queued" && p) await announce(c, cp, p, handoffId, await destinationOf(provider, targetCampaignId), opts.reason ?? null).catch((e) => logger.warn("handoff.announce_failed", { cp: cp.id, error: (e as Error).message }));
  logger.info("handoff.queued", { campaign: c.id, cp: cp.id, outcome });
  return outcome;
}

/** Where a hand-off step sends leads: "Aimfox", or the target FoxAim campaign by name. */
export async function handoffDestinationName(step: Pick<CampaignStep, "action" | "body" | "subject">): Promise<string> {
  const { provider, targetCampaignId } = handoffConfig(step);
  return destinationOf(provider, targetCampaignId);
}

/** The relationship owner campaign of an AI-checked hand-off step, by name; null when it has none. */
export async function ownerDestinationName(step: Pick<CampaignStep, "action" | "owner_campaign_id">): Promise<string | null> {
  if (step.action !== "handoff" || !step.owner_campaign_id) return null;
  return destinationOf("foxaim", step.owner_campaign_id);
}

/**
 * For the AI in the campaign a lead was handed to: where they came from and
 * what the check there decided ("Handed to you ..."). Null for a lead that
 * wasn't handed off.
 */
export async function handedOffNote(campaignProspectId: string): Promise<string | null> {
  const admin = createAdminClient();
  const { data: cp } = await admin.from("campaign_prospects").select("handoff_id").eq("id", campaignProspectId).maybeSingle();
  const handoffId = (cp as { handoff_id: string | null } | null)?.handoff_id;
  if (!handoffId) return null;
  const { data } = await admin.from("handoffs").select("created_at, campaign_id, account_id, decision_id, source, note").eq("id", handoffId).maybeSingle();
  const h = data as { created_at: string; campaign_id: string; account_id: string | null; decision_id: string | null; source: string | null; note: string | null } | null;
  if (!h) return null;
  const [{ data: from }, { data: sender }, { data: decision }] = await Promise.all([
    admin.from("campaigns").select("name").eq("id", h.campaign_id).maybeSingle(),
    h.account_id ? admin.from("linkedin_accounts").select("display_name").eq("id", h.account_id).maybeSingle() : Promise.resolve({ data: null }),
    h.decision_id ? admin.from("outreach_decisions").select("play, reason, revisit_at").eq("id", h.decision_id).maybeSingle() : Promise.resolve({ data: null }),
  ]);
  return handedOffLine({
    on: h.created_at,
    from: (from as { name: string } | null)?.name ?? null,
    sdr: (sender as { display_name: string | null } | null)?.display_name ?? null,
    manual: h.source === "manual",
    booking: h.source === "booking",
    note: h.note,
    decision: decision as { play: Play; reason: string | null; revisit_at: string | null } | null,
  });
}

/** "Aimfox", or the target FoxAim campaign by name. */
async function destinationOf(provider: string | null | undefined, targetCampaignId: string) {
  if (provider !== "foxaim") return handoffDestination(provider);
  const { data } = await createAdminClient().from("campaigns").select("name").eq("id", targetCampaignId).maybeSingle();
  return handoffDestination(provider, (data as { name: string } | null)?.name);
}

async function announce(c: Campaign, cp: CampaignProspect, p: Prospect, handoffId: string | null, destination: string, aiReason: string | null) {
  const admin = createAdminClient();
  const name = fullName(p);
  const [{ data: sender }, { data: conv }] = await Promise.all([
    cp.assigned_account_id ? admin.from("linkedin_accounts").select("display_name").eq("id", cp.assigned_account_id).maybeSingle() : Promise.resolve({ data: null }),
    cp.assigned_account_id
      ? admin.from("conversations").select("id").eq("account_id", cp.assigned_account_id).eq("prospect_id", p.id).limit(1).maybeSingle()
      : Promise.resolve({ data: null }),
  ]);
  const senderName = (sender as { display_name: string | null } | null)?.display_name ?? null;
  await notifyWorkspace(c.workspace_id, { kind: "handoff_pending", title: destination === "Aimfox" ? `${name} is ready to hand off to Aimfox` : `${name} is ready to hand off`, body: `Accepted in ${c.name} and hasn't replied.${aiReason ? ` AI checked first: ${aiReason}` : ""}`.slice(0, 500), link: handoffLink(handoffId) }, "member");
  await recordActivity({ workspaceId: c.workspace_id, kind: "handoff_pending", title: `${name} is waiting for hand-off approval (${c.name})`, campaignId: c.id, prospectId: p.id, accountId: cp.assigned_account_id });

  if (slackConfigured()) await postHandoffToSlack(c, cp, p, senderName, (conv as { id: string } | null)?.id ?? null, handoffId, destination);
}

async function postHandoffToSlack(
  c: Pick<Campaign, "name">,
  cp: Pick<CampaignProspect, "connected_at" | "track_started_at">,
  p: Prospect,
  senderName: string | null,
  conversationId: string | null,
  handoffId: string | null,
  destination?: string,
  moved?: { by: string; note: string | null } | null,
) {
  const acceptedAt = cp.connected_at ?? cp.track_started_at;
  const msg = handoffSlackMessage({
    prospectName: fullName(p),
    headline: p.headline,
    profileUrl: p.linkedin_url,
    senderName,
    campaignName: c.name,
    waitedMinutes: acceptedAt ? Math.max(1, Math.round((Date.now() - Date.parse(acceptedAt)) / 60_000)) : 30,
    reviewUrl: appUrl("/handoffs"),
    conversationUrl: conversationId ? appUrl(`/unibox?c=${conversationId}`) : null,
    handoffId: slackInteractive() ? handoffId : null,
    destination,
    movedBy: moved?.by ?? null,
    note: moved?.note ?? null,
  });
  const r = await postToUniboxChannelDetailed(msg);
  // Remember the message, so a decision made in the app can replace its buttons too.
  if (r.ok && handoffId && r.channel && r.ts) {
    const { error } = await createAdminClient().from("handoffs").update({ slack_channel: r.channel, slack_ts: r.ts, slack_blocks: msg.blocks }).eq("id", handoffId);
    if (error) logger.warn("handoff.slack_ref_not_saved", { handoff: handoffId, error: error.message });
  }
  return r;
}

/**
 * A hand-off was decided in the app: replace its Slack message's Approve /
 * Dismiss buttons with what happened, as a decision made in Slack does.
 * Best effort: Slack being down never fails the decision.
 */
export async function markHandoffsDecidedInSlack(
  decided: { id: string; status: "sent" | "dismissed"; note?: string }[],
  userId: string,
): Promise<void> {
  if (!decided.length || !slackConfigured()) return;
  try {
    const admin = createAdminClient();
    const [{ data: rows, error }, { data: profile }] = await Promise.all([
      admin.from("handoffs").select("id, slack_channel, slack_ts, slack_blocks").in("id", decided.map((d) => d.id)).not("slack_ts", "is", null),
      admin.from("profiles").select("full_name, email").eq("id", userId).maybeSingle(),
    ]);
    if (error) throw new Error(error.message);
    const by = (profile as { full_name: string | null; email: string | null } | null)?.full_name || (profile as { email: string | null } | null)?.email || "a teammate";
    const byId = new Map(decided.map((d) => [d.id, d]));
    for (const row of (rows ?? []) as { id: string; slack_channel: string | null; slack_ts: string | null; slack_blocks: unknown[] | null }[]) {
      const d = byId.get(row.id);
      if (!d || !row.slack_channel || !row.slack_ts) continue;
      const note = handoffDecidedNote({ status: d.status, by, note: d.note ?? "Added to the Aimfox campaign" });
      await updateSlackMessage(row.slack_channel, row.slack_ts, { text: "Hand-off decided", blocks: decidedSlackBlocks(row.slack_blocks ?? [], note) });
    }
  } catch (e) {
    logger.warn("handoff.slack_mark_failed", { error: (e as Error).message });
  }
}

/**
 * Posts a workspace's waiting hand-offs to Slack again (e.g. ones queued before
 * Slack was set up). Doubles as a check that Slack works: returns Slack's error.
 */
export async function repostPendingHandoffs(workspaceId: string): Promise<{ posted: number; error?: string }> {
  const admin = createAdminClient();
  const { data } = await admin
    .from("handoffs")
    .select("id, account_id, provider, source, note, requested_by, target_campaign_id, campaigns(name), prospects(*), campaign_prospects!handoffs_workspace_id_campaign_prospect_id_fkey(connected_at, track_started_at)")
    .eq("workspace_id", workspaceId)
    .eq("status", "pending")
    .order("created_at")
    .limit(20);
  let posted = 0;
  for (const h of data ?? []) {
    const p = h.prospects as unknown as Prospect | null;
    const c = h.campaigns as unknown as { name: string } | null;
    const cp = h.campaign_prospects as unknown as { connected_at: string | null; track_started_at: string | null } | null;
    if (!p || !c || !cp) continue;
    const [{ data: sender }, { data: conv }] = await Promise.all([
      h.account_id ? admin.from("linkedin_accounts").select("display_name").eq("id", h.account_id).maybeSingle() : Promise.resolve({ data: null }),
      h.account_id ? admin.from("conversations").select("id").eq("account_id", h.account_id).eq("prospect_id", p.id).limit(1).maybeSingle() : Promise.resolve({ data: null }),
    ]);
    const destination = await destinationOf(h.provider as string | null, h.target_campaign_id as string);
    const senderName = (sender as { display_name: string | null } | null)?.display_name ?? null;
    const moved =
      h.source === "manual" ? { by: await personName(h.requested_by as string | null), note: (h.note as string | null) ?? null }
      : h.source === "booking" ? { by: senderName ?? "The SDR", note: BOOKING_NOTE }
      : null;
    const r = await postHandoffToSlack(c, cp, p, senderName, (conv as { id: string } | null)?.id ?? null, h.id as string, destination, moved);
    if (!r.ok) return { posted, error: r.error };
    posted++;
  }
  return { posted };
}

/** Adds an approved lead to the Aimfox campaign or the target FoxAim campaign. Updates the hand-off's status. */
export async function sendHandoff(h: HandoffRow, userId: string): Promise<{ ok: true; note: string } | { ok: false; error: string }> {
  if (h.provider === "foxaim") return sendFoxaimHandoff(h, userId);
  const admin = createAdminClient();
  const key = AIMFOX_KEY_ENV_RE.test(h.key_env) ? process.env[h.key_env] : undefined;
  const decided = { decided_by: userId, decided_at: new Date().toISOString() };
  if (!key) {
    // Not a failure of the lead: leave it pending so it can be approved once the key is set.
    return { ok: false, error: `${h.key_env} is not set on this deployment` };
  }
  let outcome;
  let json: unknown = null;
  try {
    const res = await fetch(`${AIMFOX_API}/campaigns/${encodeURIComponent(h.target_campaign_id)}/targets`, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify(aimfoxTargetsBody(h.profile_url)),
      signal: AbortSignal.timeout(20_000),
    });
    json = await res.json().catch(() => null);
    outcome = readAimfoxResponse(res.status, json);
    if (!outcome.ok && (res.status === 429 || res.status >= 500)) return outcome; // transient: stays pending
  } catch (e) {
    return { ok: false, error: `Could not reach Aimfox: ${(e as Error).message}` };
  }
  await admin
    .from("handoffs")
    .update(outcome.ok ? { status: "sent", error: null, response: json, ...decided } : { status: "failed", error: outcome.error, response: json, ...decided })
    .eq("id", h.id)
    .eq("status", "pending");
  return outcome;
}

/**
 * A lead a person moved leaves the campaign it was in: the enrollment ends as
 * handed off (kept, so the history stays) and its scheduled sends are
 * cancelled. Only active enrollments change; a finished one stays as it was.
 */
async function endSourceEnrollment(h: Pick<HandoffRow, "id" | "workspace_id" | "campaign_prospect_id" | "prospect_id">) {
  const admin = createAdminClient();
  const { data: ended } = await admin
    .from("campaign_prospects")
    .update({ status: "handed_off", handed_off_at: new Date().toISOString(), next_action_at: null })
    .eq("id", h.campaign_prospect_id)
    .eq("workspace_id", h.workspace_id)
    .in("status", ACTIVE_CP)
    .select("id");
  if (!ended?.length) return;
  await admin
    .from("sending_jobs")
    .update({ status: "cancelled", last_error: "moved", completed_at: new Date().toISOString() })
    .eq("campaign_prospect_id", h.campaign_prospect_id)
    .eq("status", "scheduled")
    .neq("action", "manual_message");
  await requestInstantlyRemoval(h.workspace_id, h.prospect_id, "moved_to_campaign");
}

const ACTIVE_CP = ["unassigned", "pending", "in_progress", "waiting_connection", "paused"];

/**
 * Adds an approved lead to another FoxAim campaign, which may be in another
 * workspace of the same company (never another company's). The lead is found
 * or created there by LinkedIn URL with its names, email and custom fields,
 * plus `sdr_name` (who they accepted). Enrolled as unassigned: the target
 * campaign's own senders pick them up, from the next tick if it is active.
 */
export async function sendFoxaimHandoff(h: HandoffRow, userId: string): Promise<{ ok: true; note: string } | { ok: false; error: string }> {
  const admin = createAdminClient();
  const decided = { decided_by: userId, decided_at: new Date().toISOString() };
  const fail = async (error: string) => {
    await admin.from("handoffs").update({ status: "failed", error, ...decided }).eq("id", h.id).in("status", ["pending", "failed"]);
    return { ok: false as const, error };
  };

  const { data: target } = await admin.from("campaigns").select("id, name, status, workspace_id, deleted_at").eq("id", h.target_campaign_id).maybeSingle();
  const t = target as { id: string; name: string; status: string; workspace_id: string; deleted_at: string | null } | null;
  if (!t || t.deleted_at) return fail("The FoxAim campaign to hand off to no longer exists");
  if (t.status === "completed" || t.status === "archived") return fail(`“${t.name}” is ${t.status}: choose another campaign on the hand-off step`);
  const { data: wss } = await admin.from("workspaces").select("id, company_id").in("id", [...new Set([h.workspace_id, t.workspace_id])]);
  const company = new Map(((wss ?? []) as { id: string; company_id: string }[]).map((w) => [w.id, w.company_id]));
  if (!company.get(h.workspace_id) || company.get(h.workspace_id) !== company.get(t.workspace_id)) {
    return fail("The FoxAim campaign to hand off to belongs to another company");
  }

  const [{ data: prospect }, { data: customRows }, { data: sender }] = await Promise.all([
    admin.from("prospects").select("*").eq("id", h.prospect_id).eq("workspace_id", h.workspace_id).maybeSingle(),
    admin.from("prospect_custom_fields").select("key, value").eq("prospect_id", h.prospect_id),
    h.account_id ? admin.from("linkedin_accounts").select("display_name").eq("id", h.account_id).maybeSingle() : Promise.resolve({ data: null }),
  ]);
  const p = prospect as Prospect | null;
  if (!p || p.deleted_at) return fail("This lead was removed");
  if (p.do_not_contact) return fail("This lead is marked do not contact");
  const parsed = p.linkedin_url_normalized ? null : parseLinkedInProfileUrl(p.linkedin_url);
  const normalizedUrl = p.linkedin_url_normalized || (parsed?.ok ? parsed.normalized : "");
  const publicIdentifier = p.public_identifier || (parsed?.ok ? parsed.publicIdentifier : "");
  if (!normalizedUrl) return fail("This lead has no valid LinkedIn URL");

  const custom: Record<string, string> = {};
  for (const r of (customRows ?? []) as { key: string; value: string | null }[]) if (r.value) custom[r.key] = r.value;
  const sdr = (sender as { display_name: string | null } | null)?.display_name?.trim();
  if (sdr) custom.sdr_name = sdr;
  if (h.note?.trim()) custom.redirect_note = h.note.trim();

  let result;
  try {
    result = await ingestProspects(
      admin,
      [{ first_name: p.first_name, last_name: p.last_name, linkedin_url: p.linkedin_url, linkedin_url_normalized: normalizedUrl, public_identifier: publicIdentifier, company: p.company, job_title: p.job_title, email: p.email, custom }],
      // A teammate's move is deliberate; an automatic hand-off never reaches someone who already replied.
      { workspaceId: t.workspace_id, campaignId: t.id, source: "handoff", allowReplied: handoffAllowsReplied(h.source) },
    );
  } catch (e) {
    return { ok: false, error: `Could not add the lead to “${t.name}”: ${(e as Error).message}` }; // stays pending: retry
  }
  if (result.skippedReplied) {
    const error = "They already replied to us in another campaign, so they weren't handed off. Answer them in the Unibox.";
    await admin.from("handoffs").update({ status: "dismissed", error, ...decided }).eq("id", h.id).in("status", ["pending", "failed"]);
    return { ok: false, error };
  }
  const note = result.addedToCampaign ? `Added to “${t.name}”` : `Already in “${t.name}”`;
  const targetProspectId = result.prospectIds[0] ?? null;
  // The new enrollment remembers the hand-off: the contact cooldown lets it through.
  if (result.addedToCampaign && targetProspectId) {
    await admin.from("campaign_prospects").update({ handoff_id: h.id }).eq("campaign_id", t.id).eq("prospect_id", targetProspectId).is("handoff_id", null);
  }
  if (handoffAllowsReplied(h.source)) await endSourceEnrollment(h);
  await admin
    .from("handoffs")
    .update({ status: "sent", error: null, response: { target_workspace_id: t.workspace_id, target_prospect_id: targetProspectId, added: result.addedToCampaign }, ...decided })
    .eq("id", h.id)
    .in("status", ["pending", "failed"]);
  const via = h.source === "manual" ? " (moved by a teammate)" : h.source === "booking" ? ` (replied${sdr ? ` to ${sdr}` : ""} and was sent a booking link)` : sdr ? ` (accepted ${sdr}'s invitation)` : "";
  await recordActivity({ workspaceId: t.workspace_id, kind: "handoff_received", title: `${fullName(p)} was handed off to ${t.name}${via}`, campaignId: t.id, prospectId: targetProspectId }).catch(() => {});
  return { ok: true, note: t.status === "draft" ? `${note} (a draft: they start when it launches)` : note };
}

export type HandoffDecision = { ok: true; note: string; status: "sent" | "dismissed" | "skipped" } | { ok: false; error: string };

/**
 * One person's decision on one hand-off, wherever it was made (the app or a
 * Slack button). Only pending or failed hand-offs can be decided, and a lead
 * who replied since being queued is never handed off.
 */
export async function decideHandoff(handoffId: string, workspaceId: string, userId: string, decision: "approve" | "dismiss"): Promise<HandoffDecision> {
  const admin = createAdminClient();
  const { data } = await admin
    .from("handoffs")
    .select("*, campaign_prospects!handoffs_workspace_id_campaign_prospect_id_fkey(replied_at)")
    .eq("id", handoffId)
    .eq("workspace_id", workspaceId)
    .maybeSingle();
  const h = data as (HandoffRow & { campaign_prospects: { replied_at: string | null } | null }) | null;
  if (!h) return { ok: false, error: "Hand-off not found" };
  if (h.status === "sent") return { ok: true, status: "skipped", note: "Already handed off" };
  if (h.status === "dismissed") return { ok: true, status: "skipped", note: "Already dismissed" };
  if (decision === "dismiss") {
    await admin.from("handoffs").update({ status: "dismissed", decided_by: userId, decided_at: new Date().toISOString() }).eq("id", h.id).in("status", ["pending", "failed"]);
    await clearHandoffNotifications(workspaceId, [h.id]);
    return { ok: true, status: "dismissed", note: "Dismissed" };
  }
  if (!handoffAllowsReplied(h.source) && h.campaign_prospects?.replied_at) return { ok: true, status: "skipped", note: "They replied in the meantime, so they weren't handed off. Answer them in the Unibox." };
  const r = await sendHandoff(h, userId);
  if (r.ok) await clearHandoffNotifications(workspaceId, [h.id]);
  return r.ok ? { ok: true, status: "sent", note: r.note } : { ok: false, error: r.error };
}

/** A teammate's name for messages: their profile name, else email, else "A teammate". */
async function personName(userId: string | null | undefined): Promise<string> {
  if (!userId) return "A teammate";
  const { data } = await createAdminClient().from("profiles").select("full_name, email").eq("id", userId).maybeSingle();
  const p = data as { full_name: string | null; email: string | null } | null;
  return p?.full_name?.trim() || p?.email || "A teammate";
}

export type MoveResult = { queued: number; alreadyQueued: number; skipped: number; handoffIds: string[] };

/**
 * A person moves leads to one or more FoxAim campaigns (e.g. a client's hiring
 * manager campaign and their own). Each lead and target becomes one manual
 * hand-off, queued for approval like the ones a hand-off step queues, unless
 * `announce` is false (the caller approves them right away). Nothing is sent
 * and the leads stay in their campaign until a hand-off is approved.
 *
 * `targetIds` must already be checked: campaigns of the same company the
 * person may hand off to (see loadHandoffTargets).
 */
export async function queueManualHandoffs(opts: {
  workspaceId: string;
  userId: string;
  campaignProspectIds: string[];
  targetIds: string[];
  note?: string | null;
  announce?: boolean;
}): Promise<MoveResult> {
  const admin = createAdminClient();
  const note = opts.note?.trim() || null;
  const result: MoveResult = { queued: 0, alreadyQueued: 0, skipped: 0, handoffIds: [] };
  const { data: rows, error } = await admin
    .from("campaign_prospects")
    .select("*, prospects(*), campaigns(*)")
    .eq("workspace_id", opts.workspaceId)
    .in("id", opts.campaignProspectIds);
  if (error) throw new Error(error.message);

  const { data: targetRows } = await admin.from("campaigns").select("id, name").in("id", opts.targetIds);
  const targetName = new Map(((targetRows ?? []) as { id: string; name: string }[]).map((t) => [t.id, t.name]));
  const mover = opts.announce === false ? "" : await personName(opts.userId);

  for (const row of (rows ?? []) as (CampaignProspect & { prospects: Prospect | null; campaigns: Campaign | null })[]) {
    const p = row.prospects;
    const c = row.campaigns;
    if (!p || !c || p.deleted_at || p.do_not_contact) {
      result.skipped += opts.targetIds.length;
      continue;
    }
    for (const targetId of opts.targetIds) {
      if (targetId === row.campaign_id || !targetName.has(targetId)) {
        result.skipped++;
        continue;
      }
      const { data: inserted, error: insertError } = await admin
        .from("handoffs")
        .insert({
          workspace_id: opts.workspaceId,
          campaign_id: row.campaign_id,
          campaign_prospect_id: row.id,
          prospect_id: p.id,
          account_id: row.assigned_account_id,
          provider: "foxaim",
          source: "manual",
          target_campaign_id: targetId,
          key_env: FOXAIM_HANDOFF,
          profile_url: p.linkedin_url,
          note,
          requested_by: opts.userId,
        })
        .select("id")
        .maybeSingle();
      if (insertError?.code === "23505") {
        result.alreadyQueued++;
        continue;
      }
      if (insertError || !inserted) throw new Error(`handoff insert failed: ${insertError?.message ?? "no row"}`);
      const id = (inserted as { id: string }).id;
      result.queued++;
      result.handoffIds.push(id);
      if (opts.announce !== false) {
        await announceMove(c, row, p, id, handoffDestination("foxaim", targetName.get(targetId)), mover, note).catch((e) =>
          logger.warn("handoff.announce_failed", { cp: row.id, error: (e as Error).message }),
        );
      }
    }
  }
  logger.info("handoff.moves_queued", { workspace: opts.workspaceId, ...result, handoffIds: undefined });
  return result;
}

async function announceMove(c: Campaign, cp: CampaignProspect, p: Prospect, handoffId: string, destination: string, mover: string, note: string | null) {
  const admin = createAdminClient();
  const name = fullName(p);
  const [{ data: sender }, { data: conv }] = await Promise.all([
    cp.assigned_account_id ? admin.from("linkedin_accounts").select("display_name").eq("id", cp.assigned_account_id).maybeSingle() : Promise.resolve({ data: null }),
    cp.assigned_account_id
      ? admin.from("conversations").select("id").eq("account_id", cp.assigned_account_id).eq("prospect_id", p.id).limit(1).maybeSingle()
      : Promise.resolve({ data: null }),
  ]);
  await notifyWorkspace(c.workspace_id, { kind: "handoff_pending", title: `${name} is ready to hand off`, body: `${mover} wants to move them from ${c.name} to ${destination}.`, link: handoffLink(handoffId) }, "member");
  await recordActivity({ workspaceId: c.workspace_id, kind: "handoff_pending", title: `${mover} asked to move ${name} from ${c.name} to ${destination}`, campaignId: c.id, prospectId: p.id, accountId: cp.assigned_account_id });
  if (slackConfigured()) {
    await postHandoffToSlack(c, cp, p, (sender as { display_name: string | null } | null)?.display_name ?? null, (conv as { id: string } | null)?.id ?? null, handoffId, destination, { by: mover, note });
  }
}

const BOOKING_NOTE = "Replied, and was sent a link to book a call";

/**
 * The SDR answered someone who replied with a booking link (e.g. Andy's
 * cal.com page). A reply stops the hand-off step, so queue the hand-off now,
 * to the hand-off step's FoxAim campaign, for approval like any other. Once
 * per enrollment and target; never if a hand-off there is already pending or
 * sent. Never throws.
 */
export async function queueHandoffOnBookingLink(a: { conversationId: string; text: string }): Promise<"queued" | "skipped"> {
  if (!hasBookingLink(a.text)) return "skipped";
  try {
    const admin = createAdminClient();
    const { data: conv } = await admin.from("conversations").select("id, workspace_id, account_id, prospect_id").eq("id", a.conversationId).maybeSingle();
    if (!conv?.prospect_id || !conv.account_id) return "skipped";
    const { data: enrollments } = await admin
      .from("campaign_prospects")
      .select("*, prospects(*), campaigns(*)")
      .eq("workspace_id", conv.workspace_id)
      .eq("prospect_id", conv.prospect_id)
      .eq("assigned_account_id", conv.account_id)
      .order("created_at", { ascending: false })
      .limit(5);
    for (const row of (enrollments ?? []) as (CampaignProspect & { prospects: Prospect | null; campaigns: Campaign | null })[]) {
      const c = row.campaigns;
      const p = row.prospects;
      if (!c || !p || (c as Campaign & { deleted_at?: string | null }).deleted_at || p.deleted_at || p.do_not_contact) continue;
      const { data: steps } = await admin.from("campaign_steps").select("*").eq("campaign_id", c.id).eq("action", "handoff").order("position");
      const step = ((steps ?? []) as CampaignStep[]).find((s) => handoffConfig(s).provider === "foxaim");
      if (!step) continue;
      const target = handoffConfig(step).targetCampaignId;
      const { data: open } = await admin
        .from("handoffs")
        .select("id")
        .eq("campaign_prospect_id", row.id)
        .eq("target_campaign_id", target)
        .in("status", ["pending", "failed", "sent"])
        .limit(1);
      if (open?.length) return "skipped";
      const { data: inserted, error } = await admin
        .from("handoffs")
        .insert({
          workspace_id: c.workspace_id,
          campaign_id: c.id,
          campaign_prospect_id: row.id,
          prospect_id: p.id,
          account_id: row.assigned_account_id,
          provider: "foxaim",
          source: "booking",
          target_campaign_id: target,
          key_env: FOXAIM_HANDOFF,
          profile_url: p.linkedin_url,
        })
        .select("id")
        .maybeSingle();
      if (error?.code === "23505") return "skipped"; // already queued once for this enrollment
      if (error || !inserted) throw new Error(error?.message ?? "no row");
      const id = (inserted as { id: string }).id;
      await announceBooking(c, row, p, id, conv.id as string, await destinationOf("foxaim", target)).catch((e) => logger.warn("handoff.announce_failed", { cp: row.id, error: (e as Error).message }));
      logger.info("handoff.booking_queued", { campaign: c.id, cp: row.id, handoff: id });
      return "queued";
    }
  } catch (e) {
    logger.warn("handoff.booking_queue_failed", { conversation: a.conversationId, error: (e as Error).message });
  }
  return "skipped";
}

async function announceBooking(c: Campaign, cp: CampaignProspect, p: Prospect, handoffId: string, conversationId: string, destination: string) {
  const { data: sender } = cp.assigned_account_id ? await createAdminClient().from("linkedin_accounts").select("display_name").eq("id", cp.assigned_account_id).maybeSingle() : { data: null };
  const senderName = (sender as { display_name: string | null } | null)?.display_name ?? null;
  const name = fullName(p);
  await notifyWorkspace(c.workspace_id, { kind: "handoff_pending", title: `${name} is ready to hand off`, body: `Replied in ${c.name} and ${senderName ?? "the SDR"} sent them a booking link. Hand off to ${destination}?`, link: handoffLink(handoffId) }, "member");
  await recordActivity({ workspaceId: c.workspace_id, kind: "handoff_pending", title: `${name} was sent a booking link and is waiting for hand-off approval (${c.name})`, campaignId: c.id, prospectId: p.id, accountId: cp.assigned_account_id });
  if (slackConfigured()) await postHandoffToSlack(c, cp, p, senderName, conversationId, handoffId, destination, { by: senderName ?? "The SDR", note: BOOKING_NOTE });
}
