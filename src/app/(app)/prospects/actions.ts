"use server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { action, check, UserFacingError } from "@/lib/actions";
import { requireWorkspace } from "@/lib/auth/context";
import { hasRole } from "@/lib/db/types";
import { buildImportPlan, type ColumnMapping } from "@/lib/prospects/csv-import";
import { audit } from "@/lib/audit";
import { enrollProspects, ingestProspects } from "@/lib/prospects/ingest";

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
    const result = { created: 0, existing: 0, addedToCampaign: 0, alreadyInCampaign: 0, duplicatesInBatch: plan.duplicatesInFile.length, errors };
    if (valid.length === 0) return result;

    const r = await ingestProspects(supabase, valid, { workspaceId: workspace.id, campaignId, tagName, source: "csv" });
    result.created = r.created;
    result.existing = r.existing;
    result.addedToCampaign = r.addedToCampaign;
    result.alreadyInCampaign = r.alreadyInCampaign;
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

export const addProspectsToCampaign = action(z.object({ ids: z.array(z.string().uuid()).min(1).max(1000), campaignId: z.string().uuid() }), async ({ ids, campaignId }) => {
  const { supabase, workspace } = await requireWorkspace("manager");
  const r = await enrollProspects(supabase, workspace.id, campaignId, ids);
  revalidatePath("/prospects");
  return { added: r.added, skipped: ids.length - r.added };
});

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
