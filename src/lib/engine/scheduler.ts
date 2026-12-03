import "server-only";
/**
 * Campaign scheduler. Turns due campaign prospects into sending_jobs.
 * It never sends anything itself: jobs are executed by the executor after
 * passing the safety gate. Separation means multiple campaigns sharing one
 * LinkedIn account are throttled together by the account-level gate.
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";
import { notifyWorkspace, recordActivity } from "@/lib/audit";
import type { Campaign, CampaignProspect, CampaignStep, Prospect } from "@/lib/db/types";
import { roundRobinAssign } from "@/lib/campaigns/assignment";
import { findRecentContacts } from "@/lib/campaigns/recent-contact";
import { findTeamConnections } from "@/lib/campaigns/team-connections";
import { isWithinWindow } from "./window";
import { prospectVariables, renderStep } from "./render";

const MAX_NEW_JOBS_PER_ACCOUNT_PER_TICK = 3;
export const INVITE_EXPIRY_DAYS = 30;

export async function scheduleCampaigns(now = new Date()) {
  const admin = createAdminClient();
  const { data: campaigns } = await admin.from("campaigns").select("*").eq("status", "active").is("deleted_at", null);
  const stats = { campaigns: 0, jobs: 0, completed: 0 };
  for (const c of (campaigns ?? []) as Campaign[]) {
    try {
      if (c.end_at && Date.parse(c.end_at) <= now.getTime()) {
        await completeCampaign(c, "end date reached");
        stats.completed++;
        continue;
      }
      if (c.start_at && Date.parse(c.start_at) > now.getTime()) continue;
      stats.campaigns++;
      stats.jobs += await scheduleCampaign(c, now);
      if (await maybeComplete(c)) stats.completed++;
    } catch (e) {
      logger.error("scheduler.campaign_failed", { campaign: c.id, error: (e as Error).message });
    }
  }
  return stats;
}

export async function eligibleSenders(campaign: Pick<Campaign, "id" | "workspace_id">) {
  const admin = createAdminClient();
  const { data } = await admin
    .from("campaign_senders")
    .select("account_id, is_paused, linkedin_accounts!inner(id, status, is_paused, is_locked, deleted_at, workspace_id)")
    .eq("campaign_id", campaign.id)
    .eq("workspace_id", campaign.workspace_id);
  return (data ?? []).map((s) => {
    const a = s.linkedin_accounts as unknown as { status: string; is_paused: boolean; is_locked: boolean; deleted_at: string | null; workspace_id: string };
    return {
      accountId: s.account_id as string,
      eligible: !s.is_paused && a.status === "running" && !a.is_paused && !a.is_locked && !a.deleted_at && a.workspace_id === campaign.workspace_id,
    };
  });
}

/** Round-robin assignment for prospects that don't have a sender yet. Never reassigns. */
export async function assignUnassigned(campaign: Pick<Campaign, "id" | "workspace_id" | "assignment_mode">) {
  if (campaign.assignment_mode !== "round_robin") return 0;
  const admin = createAdminClient();
  const senders = await eligibleSenders(campaign);
  if (!senders.some((s) => s.eligible)) return 0;
  const { data: unassigned } = await admin
    .from("campaign_prospects")
    .select("id, prospect_id, prospects(provider_id, public_identifier)")
    .eq("campaign_id", campaign.id)
    .is("assigned_account_id", null)
    .in("status", ["pending", "unassigned"])
    .limit(1000);
  if (!unassigned?.length) return 0;
  const { data: loads } = await admin
    .from("campaign_prospects")
    .select("assigned_account_id")
    .eq("campaign_id", campaign.id)
    .not("assigned_account_id", "is", null)
    .in("status", ["pending", "in_progress", "waiting_connection"]);
  const loadMap = new Map<string, number>();
  for (const l of loads ?? []) loadMap.set(l.assigned_account_id as string, (loadMap.get(l.assigned_account_id as string) ?? 0) + 1);
  const { data: settings } = await admin.from("account_settings").select("account_id, daily_action_limit").in("account_id", senders.map((s) => s.accountId));
  const cap = new Map((settings ?? []).map((s) => [s.account_id as string, s.daily_action_limit as number]));
  // Prefer a sender who is already connected to the prospect.
  let connectedTo = new Map<string, string[]>();
  let primaryAccountId: string | null = null;
  try {
    const tc = await findTeamConnections(
      admin,
      campaign.workspace_id,
      unassigned.map((u) => {
        const p = u.prospects as unknown as { provider_id: string | null; public_identifier: string | null } | null;
        return { key: u.id as string, providerId: p?.provider_id, publicIdentifier: p?.public_identifier };
      }),
    );
    connectedTo = tc.matches;
    primaryAccountId = tc.primaryAccountId;
  } catch (e) {
    logger.warn("scheduler.team_connections_failed", { campaign: campaign.id, error: (e as Error).message });
  }
  // A person another sender contacted within the cooldown goes to that same
  // sender; any other account would be blocked by the contact check.
  try {
    const recent = await findRecentContacts(admin, campaign.workspace_id, unassigned.map((u) => u.prospect_id as string));
    const eligible = new Set(senders.filter((s) => s.eligible).map((s) => s.accountId));
    for (const u of unassigned) {
      const r = recent.matches.get(u.prospect_id as string);
      if (r && eligible.has(r.accountId)) connectedTo.set(u.id as string, [r.accountId]);
    }
  } catch (e) {
    logger.warn("scheduler.recent_contacts_failed", { campaign: campaign.id, error: (e as Error).message });
  }
  const assignment = roundRobinAssign(
    unassigned.map((u) => u.id as string),
    senders.map((s) => ({ ...s, currentLoad: loadMap.get(s.accountId) ?? 0, dailyCapacity: cap.get(s.accountId) ?? 1 })),
    connectedTo,
    primaryAccountId,
  );
  const byAccount = new Map<string, string[]>();
  for (const [cp, acc] of assignment) byAccount.set(acc, [...(byAccount.get(acc) ?? []), cp]);
  for (const [acc, ids] of byAccount) {
    await admin.from("campaign_prospects").update({ assigned_account_id: acc, status: "pending", next_action_at: new Date().toISOString() }).in("id", ids).is("assigned_account_id", null);
  }
  return assignment.size;
}

