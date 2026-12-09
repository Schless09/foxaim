"use server";
import { findRecentContacts } from "@/lib/campaigns/recent-contact";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { action, check, UserFacingError } from "@/lib/actions";
import { getWorkspaces, requireWorkspace } from "@/lib/auth/context";
import { hasRole } from "@/lib/db/types";
import { handoffConfig } from "@/lib/handoffs/shared";
import { createAdminClient } from "@/lib/supabase/admin";
import { audit, recordActivity } from "@/lib/audit";
import { isValidTimeZone } from "@/lib/engine/window";
import { assignUnassigned, eligibleSenders, rebalanceUncontacted } from "@/lib/engine/scheduler";
import { isAppendOnly, validateCampaign } from "@/lib/campaigns/sequence";
import { normalizeSenderRule } from "@/lib/campaigns/step-senders";
import { validateSpintax } from "@/lib/spintax";
import { orderByTrack, STEP_TRACKS, TRACK_LABEL, triggersOf, type StepTrack } from "@/lib/campaigns/triggers";
import { REPLY_INTENTS, ROUTE_OPTIONS } from "@/lib/campaigns/intents";
import { splitWarmLeads } from "@/lib/campaigns/warm-split";
import type { Campaign } from "@/lib/db/types";
import { holdEmailJobs, resumeEmailHeldProspects } from "@/lib/campaigns/email-hold";
import { AUDIENCE_REQUIRED, CAMPAIGN_AUDIENCES } from "@/lib/campaigns/audience";
import { loadProspectSample } from "@/lib/campaigns/builder-data";
import { loadHandoffTargets } from "@/lib/handoffs/targets";
import { queueManualHandoffs } from "@/lib/handoffs";

const audience = z.enum(CAMPAIGN_AUDIENCES, { error: AUDIENCE_REQUIRED });

async function loadCampaign(id: string) {
  const ctx = await requireWorkspace("manager");
  const { data } = await ctx.supabase.from("campaigns").select("*").eq("id", id).eq("workspace_id", ctx.workspace.id).is("deleted_at", null).maybeSingle();
  if (!data) throw new UserFacingError("Campaign not found");
  return { ...ctx, campaign: data as Campaign };
}

const refresh = (id?: string) => {
  revalidatePath("/campaigns");
  if (id) revalidatePath(`/campaigns/${id}`, "layout");
};

export const createCampaign = action(z.object({ name: z.string().trim().min(1, "Give your campaign a name").max(120), audience }), async ({ name, audience }) => {
  const { supabase, workspace, user } = await requireWorkspace("manager");
  const { data: ws } = await supabase.from("workspace_settings").select("default_timezone").eq("workspace_id", workspace.id).single();
  const data = check(
    await supabase.from("campaigns").insert({ workspace_id: workspace.id, name, audience, created_by: user.id, timezone: ws?.default_timezone ?? "UTC" }).select("id").single(),
  ) as { id: string };
  await supabase.from("campaign_steps").insert([
    { workspace_id: workspace.id, campaign_id: data.id, position: 0, action: "connection_request", delay_minutes: 0, body: "{SPIN}Hi|Hey{ENDSPIN} {{first_name}}, I came across your profile and would love to connect." },
    { workspace_id: workspace.id, campaign_id: data.id, position: 1, action: "message", delay_minutes: 60 * 24, body: "Thanks for connecting, {{first_name}}!" },
  ]);
  await audit({ workspaceId: workspace.id, actorId: user.id, action: "campaign.created", entityType: "campaign", entityId: data.id });
  refresh();
  return data;
});

