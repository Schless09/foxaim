import type { Metadata } from "next";
import { requirePageContext } from "@/lib/auth/context";
import { hasRole, type Template } from "@/lib/db/types";
import { PageBody, PageHeader } from "@/components/shell/page";
import { TemplateLibrary } from "./library";

export const metadata: Metadata = { title: "Templates" };

export default async function TemplatesPage() {
  const { supabase, workspace } = await requirePageContext();
  const [{ data: templates }, { data: folders }, { data: fields }] = await Promise.all([
    supabase.from("templates").select("*").eq("workspace_id", workspace.id).is("deleted_at", null).order("updated_at", { ascending: false }),
    supabase.from("template_folders").select("id, name").eq("workspace_id", workspace.id).order("name"),
    supabase.from("prospect_custom_fields").select("key").eq("workspace_id", workspace.id).limit(1000),
  ]);
  const customFields = [...new Set((fields ?? []).map((f) => f.key as string))].sort();
  return (
    <PageBody>
      <PageHeader title="Templates" description="Reusable messages with spintax and personalization. Insert them into any campaign step." />
      <TemplateLibrary templates={(templates ?? []) as Template[]} folders={(folders ?? []) as { id: string; name: string }[]} customFields={customFields} canEdit={hasRole(workspace.role, "member")} />
    </PageBody>
  );
}