async function scheduleCampaign(c: Campaign, now: Date): Promise<number> {
  const admin = createAdminClient();
  await assignUnassigned(c);
  // Invitations never accepted within the expiry window end the sequence for that prospect.
  await admin
    .from("campaign_prospects")
    .update({ status: "completed", completed_at: now.toISOString(), last_error: "Invitation not accepted" })
    .eq("campaign_id", c.id)
    .eq("status", "waiting_connection")
    .lt("invited_at", new Date(now.getTime() - INVITE_EXPIRY_DAYS * 86400_000).toISOString());
  if (!isWithinWindow(now, c)) return 0;

  const { data: stepRows } = await admin.from("campaign_steps").select("*").eq("campaign_id", c.id).order("position");
  const steps = (stepRows ?? []) as CampaignStep[];
  if (steps.length === 0) return 0;

  const senders = (await eligibleSenders(c)).filter((s) => s.eligible).map((s) => s.accountId);
  if (senders.length === 0) return 0;

  let created = 0;
  for (const accountId of senders) {
    const { data: due } = await admin
      .from("campaign_prospects")
      .select("*")
      .eq("campaign_id", c.id)
      .eq("assigned_account_id", accountId)
      .in("status", ["pending", "in_progress"])
      .lte("next_action_at", now.toISOString())
      .order("next_action_at")
      .limit(MAX_NEW_JOBS_PER_ACCOUNT_PER_TICK);
    for (const cp of (due ?? []) as CampaignProspect[]) {
      if (await scheduleProspect(c, steps, cp)) created++;
    }
  }
  return created;
}