const time = z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/);
export const saveCampaignDetails = action(
  z
    .object({
      id: z.string().uuid(),
      name: z.string().trim().min(1).max(120),
      audience,
      description: z.string().max(1000).nullable().optional(),
      ai_brief: z.string().max(20000, "Keep the campaign context under 20,000 characters").optional(),
      start_at: z.string().datetime({ offset: true }).nullable(),
      end_at: z.string().datetime({ offset: true }).nullable(),
      timezone: z.string().refine(isValidTimeZone, "Unknown timezone"),
      working_days: z.array(z.number().int().min(1).max(7)).min(1, "Pick at least one day"),
      window_start: time,
      window_end: time,
      assignment_mode: z.enum(["round_robin", "manual"]),
      stop_on_reply: z.boolean().optional(), // superseded by the reply triggers (saved with the sequence)
      missing_variable_policy: z.enum(["skip", "fallback"]),
      variable_fallbacks: z.record(z.string().regex(/^[a-z0-9_]{1,64}$/), z.string().max(200)),
    })
    .refine((v) => !v.start_at || !v.end_at || v.end_at > v.start_at, { message: "End date must be after start date", path: ["end_at"] })
    .refine((v) => v.window_end > v.window_start, { message: "End time must be after start time", path: ["window_end"] }),
  async ({ id, ...rest }) => {
    const { supabase, campaign } = await loadCampaign(id);
    if (campaign.status === "archived" || campaign.status === "completed") throw new UserFacingError("This campaign can no longer be edited");
    check(await supabase.from("campaigns").update(rest).eq("id", id).eq("workspace_id", campaign.workspace_id));
    refresh(id);
    return { ok: true };
  },
);

/** Explicit sender selection: only these accounts can ever send for this campaign. */
export const setCampaignSenders = action(z.object({ id: z.string().uuid(), accountIds: z.array(z.string().uuid()).max(50) }), async ({ id, accountIds }) => {
  const { supabase, campaign, workspace, user } = await loadCampaign(id);
  if (accountIds.length) {
    const { data: valid } = await supabase.from("linkedin_accounts").select("id").eq("workspace_id", workspace.id).is("deleted_at", null).in("id", accountIds);
    if ((valid ?? []).length !== accountIds.length) throw new UserFacingError("One or more accounts are not available in this workspace");
  }
  const { data: current } = await supabase.from("campaign_senders").select("account_id").eq("campaign_id", id);
  const currentIds = new Set((current ?? []).map((c) => c.account_id as string));
  const toAdd = accountIds.filter((a) => !currentIds.has(a));
  const toRemove = [...currentIds].filter((a) => !accountIds.includes(a));
  if (toAdd.length) check(await supabase.from("campaign_senders").insert(toAdd.map((account_id) => ({ workspace_id: workspace.id, campaign_id: id, account_id }))));
  // Round robin: a removed sender's untouched leads go back into the pool, and the
  // remaining leads are re-split evenly across whoever is sending now.
  const roundRobin = campaign.assignment_mode === "round_robin";
  for (const accountId of toRemove) await removeSenderInternal(campaign, accountId, roundRobin);
  const rebalanced = toAdd.length || toRemove.length ? await rebalanceUncontacted(campaign) : 0;
  await audit({ workspaceId: workspace.id, actorId: user.id, action: "campaign.senders_updated", entityType: "campaign", entityId: id, metadata: { added: toAdd, removed: toRemove, rebalanced } });
  refresh(id);
  return { ok: true };
});

/**
 * Relationship owners: accounts (e.g. the founders) that send their own
 * connection request when asked from the Unibox, round robin. Allowed on any
 * campaign that isn't archived, including completed ones, because owners are
 * usually asked after the junior's outreach is done.
 */
export const setCampaignOwners = action(
  z.object({ id: z.string().uuid(), accountIds: z.array(z.string().uuid()).max(10), owner_note: z.string().max(1000) }),
  async ({ id, accountIds, owner_note }) => {
    const { supabase, campaign, workspace, user } = await loadCampaign(id);
    if (campaign.status === "archived") throw new UserFacingError("This campaign is archived");
    const spin = validateSpintax(owner_note);
    if (!spin.valid) throw new UserFacingError(`Owner note: ${spin.errors[0].message}`);
    if (accountIds.length) {
      const { data: valid } = await supabase.from("linkedin_accounts").select("id").eq("workspace_id", workspace.id).is("deleted_at", null).in("id", accountIds);
      if ((valid ?? []).length !== new Set(accountIds).size) throw new UserFacingError("One or more accounts are not available in this workspace");
    }
    const { data: current } = await supabase.from("campaign_owners").select("account_id").eq("campaign_id", id);
    const currentIds = new Set((current ?? []).map((c) => c.account_id as string));
    const toAdd = [...new Set(accountIds)].filter((a) => !currentIds.has(a));
    const toRemove = [...currentIds].filter((a) => !accountIds.includes(a));
    if (toAdd.length) check(await supabase.from("campaign_owners").insert(toAdd.map((account_id) => ({ workspace_id: workspace.id, campaign_id: id, account_id }))));
    if (toRemove.length) check(await supabase.from("campaign_owners").delete().eq("campaign_id", id).in("account_id", toRemove));
    if (owner_note !== campaign.owner_note) check(await supabase.from("campaigns").update({ owner_note }).eq("id", id).eq("workspace_id", workspace.id));
    await audit({ workspaceId: workspace.id, actorId: user.id, action: "campaign.owners_updated", entityType: "campaign", entityId: id, metadata: { added: toAdd, removed: toRemove } });
    refresh(id);
    return { ok: true };
  },
);

