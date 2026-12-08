import { notFound, redirect } from "next/navigation";
import { getWorkspaces, requirePageContext } from "@/lib/auth/context";
import { hasRole } from "@/lib/db/types";
import type { HandoffTarget } from "@/lib/handoffs/shared";
import { createAdminClient } from "@/lib/supabase/admin";
import type { AccountSettings, Campaign, CampaignStep, EmailAccount, LinkedInAccount, Template } from "@/lib/db/types";
import { CampaignBuilder } from "@/components/campaign/builder";
import { classifierMode } from "@/lib/ai/reply-classifier";
import { drafterMode } from "@/lib/ai/drafter";
import { loadProspectGroups, loadProspectSample } from "@/lib/campaigns/builder-data";

export const metadata = { title: "Edit campaign" };

export default async function EditCampaignPage({ params, searchParams }: PageProps<"/campaigns/[id]/edit">) {
  const { id } = await params;
  const sp = await searchParams;
  const { supabase, workspace } = await requirePageContext("manager");
  const { data: campaign } = await supabase.from("campaigns").select("*").eq("id", id).eq("workspace_id", workspace.id).is("deleted_at", null).maybeSingle();
  if (!campaign) notFound();
  if (["completed", "archived"].includes(campaign.status as string)) redirect(`/campaigns/${id}`);

  // Campaigns a hand-off step may target: open campaigns in workspaces of this company that the editor manages.
  const handoffTargetsPromise = (async (): Promise<HandoffTarget[]> => {
    const managed = (await getWorkspaces()).filter((w) => w.company_id === workspace.company_id && hasRole(w.role, "manager"));
    const { data: targetRows } = await createAdminClient()
      .from("campaigns")
      .select("id, name, status, workspace_id")
      .in("workspace_id", managed.map((w) => w.id))
      .is("deleted_at", null)
      .in("status", ["draft", "active", "paused"])
      .neq("id", id)
      .order("name");
    const wsName = new Map(managed.map((w) => [w.id, w.name]));
    return ((targetRows ?? []) as { id: string; name: string; status: string; workspace_id: string }[]).map((t) => ({ id: t.id, name: t.name, status: t.status, workspace: wsName.get(t.workspace_id) ?? "" }));
  })();

  const [{ data: steps }, { data: senders }, { data: accounts }, { data: settings }, { data: templates }, { data: tags }, prospectGroups, previewSample, { data: fields }, { data: emailAccounts }, { data: owners }, handoffTargets] = await Promise.all([
    supabase.from("campaign_steps").select("*").eq("campaign_id", id).order("position"),
    supabase.from("campaign_senders").select("account_id, is_paused").eq("campaign_id", id),
    supabase.from("linkedin_accounts").select("*").eq("workspace_id", workspace.id).is("deleted_at", null).order("created_at"),
    supabase.from("account_settings").select("*").eq("workspace_id", workspace.id),
    supabase.from("templates").select("*").eq("workspace_id", workspace.id).is("deleted_at", null).order("name"),
    supabase.from("tags").select("id, name").eq("workspace_id", workspace.id).order("name"),
    // Counts only: the full prospect sample is loaded by the review step when it opens.
    loadProspectGroups(supabase, id),
    loadProspectSample(supabase, id, 1), // for message previews
    supabase.from("prospect_custom_fields").select("key").eq("workspace_id", workspace.id).limit(2000),
    supabase.from("email_accounts").select("*").eq("workspace_id", workspace.id).is("deleted_at", null).order("created_at"),
    supabase.from("campaign_owners").select("account_id").eq("campaign_id", id).order("created_at"),
    handoffTargetsPromise,
  ]);

  return (
    <CampaignBuilder
      initialStep={Math.min(5, Math.max(1, Number(sp.step) || 1))}
      campaign={campaign as Campaign}
      steps={(steps ?? []) as CampaignStep[]}
      senderIds={(senders ?? []).map((s) => s.account_id as string)}
      ownerIds={(owners ?? []).map((o) => o.account_id as string)}
      accounts={(accounts ?? []) as LinkedInAccount[]}
      emailAccounts={(emailAccounts ?? []) as EmailAccount[]}
      aiMode={classifierMode()}
      draftMode={drafterMode()}
      settings={(settings ?? []) as AccountSettings[]}
      templates={(templates ?? []) as Template[]}
      tags={(tags ?? []) as { id: string; name: string }[]}
      prospectGroups={prospectGroups}
      handoffTargets={handoffTargets}
      customFields={[...new Set((fields ?? []).map((f) => f.key as string))].sort()}
      previewSample={previewSample}
    />
  );
}
