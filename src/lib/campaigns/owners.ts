import "server-only";
/**
 * Relationship owners: after a campaign's junior sender has reached someone, a
 * person can ask one of the campaign's owner accounts (e.g. the founders) to
 * send their own connection request, so the relationship lives with them.
 *
 * The request is an ordinary connection_request job on the owner's account, so
 * it passes the same safety gate (limits, working hours, pacing, health). It is
 * flagged `is_owner_request`: it has no enrollment, and campaign-level cancels
 * (pause, completion) leave it alone. A manual reply doesn't cancel it either.
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { UserFacingError } from "@/lib/actions";
import { renderStep, prospectVariables } from "@/lib/engine/render";
import { findTeamConnections } from "./team-connections";
import { pickOwner } from "./owner-pick";
import type { Campaign, Prospect } from "@/lib/db/types";

import type { OwnerRequestState, OwnerStatus } from "./owner-pick";

const ownerKey = (campaignId: string, prospectId: string) => `owner:${campaignId}:${prospectId}`;
const ACTIVE = ["scheduled", "executing", "succeeded", "unknown"];

async function loadContext(workspaceId: string, campaignId: string, prospectId: string) {
  const admin = createAdminClient();
  const [{ data: campaign }, { data: enrollment }, { data: prospect }, { data: ownerRows }] = await Promise.all([
    admin.from("campaigns").select("*").eq("id", campaignId).eq("workspace_id", workspaceId).is("deleted_at", null).maybeSingle(),
    admin.from("campaign_prospects").select("id").eq("campaign_id", campaignId).eq("prospect_id", prospectId).eq("workspace_id", workspaceId).maybeSingle(),
    admin.from("prospects").select("*").eq("id", prospectId).eq("workspace_id", workspaceId).is("deleted_at", null).maybeSingle(),
    admin
      .from("campaign_owners")
      .select("account_id, created_at, linkedin_accounts!inner(id, display_name, status, is_paused, is_locked, deleted_at)")
      .eq("campaign_id", campaignId)
      .eq("workspace_id", workspaceId)
      .order("created_at"),
  ]);
  const owners = (ownerRows ?? [])
    .map((r) => r.linkedin_accounts as unknown as { id: string; display_name: string | null; status: string; is_paused: boolean; is_locked: boolean; deleted_at: string | null })
    .filter((a) => !a.deleted_at)
    .map((a) => ({ id: a.id, name: a.display_name ?? "Owner", usable: a.status === "running" && !a.is_paused && !a.is_locked }));
  return { admin, campaign: campaign as Campaign | null, enrolled: Boolean(enrollment), prospect: prospect as Prospect | null, owners };
}

async function currentState(ctx: Awaited<ReturnType<typeof loadContext>>, workspaceId: string, campaignId: string, prospectId: string): Promise<OwnerRequestState> {
  const { admin, owners, prospect } = ctx;
  if (!prospect || owners.length === 0) return { state: "none" };
  const name = (id: string) => owners.find((o) => o.id === id)?.name ?? "Owner";

  // This campaign's request, or any owner already inviting this person elsewhere.
  const { data: jobs } = await admin
    .from("sending_jobs")
    .select("account_id, status, last_error, created_at, completed_at, idempotency_key")
    .eq("workspace_id", workspaceId)
    .eq("prospect_id", prospectId)
    .eq("action", "connection_request")
    .in("account_id", owners.map((o) => o.id))
    .order("created_at", { ascending: false });
  const own = (jobs ?? []).find((j) => j.idempotency_key === ownerKey(campaignId, prospectId));
  const other = (jobs ?? []).find((j) => ACTIVE.includes(j.status as string));
  const job = own && (ACTIVE.includes(own.status as string) || !other) ? own : other;

  const tc = await findTeamConnections(admin, workspaceId, [{ key: prospectId, providerId: prospect.provider_id, publicIdentifier: prospect.public_identifier }]);
  const connected = (tc.matches.get(prospectId) ?? []).find((id) => owners.some((o) => o.id === id));
  if (connected) return { state: "already_connected", owner: name(connected) };

  if (!job) return { state: "none" };
  return { state: "requested", owner: name(job.account_id as string), jobStatus: job.status as string, at: (job.completed_at ?? job.created_at) as string, error: (job.last_error as string) ?? null };
}

/** What the Unibox shows for a person: the campaign's owners and any request so far. */
export async function getOwnerStatus(workspaceId: string, campaignId: string, prospectId: string): Promise<OwnerStatus> {
  const ctx = await loadContext(workspaceId, campaignId, prospectId);
  if (!ctx.campaign || !ctx.enrolled) return { owners: [], request: { state: "none" } };
  return { owners: ctx.owners.map(({ id, name }) => ({ id, name })), request: await currentState(ctx, workspaceId, campaignId, prospectId) };
}