async function removeSenderInternal(campaign: Campaign, accountId: string, reassign: boolean) {
  const admin = createAdminClient();
  await admin.rpc("engine_cancel_jobs", { p_account_id: accountId, p_campaign_id: campaign.id, p_reason: "sender_removed" });
  // Never-contacted prospects: unassign (if user chose to redistribute) or pause.
  await admin
    .from("campaign_prospects")
    .update(reassign ? { assigned_account_id: null, status: "unassigned", next_action_at: null } : { status: "paused", last_error: "Sender removed from campaign", next_action_at: null })
    .eq("campaign_id", campaign.id)
    .eq("assigned_account_id", accountId)
    .eq("track", "main")
    .eq("current_step", 0)
    .in("status", ["pending", "in_progress", "unassigned"]);
  // Already-contacted prospects stay with their account (the relationship lives there) but pause.
  await admin
    .from("campaign_prospects")
    .update({ status: "paused", last_error: "Sender removed from campaign", next_action_at: null })
    .eq("campaign_id", campaign.id)
    .eq("assigned_account_id", accountId)
    .in("status", ["pending", "in_progress", "waiting_connection"]);
  await admin.from("campaign_senders").delete().eq("campaign_id", campaign.id).eq("account_id", accountId);
}

export const removeSender = action(z.object({ id: z.string().uuid(), accountId: z.string().uuid(), reassign: z.boolean() }), async ({ id, accountId, reassign }) => {
  const { campaign, workspace, user } = await loadCampaign(id);
  await removeSenderInternal(campaign, accountId, reassign);
  const rebalanced = reassign ? await rebalanceUncontacted(campaign) : 0;
  await audit({ workspaceId: workspace.id, actorId: user.id, action: "campaign.sender_removed", entityType: "campaign", entityId: id, metadata: { accountId, reassign, rebalanced } });
  refresh(id);
  return { ok: true };
});

export const setSenderPaused = action(z.object({ id: z.string().uuid(), accountId: z.string().uuid(), paused: z.boolean() }), async ({ id, accountId, paused }) => {
  const { supabase, campaign } = await loadCampaign(id);
  check(await supabase.from("campaign_senders").update({ is_paused: paused }).eq("campaign_id", id).eq("account_id", accountId).eq("workspace_id", campaign.workspace_id));
  if (paused) await createAdminClient().rpc("engine_cancel_jobs", { p_account_id: accountId, p_campaign_id: id, p_reason: "sender_paused" });
  refresh(id);
  return { ok: true };
});

/**
 * The mailbox that sends this campaign's email steps. Switching moves pending
 * emails to the new mailbox; clearing it puts them on hold.
 */
export const setCampaignEmailAccount = action(z.object({ id: z.string().uuid(), emailAccountId: z.string().uuid().nullable() }), async ({ id, emailAccountId }) => {
  const { supabase, campaign, workspace, user } = await loadCampaign(id);
  if (emailAccountId) {
    const { data: mailbox } = await supabase.from("email_accounts").select("id").eq("id", emailAccountId).eq("workspace_id", workspace.id).is("deleted_at", null).maybeSingle();
    if (!mailbox) throw new UserFacingError("That email account is not available in this workspace");
  }
  if ((campaign.email_account_id ?? null) === emailAccountId) return { ok: true };
  check(await supabase.from("campaigns").update({ email_account_id: emailAccountId }).eq("id", id).eq("workspace_id", workspace.id));
  if (emailAccountId) {
    await createAdminClient().from("sending_jobs").update({ email_account_id: emailAccountId }).eq("campaign_id", id).eq("action", "email").eq("status", "scheduled");
    await resumeEmailHeldProspects(id);
  } else {
    await holdEmailJobs(workspace.id, null, id);
  }
  await audit({ workspaceId: workspace.id, actorId: user.id, action: "campaign.email_account_updated", entityType: "campaign", entityId: id, metadata: { from: campaign.email_account_id, to: emailAccountId } });
  refresh(id);
  return { ok: true };
});

