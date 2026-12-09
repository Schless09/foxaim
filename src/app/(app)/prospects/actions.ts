"use server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { action, check, UserFacingError } from "@/lib/actions";
import { requireWorkspace } from "@/lib/auth/context";
import { hasRole } from "@/lib/db/types";
import { buildImportPlan, type ColumnMapping } from "@/lib/prospects/csv-import";
import { audit } from "@/lib/audit";
import { enrollProspects, ingestProspects } from "@/lib/prospects/ingest";
import { createAdminClient } from "@/lib/supabase/admin";
import { findTeamConnections, leadsForCandidates, leadsForProspects, summarizeTeamConnections } from "@/lib/campaigns/team-connections";
import { splitWarmLeads } from "@/lib/campaigns/warm-split";
import { findRecentContacts, findRecentContactsByUrl } from "@/lib/campaigns/recent-contact";
import { summarizeRecentContacts } from "@/lib/campaigns/recent-contact-summary";

const mappingSchema = z.record(z.string(), z.string().regex(/^(first_name|last_name|linkedin_url|company|job_title|email|ignore|custom:[a-z0-9_]{1,64})$/));

/**
 * Imports one batch (≤ 500 rows). The browser parses the CSV for the preview,
 * but every row is re-validated here.
 */
export const importProspectsBatch = action(
  z.object({
    rows: z.array(z.record(z.string(), z.string().max(2000))).max(500),
    mapping: mappingSchema,
    rowOffset: z.number().int().min(0).default(0),
    campaignId: z.string().uuid().optional(),
    tagName: z.string().trim().max(40).optional(),
  }),
  async ({ rows, mapping, rowOffset, campaignId, tagName }) => {
    const { supabase, workspace, user } = await requireWorkspace("member");
    if (campaignId && !hasRole(workspace.role, "manager")) throw new UserFacingError("Adding prospects to campaigns requires the manager role");

    const plan = buildImportPlan(rows, mapping as ColumnMapping);
    const errors = plan.errors.map((e) => ({ row: e.row + rowOffset, error: e.error }));
    const valid = plan.valid;
    const result = { created: 0, existing: 0, addedToCampaign: 0, alreadyInCampaign: 0, skippedReplied: 0, firstDegree: 0, recentlyContacted: 0, duplicatesInBatch: plan.duplicatesInFile.length, errors };
    if (valid.length === 0) return result;
    if (campaignId) {
      // Report leads a teammate is already connected to; the campaign page offers to move them.
      const tc = await findTeamConnections(createAdminClient(), workspace.id, await leadsForCandidates(supabase, workspace.id, valid));
      result.firstDegree = tc.matches.size;
      // Leads another sender account reached within the contact cooldown.
      result.recentlyContacted = (await findRecentContactsByUrl(createAdminClient(), workspace.id, valid.map((v) => v.linkedin_url_normalized))).matches.size;
    }

    const r = await ingestProspects(supabase, valid, { workspaceId: workspace.id, campaignId, tagName, source: "csv" });
    result.created = r.created;
    result.existing = r.existing;
    result.addedToCampaign = r.addedToCampaign;
    result.alreadyInCampaign = r.alreadyInCampaign;
    result.skippedReplied = r.skippedReplied;
    await audit({ workspaceId: workspace.id, actorId: user.id, action: "prospects.imported", entityType: "campaign", entityId: campaignId, metadata: { created: result.created, existing: result.existing, errors: errors.length } });
    revalidatePath("/prospects");
    return result;
  },
);

export const deleteProspects = action(z.object({ ids: z.array(z.string().uuid()).min(1).max(500) }), async ({ ids }) => {
  const { supabase, workspace, user } = await requireWorkspace("member");
  check(await supabase.from("prospects").update({ deleted_at: new Date().toISOString() }).in("id", ids).eq("workspace_id", workspace.id));
  await audit({ workspaceId: workspace.id, actorId: user.id, action: "prospects.deleted", metadata: { count: ids.length } });
  revalidatePath("/prospects");
  return { ok: true };
});

/** Which selected prospects are already 1st-degree connections of someone on the team. */
export const checkFirstDegree = action(z.object({ ids: z.array(z.string().uuid()).min(1).max(1000), campaignId: z.string().uuid() }), async ({ ids, campaignId }) => {
  const { supabase, workspace } = await requireWorkspace("manager");
  const senders = check(await supabase.from("campaign_senders").select("account_id").eq("workspace_id", workspace.id).eq("campaign_id", campaignId)) as { account_id: string }[];
  const steps = check(await supabase.from("campaign_steps").select("action").eq("workspace_id", workspace.id).eq("campaign_id", campaignId)) as { action: string }[];
  const admin = createAdminClient();
  const senderIds = senders.map((s) => s.account_id);
  const tc = await findTeamConnections(admin, workspace.id, await leadsForProspects(supabase, workspace.id, ids));
  const recent = await findRecentContacts(admin, workspace.id, ids);
  return {
    ...summarizeTeamConnections(tc, senderIds),
    campaignSendsInvites: steps.some((s) => s.action === "connection_request"),
    recentlyContacted: summarizeRecentContacts(recent.days, recent.matches, senderIds),
  };
});