/**
 * Queues a connection request from one of the campaign's owners (round robin).
 * Does nothing if an owner is already connected to the person or already has a
 * request out. A failed or cancelled earlier request is retried in place.
 */
export async function requestOwnerConnection(args: { workspaceId: string; campaignId: string; prospectId: string; userId: string }): Promise<OwnerStatus> {
  const { workspaceId, campaignId, prospectId } = args;
  const ctx = await loadContext(workspaceId, campaignId, prospectId);
  const { admin, campaign, prospect, owners } = ctx;
  if (!campaign || !ctx.enrolled || !prospect) throw new UserFacingError("This person isn't in that campaign");
  if (owners.length === 0) throw new UserFacingError("This campaign has no relationship owners. Add them in the campaign's Senders step.");

  const before = await currentState(ctx, workspaceId, campaignId, prospectId);
  if (before.state === "already_connected" || (before.state === "requested" && ACTIVE.includes(before.jobStatus))) {
    return { owners: owners.map(({ id, name }) => ({ id, name })), request: before };
  }

  const rendered = renderStep({
    step: { id: "owner", action: "connection_request", body: campaign.owner_note ?? "", subject: null },
    campaign,
    campaignProspectId: `${campaignId}:${prospectId}`,
    vars: prospectVariables(prospect, await customFields(prospectId)),
  });
  if (!rendered.ok) throw new UserFacingError(`The owner's connection note can't be sent: ${rendered.error}`);

  const key = ownerKey(campaignId, prospectId);
  const { data: existing } = await admin.from("sending_jobs").select("id, account_id, status").eq("idempotency_key", key).maybeSingle();
  const now = new Date().toISOString();
  if (existing) {
    // Earlier request failed or was cancelled: send it again from the same owner if they can still send.
    const owner = owners.find((o) => o.id === existing.account_id && o.usable) ? (existing.account_id as string) : await choose(owners, campaignId);
    await admin
      .from("sending_jobs")
      .update({ status: "scheduled", account_id: owner, scheduled_at: now, attempts: 0, last_error: null, defer_reason: null, completed_at: null, rendered_message: rendered.message, template_body: campaign.owner_note ?? "", created_by: args.userId })
      .eq("id", existing.id)
      .in("status", ["failed", "cancelled", "dead"]);
  } else {
    const owner = await choose(owners, campaignId);
    const { error } = await admin.from("sending_jobs").insert({
      workspace_id: workspaceId,
      account_id: owner,
      action: "connection_request",
      idempotency_key: key,
      campaign_id: campaignId,
      prospect_id: prospectId,
      target_provider_id: prospect.provider_id,
      template_body: campaign.owner_note ?? "",
      rendered_message: rendered.message,
      scheduled_at: now,
      is_owner_request: true,
      created_by: args.userId,
    });
    if (error && error.code !== "23505") throw new Error(`owner request insert failed: ${error.message}`);
  }
  return getOwnerStatus(workspaceId, campaignId, prospectId);
}

async function choose(owners: { id: string; usable: boolean }[], campaignId: string): Promise<string> {
  const { data: loads } = await createAdminClient()
    .from("sending_jobs")
    .select("account_id")
    .eq("campaign_id", campaignId)
    .eq("is_owner_request", true)
    .neq("status", "cancelled");
  const count = (id: string) => (loads ?? []).filter((l) => l.account_id === id).length;
  const id = pickOwner(owners.map((o) => ({ accountId: o.id, usable: o.usable, load: count(o.id) })));
  if (!id) throw new UserFacingError("No relationship owner is available");
  return id;
}

async function customFields(prospectId: string) {
  const { data } = await createAdminClient().from("prospect_custom_fields").select("key, value").eq("prospect_id", prospectId);
  return Object.fromEntries((data ?? []).map((r) => [r.key as string, (r.value as string) ?? ""]));
}