const stepSchema = z.object({
  id: z.string().uuid().optional(),
  action: z.enum(["connection_request", "message", "profile_visit", "inmail", "email", "handoff", "instantly"]),
  delay_minutes: z.number().int().min(0).max(525600),
  body: z.string().max(8000),
  subject: z.string().max(200).nullable().optional(),
  template_id: z.string().uuid().nullable().optional(),
  track: z.enum(STEP_TRACKS).default("main"),
  ai_mode: z.enum(["review", "smart"]).nullable().optional(),
  ai_instructions: z.string().max(4000).nullable().optional(),
  owner_campaign_id: z.string().uuid().nullable().optional(),
  sender_mode: z.enum(["only", "except"]).nullable().optional(),
  sender_ids: z.array(z.string().uuid()).max(100).optional(),
});

const triggersSchema = z.object({
  on_accept: z.enum(["continue", "branch"]),
  on_not_accepted: z.enum(["stop", "branch"]),
  invite_timeout_days: z.number().int().min(1, "At least 1 day").max(90, "At most 90 days"),
  withdraw_on_timeout: z.boolean().optional(),
  withdraw_after_days: z.number().int().min(1, "At least 1 day").max(90, "At most 90 days").nullable().optional(),
  on_linkedin_reply: z.enum(["stop", "continue", "branch"]),
  on_email_reply: z.enum(["stop", "continue", "branch"]),
  reply_routes: z.partialRecord(z.enum(REPLY_INTENTS), z.enum(["channel", "stop", "continue", "branch", "snooze"])).default({}),
});

/**
 * A hand-off to another FoxAim campaign may only point at an open campaign in a
 * workspace of the same company that the editor manages. A target the step
 * already had is kept as is (someone else may have set it).
 */
async function assertHandoffTargets(campaignId: string, companyId: string, steps: { action: string; body: string; subject?: string | null; owner_campaign_id?: string | null }[]) {
  const handoffs = steps.filter((s) => s.action === "handoff");
  const targets = [...new Set([...handoffs.map(handoffConfig).filter((c) => c.provider === "foxaim" && c.targetCampaignId).map((c) => c.targetCampaignId), ...handoffs.map((s) => s.owner_campaign_id).filter((x): x is string => !!x)])];
  if (!targets.length) return;
  if (targets.includes(campaignId)) throw new UserFacingError("A hand-off can't point at the campaign it's in.");
  if (handoffs.some((s) => s.owner_campaign_id && handoffConfig(s).provider === "foxaim" && s.owner_campaign_id === handoffConfig(s).targetCampaignId)) {
    throw new UserFacingError("The relationship owner campaign should be different from the campaign pitches are handed to.");
  }
  const admin = createAdminClient();
  const { data: current } = await admin.from("campaign_steps").select("body, subject, owner_campaign_id").eq("campaign_id", campaignId).eq("action", "handoff");
  const currentRows = (current ?? []) as { body: string; subject: string | null; owner_campaign_id: string | null }[];
  const kept = new Set([...currentRows.map((s) => handoffConfig(s)).filter((c) => c.provider === "foxaim").map((c) => c.targetCampaignId), ...currentRows.map((s) => s.owner_campaign_id).filter((x): x is string => !!x)]);
  const changed = targets.filter((t) => !kept.has(t));
  if (!changed.length) return;
  const managed = new Set((await getWorkspaces()).filter((w) => w.company_id === companyId && hasRole(w.role, "manager")).map((w) => w.id));
  const { data: rows } = await admin.from("campaigns").select("id, workspace_id, status").in("id", changed).is("deleted_at", null);
  const ok = new Set(((rows ?? []) as { id: string; workspace_id: string; status: string }[]).filter((r) => managed.has(r.workspace_id) && !["completed", "archived"].includes(r.status)).map((r) => r.id));
  if (changed.some((t) => !ok.has(t))) throw new UserFacingError("Hand off to an open FoxAim campaign in a workspace of this company that you manage.");
}

