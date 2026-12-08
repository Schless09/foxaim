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
import { isValidEmail, normalizeEmail } from "@/lib/email/address";
import { instantlyCall, InstantlyError } from "@/lib/instantly/client";
import {
  AIMFOX_API,
  AIMFOX_KEY_ENV_RE,
  aimfoxTargetsBody,
  decidedSlackBlocks,
  DEFAULT_INSTANTLY_KEY_ENV,
  handoffConfig,
  handoffDecidedNote,
  handoffSlackMessage,
  instantlyLeadBody,
  instantlyStepConfig,
  INSTANTLY_KEY_ENV_RE,
  readAimfoxResponse,
  readInstantlyResponse,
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
  /** "aimfox" (approved by a person) or "instantly" (added automatically). */
  provider?: string;
  email?: string | null;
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
export async function queueHandoff(c: Campaign, steps: CampaignStep[], step: CampaignStep, cp: CampaignProspect): Promise<"queued" | "skipped" | "exists"> {
  const admin = createAdminClient();
  const { data: prospect } = await admin.from("prospects").select("*").eq("id", cp.prospect_id).eq("workspace_id", c.workspace_id).single();
  const p = prospect as Prospect | null;
  const { targetCampaignId, keyEnv } = handoffConfig(step);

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
        target_campaign_id: targetCampaignId,
        key_env: AIMFOX_KEY_ENV_RE.test(keyEnv) ? keyEnv : "AIMFOX_API_KEY",
        profile_url: p.linkedin_url,
      })
      .select("id")
      .maybeSingle();
    if (error && error.code !== "23505") throw new Error(`handoff insert failed: ${error.message}`);
    outcome = inserted ? "queued" : "exists";
    handoffId = (inserted as { id: string } | null)?.id ?? null;
  }

  await movePastStep(steps, cp);

  if (outcome === "queued" && p) await announce(c, cp, p, handoffId).catch((e) => logger.warn("handoff.announce_failed", { cp: cp.id, error: (e as Error).message }));
  logger.info("handoff.queued", { campaign: c.id, cp: cp.id, outcome });
  return outcome;
}

/** Moves a prospect past a step that sends nothing itself: the next step on its track, or done. */
async function movePastStep(steps: CampaignStep[], cp: CampaignProspect) {
  const list = stepsForTrack(steps, trackOf(cp));
  const next = list[cp.current_step + 1];
  const now = new Date();
  await createAdminClient()
    .from("campaign_prospects")
    .update(
      next
        ? { current_step: cp.current_step + 1, status: "in_progress", next_action_at: new Date(now.getTime() + next.delay_minutes * 60_000).toISOString() }
        : { current_step: cp.current_step + 1, status: "completed", completed_at: now.toISOString(), next_action_at: null },
    )
    .eq("id", cp.id);
}

/** How long a prospect waits on an "Add to Instantly" step before trying again after a rate limit or outage. */
const INSTANTLY_RETRY_MS = 15 * 60_000;

export type InstantlyPushOutcome = "sent" | "failed" | "skipped" | "retry";

/**
 * A prospect reached an "Add to Instantly" step: add them to the Instantly
 * campaign (no approval), record it as a hand-off and move past the step.
 * A lead Instantly can't take (no email, say) is recorded as failed and shows
 * on the Hand-offs page; a rate limit or outage leaves the prospect on the
 * step to try again later. Safe to call twice (one hand-off per prospect and step).
 */