async function scheduleProspect(c: Campaign, steps: CampaignStep[], cp: CampaignProspect): Promise<boolean> {
  const admin = createAdminClient();
  const step = steps[cp.current_step];
  if (!step) {
    await admin.from("campaign_prospects").update({ status: "completed", completed_at: new Date().toISOString(), next_action_at: null }).eq("id", cp.id);
    return false;
  }
  if (step.action === "message" && cp.connection_status === "pending") {
    await admin.from("campaign_prospects").update({ status: "waiting_connection", next_action_at: null }).eq("id", cp.id);
    return false;
  }

  const idempotencyKey = `cp:${cp.id}:step:${step.id}`;
  const { data: existing } = await admin.from("sending_jobs").select("id, status").eq("idempotency_key", idempotencyKey).maybeSingle();

  if (existing) {
    if (existing.status === "cancelled") {
      // Revive: same job, same stored message (never regenerated).
      await admin.from("sending_jobs").update({ status: "scheduled", scheduled_at: new Date().toISOString(), last_error: null, completed_at: null }).eq("id", existing.id).eq("status", "cancelled");
      await admin.from("campaign_prospects").update({ status: "in_progress", next_action_at: null }).eq("id", cp.id);
      return true;
    }
    // A job already exists (scheduled/executing/unknown/done): don't create another.
    await admin.from("campaign_prospects").update({ next_action_at: null }).eq("id", cp.id);
    return false;
  }

  const { data: prospect } = await admin.from("prospects").select("*").eq("id", cp.prospect_id).eq("workspace_id", c.workspace_id).single();
  if (!prospect) return false;
  const { data: customRows } = await admin.from("prospect_custom_fields").select("key, value").eq("prospect_id", cp.prospect_id);
  const custom = Object.fromEntries((customRows ?? []).map((r) => [r.key as string, (r.value as string) ?? ""]));
  const rendered = renderStep({ step, campaign: c, campaignProspectId: cp.id, vars: prospectVariables(prospect as Prospect, custom) });

  if (!rendered.ok) {
    await admin.from("campaign_prospects").update({ status: "skipped", last_error: rendered.error, next_action_at: null }).eq("id", cp.id);
    await recordActivity({ workspaceId: c.workspace_id, kind: "prospect_skipped", title: `Skipped a prospect in ${c.name}: ${rendered.error}`, campaignId: c.id, prospectId: cp.prospect_id });
    return false;
  }

  const { error } = await admin.from("sending_jobs").insert({
    workspace_id: c.workspace_id,
    account_id: cp.assigned_account_id,
    action: step.action,
    idempotency_key: idempotencyKey,
    campaign_id: c.id,
    campaign_prospect_id: cp.id,
    step_id: step.id,
    prospect_id: cp.prospect_id,
    target_provider_id: (prospect as Prospect).provider_id,
    template_body: step.body,
    rendered_message: rendered.message,
    rendered_subject: rendered.subject,
    scheduled_at: new Date().toISOString(),
  });
  if (error) {
    if (error.code === "23505") return false; // another worker created it first
    throw new Error(`job insert failed: ${error.message}`);
  }
  await admin.from("campaign_prospects").update({ status: "in_progress", next_action_at: null }).eq("id", cp.id);
  return true;
}

async function maybeComplete(c: Campaign) {
  const admin = createAdminClient();
  const { count: open } = await admin
    .from("campaign_prospects")
    .select("id", { count: "exact", head: true })
    .eq("campaign_id", c.id)
    .in("status", ["pending", "in_progress", "waiting_connection", "unassigned", "paused"]);
  const { count: total } = await admin.from("campaign_prospects").select("id", { count: "exact", head: true }).eq("campaign_id", c.id);
  if ((total ?? 0) > 0 && (open ?? 0) === 0) {
    await completeCampaign(c, "all prospects processed");
    return true;
  }
  return false;
}

async function completeCampaign(c: Campaign, reason: string) {
  const admin = createAdminClient();
  const { data } = await admin.from("campaigns").update({ status: "completed", completed_at: new Date().toISOString() }).eq("id", c.id).eq("status", "active").select("id");
  if (!data?.length) return;
  await admin.rpc("engine_cancel_jobs", { p_account_id: null, p_campaign_id: c.id, p_reason: "campaign_completed" });
  await notifyWorkspace(c.workspace_id, { kind: "campaign_completed", title: `Campaign “${c.name}” completed`, body: reason, link: `/campaigns/${c.id}` });
  await recordActivity({ workspaceId: c.workspace_id, kind: "campaign_completed", title: `Campaign “${c.name}” completed`, campaignId: c.id });
}