/** Saves the main sequence, every trigger's steps and the trigger settings together. */
export const saveSteps = action(z.object({ id: z.string().uuid(), steps: z.array(stepSchema).max(60), triggers: triggersSchema.optional() }), async ({ id, steps: input, triggers: triggerInput }) => {
  const { supabase, campaign, workspace } = await loadCampaign(id);
  const triggers = triggerInput
    ? { ...triggerInput, withdraw_on_timeout: triggerInput.withdraw_on_timeout ?? triggersOf(campaign).withdraw_on_timeout, withdraw_after_days: triggerInput.withdraw_after_days === undefined ? triggersOf(campaign).withdraw_after_days : triggerInput.withdraw_after_days, reply_routes: sanitizeRoutes(triggerInput.reply_routes) }
    : triggersOf(campaign);
  const steps = orderByTrack(input);
  const errors = validateCampaign(steps, triggers, { anySenderCanInmail: true }).filter((i) => i.level === "error");
  if (errors.length) throw new UserFacingError(errors.map((e) => (e.step ? `Step ${e.step}: ${e.message}` : e.message)).join(" "));
  await assertHandoffTargets(id, workspace.company_id, steps);
  const limitedTo = [...new Set(steps.flatMap((s) => (s.sender_mode ? (s.sender_ids ?? []) : [])))];
  if (limitedTo.length) {
    const { data: valid } = await supabase.from("linkedin_accounts").select("id").eq("workspace_id", workspace.id).in("id", limitedTo);
    if ((valid ?? []).length !== limitedTo.length) throw new UserFacingError("A step is limited to a LinkedIn account that isn't in this workspace.");
  }
  const { data: existing } = await supabase.from("campaign_steps").select("id, action, position, track").eq("campaign_id", id).order("position");

  // Structure is frozen per track once prospects are on it: steps can only be added at the end
  // (nobody skips or repeats a step), never removed or reordered.
  if (campaign.status !== "draft") {
    for (const track of STEP_TRACKS) {
      const before = (existing ?? []).filter((s) => (s.track ?? "main") === track);
      const after = steps.filter((s) => s.track === track);
      if (isAppendOnly(before, after)) continue;
      let q = supabase.from("campaign_prospects").select("id", { count: "exact", head: true }).eq("campaign_id", id).eq("track", track);
      if (track === "main") q = q.gt("current_step", 0);
      const { count } = await q;
      if ((count ?? 0) > 0) throw new UserFacingError(`Prospects are already on “${trackName(track)}”. You can edit its messages and delays and add steps at the end, but not remove or reorder its steps.`);
    }
  }

  const keepIds = steps.map((s) => s.id).filter(Boolean) as string[];
  const toDelete = (existing ?? []).filter((s) => !keepIds.includes(s.id as string)).map((s) => s.id as string);
  if (toDelete.length) check(await supabase.from("campaign_steps").delete().in("id", toDelete));
  // positions are a deferrable unique constraint; shift existing out of the way first
  for (const s of steps.filter((x) => x.id)) check(await supabase.from("campaign_steps").update({ position: 1000 + steps.indexOf(s) }).eq("id", s.id!).eq("campaign_id", id));
  for (const [i, s] of steps.entries()) {
    const row = { action: s.action, delay_minutes: s.delay_minutes, body: s.body, subject: s.subject ?? null, template_id: s.template_id ?? null, position: i, track: s.track, ai_mode: s.ai_mode && ["message", "inmail", "email"].includes(s.action) ? s.ai_mode : s.action === "handoff" && s.ai_mode === "smart" ? "smart" : null, ai_instructions: s.action === "handoff" && s.ai_mode === "smart" ? s.ai_instructions?.trim() || null : null, owner_campaign_id: s.action === "handoff" && s.ai_mode === "smart" ? s.owner_campaign_id ?? null : null, ...normalizeSenderRule(s) };
    if (s.id) check(await supabase.from("campaign_steps").update(row).eq("id", s.id).eq("campaign_id", id));
    else check(await supabase.from("campaign_steps").insert({ ...row, workspace_id: workspace.id, campaign_id: id }));
  }
  // stop_on_reply is kept for API readers: true when a LinkedIn reply ends the main sequence.
  check(await supabase.from("campaigns").update({ ...triggers, stop_on_reply: triggers.on_linkedin_reply !== "continue" }).eq("id", id).eq("workspace_id", workspace.id));
  refresh(id);
  return { ok: true };
});