export async function pushToInstantly(c: Campaign, steps: CampaignStep[], step: CampaignStep, cp: CampaignProspect): Promise<InstantlyPushOutcome> {
  const admin = createAdminClient();
  const { data: prospect } = await admin.from("prospects").select("*").eq("id", cp.prospect_id).eq("workspace_id", c.workspace_id).single();
  const p = prospect as Prospect | null;
  if (!p || p.deleted_at || p.do_not_contact || cp.replied_at) {
    // A reply means a live conversation: never start emailing them.
    await movePastStep(steps, cp);
    logger.info("instantly_step.skipped", { campaign: c.id, cp: cp.id });
    return "skipped";
  }

  const { targetCampaignId, keyEnv } = instantlyStepConfig(step);
  const { data: existing } = await admin.from("handoffs").select("*").eq("campaign_prospect_id", cp.id).eq("step_id", step.id).maybeSingle();
  let row = existing as HandoffRow | null;
  if (row && row.status !== "pending") {
    await movePastStep(steps, cp);
    return row.status === "sent" ? "sent" : "failed";
  }
  if (!row) {
    const { data: inserted, error } = await admin
      .from("handoffs")
      .insert({
        workspace_id: c.workspace_id,
        campaign_id: c.id,
        campaign_prospect_id: cp.id,
        step_id: step.id,
        prospect_id: p.id,
        account_id: cp.assigned_account_id,
        provider: "instantly",
        status: "pending",
        target_campaign_id: targetCampaignId,
        key_env: INSTANTLY_KEY_ENV_RE.test(keyEnv) ? keyEnv : DEFAULT_INSTANTLY_KEY_ENV,
        profile_url: p.linkedin_url,
        email: normalizeEmail(p.email),
      })
      .select("*")
      .maybeSingle();
    if (error && error.code !== "23505") throw new Error(`instantly handoff insert failed: ${error.message}`);
    if (!inserted) return "retry"; // another tick inserted it first and is sending it
    row = inserted as HandoffRow;
  }

  const r = await sendInstantlyHandoff(row, null);
  if (!r.ok && r.transient) {
    await admin.from("campaign_prospects").update({ next_action_at: new Date(Date.now() + INSTANTLY_RETRY_MS).toISOString() }).eq("id", cp.id);
    logger.warn("instantly_step.retry_later", { campaign: c.id, cp: cp.id, error: r.error });
    return "retry";
  }
  await movePastStep(steps, cp);
  const name = fullName(p);
  await recordActivity({
    workspaceId: c.workspace_id,
    kind: r.ok ? "instantly_added" : "instantly_failed",
    title: r.ok ? `${name} was added to the Instantly campaign (${c.name})` : `${name} couldn't be added to Instantly (${c.name}): ${r.error}`,
    campaignId: c.id,
    prospectId: p.id,
    accountId: cp.assigned_account_id,
  }).catch((e) => logger.warn("instantly_step.activity_failed", { cp: cp.id, error: (e as Error).message }));
  logger.info("instantly_step.done", { campaign: c.id, cp: cp.id, ok: r.ok });
  return r.ok ? "sent" : "failed";
}

type InstantlyResult = { ok: true; note: string } | { ok: false; error: string; transient?: boolean };

/**
 * Adds a lead to its Instantly campaign and records the outcome on the hand-off.
 * Reads the lead's current email and custom fields, so Retry after fixing the
 * email works. A transient failure (rate limit, Instantly down) changes nothing.
 * `userId` is the person retrying, or null when the engine adds the lead.
 */
