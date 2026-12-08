"use server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { action, check, UserFacingError } from "@/lib/actions";
import { requireWorkspace } from "@/lib/auth/context";
import { validateSpintax } from "@/lib/spintax";

const body = z.string().max(8000).refine((b) => validateSpintax(b).valid, "Fix the spintax errors before saving");
const templateInput = z.object({
  name: z.string().trim().min(1, "Name is required").max(120),
  description: z.string().max(500).optional().nullable(),
  kind: z.enum(["connection_request", "message", "inmail", "general"]),
  subject: z.string().max(200).optional().nullable(),
  body,
  variations: z.array(body).max(10).default([]),
  tags: z.array(z.string().trim().min(1).max(30)).max(10).default([]),
  folder_id: z.string().uuid().nullable().optional(),
  reply_use: z.enum(["reply", "soft_reject"]).nullable().optional(),
});

export const saveTemplate = action(templateInput.extend({ id: z.string().uuid().optional() }), async ({ id, ...input }) => {
  const { supabase, workspace, user } = await requireWorkspace("member");
  if (input.folder_id) {
    const { data: f } = await supabase.from("template_folders").select("id").eq("id", input.folder_id).eq("workspace_id", workspace.id).maybeSingle();
    if (!f) throw new UserFacingError("Folder not found");
  }
  const row = { ...input, variations: input.variations.filter((v) => v.trim()), workspace_id: workspace.id };
  if (id) {
    check(await supabase.from("templates").update(row).eq("id", id).eq("workspace_id", workspace.id));
  } else {
    const data = check(await supabase.from("templates").insert({ ...row, created_by: user.id }).select("id").single());
    id = (data as { id: string }).id;
  }
  revalidatePath("/templates");
  return { id };
});

export const duplicateTemplate = action(z.object({ id: z.string().uuid() }), async ({ id }) => {
  const { supabase, workspace, user } = await requireWorkspace("member");
  const t = check(await supabase.from("templates").select("*").eq("id", id).eq("workspace_id", workspace.id).single()) as Record<string, unknown>;
  const { id: _old, created_at: _c, updated_at: _u, ...rest } = t;
  void _old; void _c; void _u;
  check(await supabase.from("templates").insert({ ...rest, name: `${t.name} (copy)`, created_by: user.id }));
  revalidatePath("/templates");
  return { ok: true };
});

export const deleteTemplate = action(z.object({ id: z.string().uuid() }), async ({ id }) => {
  const { supabase, workspace } = await requireWorkspace("member");
  check(await supabase.from("templates").update({ deleted_at: new Date().toISOString() }).eq("id", id).eq("workspace_id", workspace.id));
  revalidatePath("/templates");
  return { ok: true };
});

export const createFolder = action(z.object({ name: z.string().trim().min(1).max(80) }), async ({ name }) => {
  const { supabase, workspace } = await requireWorkspace("member");
  const data = check(await supabase.from("template_folders").insert({ name, workspace_id: workspace.id }).select("id").single(), "A folder with that name already exists") as { id: string };
  revalidatePath("/templates");
  return data;
});

export const deleteFolder = action(z.object({ id: z.string().uuid() }), async ({ id }) => {
  const { supabase, workspace } = await requireWorkspace("member");
  check(await supabase.from("template_folders").delete().eq("id", id).eq("workspace_id", workspace.id));
  revalidatePath("/templates");
  return { ok: true };
});