/** Keeps only routes each intent allows (e.g. unsubscribe can only stop). */
function sanitizeRoutes(routes: Record<string, string>) {
  return Object.fromEntries(Object.entries(routes).filter(([intent, route]) => ROUTE_OPTIONS[intent as keyof typeof ROUTE_OPTIONS]?.some((o) => o.value === route)));
}

const trackName = (t: StepTrack) => (t === "main" ? "the main sequence" : TRACK_LABEL[t]);

export const assignProspects = action(
  z.object({ id: z.string().uuid(), campaignProspectIds: z.array(z.string().uuid()).min(1).max(1000), accountId: z.string().uuid().nullable() }),
  async ({ id, campaignProspectIds, accountId }) => {
    const { supabase, campaign } = await loadCampaign(id);
    if (accountId) {
      const { data: sender } = await supabase.from("campaign_senders").select("id").eq("campaign_id", id).eq("account_id", accountId).maybeSingle();
      if (!sender) throw new UserFacingError("That account is not a sender for this campaign");
    }
    // Only never-contacted prospects can move between accounts.
    const data = check(
      await supabase
        .from("campaign_prospects")
        .update(accountId ? { assigned_account_id: accountId, status: "pending", next_action_at: new Date().toISOString(), last_error: null } : { assigned_account_id: null, status: "unassigned", next_action_at: null })
        .eq("campaign_id", id)
        .eq("workspace_id", campaign.workspace_id)
        .eq("track", "main")
        .eq("current_step", 0)
        .in("status", ["pending", "unassigned", "paused", "in_progress"])
        .in("id", campaignProspectIds)
        .select("id"),
    ) as { id: string }[];
    if (accountId) await createAdminClient().from("sending_jobs").update({ status: "cancelled", last_error: "reassigned", completed_at: new Date().toISOString() }).in("campaign_prospect_id", campaignProspectIds).eq("status", "scheduled");
    refresh(id);
    return { updated: data?.length ?? 0, skipped: campaignProspectIds.length - (data?.length ?? 0) };
  },
);

export const removeCampaignProspects = action(z.object({ id: z.string().uuid(), campaignProspectIds: z.array(z.string().uuid()).min(1).max(1000) }), async ({ id, campaignProspectIds }) => {
  const { supabase, campaign } = await loadCampaign(id);
  await createAdminClient().from("sending_jobs").update({ status: "cancelled", last_error: "removed", completed_at: new Date().toISOString() }).in("campaign_prospect_id", campaignProspectIds).eq("status", "scheduled");
  check(await supabase.from("campaign_prospects").delete().eq("campaign_id", id).eq("workspace_id", campaign.workspace_id).in("id", campaignProspectIds));
  refresh(id);
  return { ok: true };
});

/**
 * Moves people to one or more other FoxAim campaigns of the company. Each lead
 * and target is queued on the Hand-offs page for approval; they stay in this
 * campaign until a hand-off is approved.
 */