export async function sendInstantlyHandoff(h: HandoffRow, userId: string | null): Promise<InstantlyResult> {
  const admin = createAdminClient();
  const decided = { decided_by: userId, decided_at: new Date().toISOString() };
  const fail = async (error: string, extra: Record<string, unknown> = {}): Promise<InstantlyResult> => {
    await admin.from("handoffs").update({ status: "failed", error, ...extra, ...decided }).eq("id", h.id).in("status", ["pending", "failed"]);
    return { ok: false, error };
  };

  if (!INSTANTLY_KEY_ENV_RE.test(h.key_env) || !process.env[h.key_env]?.trim()) return fail(`${h.key_env} is not set on this deployment`);
  const [{ data: prospect }, { data: customRows }] = await Promise.all([
    admin.from("prospects").select("*").eq("id", h.prospect_id).eq("workspace_id", h.workspace_id).maybeSingle(),
    admin.from("prospect_custom_fields").select("key, value").eq("prospect_id", h.prospect_id),
  ]);
  const p = prospect as Prospect | null;
  if (!p || p.deleted_at || p.do_not_contact) return fail("This lead was removed or marked do not contact");
  const email = normalizeEmail(p.email);
  if (!email || !isValidEmail(email)) return fail("No email address for this lead. Add one, then Retry.", { email: null });

  const custom = Object.fromEntries((customRows ?? []).map((r) => [r.key as string, (r.value as string) ?? ""]));
  const body = instantlyLeadBody(h.target_campaign_id, { ...p, email }, custom);
  let status = 200;
  let json: unknown = null;
  try {
    json = await instantlyCall(h.key_env, "POST", "/leads", body);
  } catch (e) {
    if (e instanceof InstantlyError && e.status > 0) {
      status = e.status;
      const raw = e.message.replace(/^Instantly \d+: /, "");
      let message = raw;
      try {
        message = String((JSON.parse(raw) as { message?: unknown }).message ?? raw);
      } catch {}
      json = { message: message.slice(0, 200) };
    } else {
      return { ok: false, transient: true, error: `Could not reach Instantly: ${(e as Error).message}` };
    }
  }
  const outcome = readInstantlyResponse(status, json);
  if (!outcome.ok && outcome.transient) return { ok: false, transient: true, error: outcome.error };
  if (!outcome.ok) return fail(outcome.error, { email, response: json });
  await admin.from("handoffs").update({ status: "sent", error: null, email, response: json, ...decided }).eq("id", h.id).in("status", ["pending", "failed"]);
  return outcome;
}

async function announce(c: Campaign, cp: CampaignProspect, p: Prospect, handoffId: string | null) {
  const admin = createAdminClient();
  const name = fullName(p);
  const [{ data: sender }, { data: conv }] = await Promise.all([
    cp.assigned_account_id ? admin.from("linkedin_accounts").select("display_name").eq("id", cp.assigned_account_id).maybeSingle() : Promise.resolve({ data: null }),
    cp.assigned_account_id
      ? admin.from("conversations").select("id").eq("account_id", cp.assigned_account_id).eq("prospect_id", p.id).limit(1).maybeSingle()
      : Promise.resolve({ data: null }),
  ]);
  const senderName = (sender as { display_name: string | null } | null)?.display_name ?? null;
  await notifyWorkspace(c.workspace_id, { kind: "handoff_pending", title: `${name} is ready to hand off to Aimfox`, body: `Accepted in ${c.name} and hasn't replied.`, link: handoffLink(handoffId) }, "member");
  await recordActivity({ workspaceId: c.workspace_id, kind: "handoff_pending", title: `${name} is waiting for hand-off approval (${c.name})`, campaignId: c.id, prospectId: p.id, accountId: cp.assigned_account_id });

  if (slackConfigured()) await postHandoffToSlack(c, cp, p, senderName, (conv as { id: string } | null)?.id ?? null, handoffId);
}

async function postHandoffToSlack(
  c: Pick<Campaign, "name">,
  cp: Pick<CampaignProspect, "connected_at" | "track_started_at">,
  p: Prospect,
  senderName: string | null,
  conversationId: string | null,
  handoffId: string | null,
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
    .select("id, account_id, campaigns(name), prospects(*), campaign_prospects(connected_at, track_started_at)")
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
    const r = await postHandoffToSlack(c, cp, p, (sender as { display_name: string | null } | null)?.display_name ?? null, (conv as { id: string } | null)?.id ?? null, h.id as string);
    if (!r.ok) return { posted, error: r.error };
    posted++;
  }
  return { posted };
}

/** Adds an approved lead to the Aimfox campaign (or retries an Instantly add). Updates the hand-off's status. */
export async function sendHandoff(h: HandoffRow, userId: string): Promise<{ ok: true; note: string } | { ok: false; error: string }> {
  if (h.provider === "instantly") return sendInstantlyHandoff(h, userId);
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
    .select("*, campaign_prospects(replied_at)")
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
  if (h.campaign_prospects?.replied_at) return { ok: true, status: "skipped", note: "They replied in the meantime, so they weren't handed off. Answer them in the Unibox." };
  const r = await sendHandoff(h, userId);
  if (r.ok) await clearHandoffNotifications(workspaceId, [h.id]);
  return r.ok ? { ok: true, status: "sent", note: r.note } : { ok: false, error: r.error };
}