export const addProspectsToCampaign = action(
  z.object({ ids: z.array(z.string().uuid()).min(1).max(1000), campaignId: z.string().uuid(), firstDegree: z.enum(["keep", "split", "skip"]).default("keep"), skipRecentlyContacted: z.boolean().default(false) }),
  async ({ ids: requested, campaignId, firstDegree, skipRecentlyContacted }) => {
    const { supabase, workspace, user } = await requireWorkspace("manager");
    // Leave out people another account contacted within the cooldown, unless that
    // account sends for this campaign (they'd be skipped at send time anyway).
    let ids = requested;
    let skippedRecent = 0;
    if (skipRecentlyContacted) {
      const senders = new Set((check(await supabase.from("campaign_senders").select("account_id").eq("workspace_id", workspace.id).eq("campaign_id", campaignId)) as { account_id: string }[]).map((s) => s.account_id));
      const recent = await findRecentContacts(createAdminClient(), workspace.id, requested);
      ids = requested.filter((id) => { const r = recent.matches.get(id); return !r || senders.has(r.accountId); });
      skippedRecent = requested.length - ids.length;
      if (ids.length === 0) return { added: 0, skipped: 0, skippedFirstDegree: 0, skippedRecent, skippedReplied: 0, split: null };
    }
    let warm = new Set<string>();
    if (firstDegree !== "keep") {
      const tc = await findTeamConnections(createAdminClient(), workspace.id, await leadsForProspects(supabase, workspace.id, ids));
      warm = new Set(tc.matches.keys());
    }
    const cold = ids.filter((id) => !warm.has(id));
    const r = cold.length ? await enrollProspects(supabase, workspace.id, campaignId, cold) : { added: 0, alreadyInCampaign: 0, skipped: 0, skippedReplied: 0 };
    let split: { campaignId: string; campaignName: string; created: boolean; moved: number } | null = null;
    if (firstDegree === "split" && warm.size) {
      const s = await splitWarmLeads(supabase, createAdminClient(), { workspaceId: workspace.id, sourceCampaignId: campaignId, prospectIds: [...warm], createdBy: user.id });
      // Leads whose connected teammates can't send right now stay in the original campaign.
      const moved = new Set(s.assignments.map((a) => a.prospect_id));
      const rest = [...warm].filter((id) => !moved.has(id));
      if (rest.length) {
        const e = await enrollProspects(supabase, workspace.id, campaignId, rest);
        r.added += e.added;
        r.skippedReplied += e.skippedReplied;
      }
      if (s.campaign) {
        split = { campaignId: s.campaign.id, campaignName: s.campaign.name, created: s.campaign.created, moved: s.moved };
        await audit({ workspaceId: workspace.id, actorId: user.id, action: "campaign.first_degree_split", entityType: "campaign", entityId: campaignId, metadata: { target: s.campaign.id, moved: s.moved } });
      }
    }
    revalidatePath("/prospects");
    revalidatePath("/campaigns");
    return { added: r.added, skipped: ids.length - r.added - r.skippedReplied - (split?.moved ?? 0) - (firstDegree === "skip" ? warm.size : 0), skippedFirstDegree: firstDegree === "skip" ? warm.size : 0, skippedRecent, skippedReplied: r.skippedReplied, split };
  },
);

export const addNote = action(z.object({ prospectId: z.string().uuid().optional(), conversationId: z.string().uuid().optional(), body: z.string().trim().min(1).max(5000) }), async ({ prospectId, conversationId, body }) => {
  if (!prospectId && !conversationId) throw new UserFacingError("Nothing to attach the note to");
  const { supabase, workspace, user } = await requireWorkspace("member");
  const data = check(await supabase.from("internal_notes").insert({ workspace_id: workspace.id, prospect_id: prospectId ?? null, conversation_id: conversationId ?? null, author_id: user.id, body }).select("id, body, created_at").single());
  return data as { id: string; body: string; created_at: string };
});

export const setProspectTags = action(z.object({ prospectId: z.string().uuid(), tags: z.array(z.string().trim().min(1).max(40)).max(20) }), async ({ prospectId, tags }) => {
  const { supabase, workspace } = await requireWorkspace("member");
  const { data: p } = await supabase.from("prospects").select("id").eq("id", prospectId).eq("workspace_id", workspace.id).maybeSingle();
  if (!p) throw new UserFacingError("Prospect not found");
  const ids: string[] = [];
  for (const name of [...new Set(tags.map((t) => t.toLowerCase()))]) {
    let tag = (await supabase.from("tags").select("id").eq("workspace_id", workspace.id).ilike("name", name).maybeSingle()).data;
    if (!tag) tag = check(await supabase.from("tags").insert({ workspace_id: workspace.id, name }).select("id").single()) as { id: string };
    ids.push(tag.id as string);
  }
  check(await supabase.from("prospect_tags").delete().eq("prospect_id", prospectId).not("tag_id", "in", `(${ids.length ? ids.join(",") : "00000000-0000-0000-0000-000000000000"})`));
  if (ids.length) check(await supabase.from("prospect_tags").upsert(ids.map((tag_id) => ({ workspace_id: workspace.id, prospect_id: prospectId, tag_id })), { onConflict: "prospect_id,tag_id", ignoreDuplicates: true }));
  return { ok: true };
});