export const moveCampaignProspects = action(
  z.object({
    id: z.string().uuid(),
    campaignProspectIds: z.array(z.string().uuid()).min(1).max(200),
    targetIds: z.array(z.string().uuid()).min(1, "Choose at least one campaign").max(5),
    note: z.string().trim().max(500).optional(),
  }),
  async ({ id, campaignProspectIds, targetIds, note }) => {
    const { campaign, workspace, user } = await loadCampaign(id);
    const allowed = new Set((await loadHandoffTargets(workspace.company_id, id)).map((t) => t.id));
    if (!targetIds.every((t) => allowed.has(t))) throw new UserFacingError("You can only move leads to open campaigns you manage in this company");
    const r = await queueManualHandoffs({ workspaceId: workspace.id, userId: user.id, campaignProspectIds, targetIds, note });
    await audit({ workspaceId: workspace.id, actorId: user.id, action: "handoff.move_requested", entityType: "campaign", entityId: campaign.id, metadata: { targets: targetIds, queued: r.queued, already: r.alreadyQueued, skipped: r.skipped } });
    revalidatePath("/handoffs");
    refresh(id);
    return { queued: r.queued, alreadyQueued: r.alreadyQueued, skipped: r.skipped };
  },
);

/** Prospects the builder's review step checks for missing variables and email addresses. Loaded only when that step opens. */
export const loadReviewSample = action(z.object({ id: z.string().uuid() }), async ({ id }) => {
  const { supabase, campaign } = await loadCampaign(id);
  return loadProspectSample(supabase, campaign.id, 1000);
});

export const launchCampaign = action(z.object({ id: z.string().uuid() }), async ({ id }) => {
  const { supabase, campaign, workspace, user } = await loadCampaign(id);
  if (!["draft", "paused"].includes(campaign.status)) throw new UserFacingError("Only draft or paused campaigns can be launched");
  if (!campaign.audience) throw new UserFacingError(AUDIENCE_REQUIRED);
  const { data: steps } = await supabase.from("campaign_steps").select("*").eq("campaign_id", id).order("position");
  const errors = validateCampaign((steps ?? []) as never, triggersOf(campaign), { anySenderCanInmail: true, hasEmailAccount: Boolean(campaign.email_account_id) }).filter((i) => i.level === "error");
  if (errors.length) throw new UserFacingError(`Fix the sequence first: ${errors[0].message}`);
  const senders = await eligibleSenders(campaign);
  if (!senders.some((s) => s.eligible)) throw new UserFacingError("Select at least one connected, unpaused LinkedIn account as a sender");
  const { count } = await supabase.from("campaign_prospects").select("id", { count: "exact", head: true }).eq("campaign_id", id);
  if (!count) throw new UserFacingError("Add prospects before launching");

  const startAt = campaign.start_at && Date.parse(campaign.start_at) > Date.now() ? campaign.start_at : new Date().toISOString();
  check(await supabase.from("campaigns").update({ status: "active", launched_at: campaign.launched_at ?? new Date().toISOString() }).eq("id", id));
  const admin = createAdminClient();
  // Assigned-but-never-scheduled prospects become due at the start time; paused ones resume.
  await admin.from("campaign_prospects").update({ next_action_at: startAt }).eq("campaign_id", id).in("status", ["pending", "in_progress"]).is("next_action_at", null).not("assigned_account_id", "is", null);
  await admin.from("campaign_prospects").update({ status: "pending", next_action_at: startAt, last_error: null }).eq("campaign_id", id).eq("status", "paused").neq("last_error", "Sender removed from campaign");
  await assignUnassigned(campaign);

  const resumed = campaign.status === "paused";
  await audit({ workspaceId: workspace.id, actorId: user.id, action: resumed ? "campaign.resumed" : "campaign.launched", entityType: "campaign", entityId: id });
  await recordActivity({ workspaceId: workspace.id, kind: "campaign_started", title: `Campaign “${campaign.name}” ${resumed ? "resumed" : "launched"}`, campaignId: id });
  refresh(id);
  return { ok: true };
});

export const pauseCampaign = action(z.object({ id: z.string().uuid() }), async ({ id }) => {
  const { supabase, campaign, workspace, user } = await loadCampaign(id);
  if (campaign.status !== "active") throw new UserFacingError("Campaign is not active");
  check(await supabase.from("campaigns").update({ status: "paused" }).eq("id", id));
  await createAdminClient().rpc("engine_cancel_jobs", { p_account_id: null, p_campaign_id: id, p_reason: "campaign_paused" });
  await audit({ workspaceId: workspace.id, actorId: user.id, action: "campaign.paused", entityType: "campaign", entityId: id });
  await recordActivity({ workspaceId: workspace.id, kind: "campaign_paused", title: `Campaign “${campaign.name}” paused`, campaignId: id });
  refresh(id);
  return { ok: true };
});

export const archiveCampaign = action(z.object({ id: z.string().uuid() }), async ({ id }) => {
  const { supabase, campaign, workspace, user } = await loadCampaign(id);
  if (campaign.status === "draft") {
    check(await supabase.from("campaigns").update({ deleted_at: new Date().toISOString() }).eq("id", id));
  } else {
    check(await supabase.from("campaigns").update({ status: "archived" }).eq("id", id));
    await createAdminClient().rpc("engine_cancel_jobs", { p_account_id: null, p_campaign_id: id, p_reason: "campaign_archived" });
  }
  await audit({ workspaceId: workspace.id, actorId: user.id, action: campaign.status === "draft" ? "campaign.deleted" : "campaign.archived", entityType: "campaign", entityId: id });
  refresh(id);
  return { ok: true };
});

/** Adds existing workspace prospects (all, or by tag) to a campaign. */
export const addExistingProspects = action(z.object({ id: z.string().uuid(), tagId: z.string().uuid().nullable() }), async ({ id, tagId }) => {
  const { supabase, campaign, workspace } = await loadCampaign(id);
  if (["completed", "archived"].includes(campaign.status)) throw new UserFacingError("Campaign is closed");
  let ids: string[];
  if (tagId) {
    const { data } = await supabase.from("prospect_tags").select("prospect_id").eq("workspace_id", workspace.id).eq("tag_id", tagId).limit(10000);
    ids = (data ?? []).map((d) => d.prospect_id as string);
  } else {
    const { data } = await supabase.from("prospects").select("id").eq("workspace_id", workspace.id).is("deleted_at", null).limit(10000);
    ids = (data ?? []).map((d) => d.id as string);
  }
  let added = 0;
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500);
    const { data } = await supabase
      .from("campaign_prospects")
      .upsert(chunk.map((prospect_id) => ({ workspace_id: workspace.id, campaign_id: id, prospect_id, status: "unassigned" })), { onConflict: "campaign_id,prospect_id", ignoreDuplicates: true })
      .select("id");
    added += data?.length ?? 0;
  }
  if (campaign.status === "active") await assignUnassigned(campaign);
  refresh(id);
  const recentlyContacted = (await findRecentContacts(createAdminClient(), workspace.id, ids)).matches.size;
  return { added, skipped: ids.length - added, recentlyContacted };
});

/**
 * Moves this campaign's never-contacted prospects who are already 1st-degree
 * connections of a teammate into a separate message-only draft campaign.
 */
export const splitFirstDegree = action(z.object({ id: z.string().uuid(), prospectIds: z.array(z.string().uuid()).min(1).max(5000).optional() }), async ({ id, prospectIds }) => {
  const { supabase, campaign, workspace, user } = await loadCampaign(id);
  if (["completed", "archived"].includes(campaign.status)) throw new UserFacingError("Campaign is closed");
  const rows = check(
    await supabase.from("campaign_prospects").select("prospect_id").eq("campaign_id", id).eq("workspace_id", workspace.id).eq("current_step", 0).is("invited_at", null).in("status", ["unassigned", "pending"]).limit(5000),
  ) as { prospect_id: string }[];
  // Only the people picked in the review (when given), and only if still never contacted here.
  const picked = prospectIds ? new Set(prospectIds) : null;
  const ids = rows.map((x) => x.prospect_id).filter((p) => !picked || picked.has(p));
  if (!ids.length) throw new UserFacingError("None of the selected prospects can be moved: they've already been contacted in this campaign");
  const r = await splitWarmLeads(supabase, createAdminClient(), { workspaceId: workspace.id, sourceCampaignId: id, prospectIds: ids, createdBy: user.id });
  if (!r.campaign) throw new UserFacingError("No never-contacted prospects here are 1st-degree connections of a teammate who can send right now");
  await audit({ workspaceId: workspace.id, actorId: user.id, action: "campaign.first_degree_split", entityType: "campaign", entityId: id, metadata: { target: r.campaign.id, moved: r.moved } });
  refresh(id);
  refresh(r.campaign.id);
  return { campaignId: r.campaign.id, name: r.campaign.name, moved: r.moved };
});
