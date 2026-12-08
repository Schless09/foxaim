import { notFound, redirect } from "next/navigation";
import { getWorkspaces, requirePageContext } from "@/lib/auth/context";
import { hasRole } from "@/lib/db/types";
import type { HandoffTarget } from "@/lib/handoffs/shared";
import { createAdminClient } from "@/lib/supabase/admin";
import type { AccountSettings, Campaign, CampaignStep, EmailAccount, LinkedInAccount, Template } from "@/lib/db/types";
import { CampaignBuilder } from "@/components/campaign/builder";
import { classifierMode } from "@/lib/ai/reply-classifier";
import { drafterMode } from "@/lib/ai/drafter";

export const metadata = { title: "Edit campaign" };

export default async function EditCampaignPage({ params, searchParams }: PageProps<"/campaigns/[id]/edit">) {
  const { id } = await params;
  const sp = await searchParams;
  const { supabase, workspace } = await requirePageContext("manager");
  const { data: campaign } = await supabase.from("campaigns").select("*").eq("id", id).eq("workspace_id", workspace.id).is("deleted_at", null).maybeSingle();
  if (!campaign) notFound();
  if (["completed", "archived"].includes(campaign.status as string)) redirect(`/campaigns/${id}`);

  // Campaigns a hand-off step may target: open campaigns in workspaces of this company that the editor manages.
  // Runs alongside the campaign's own queries instead of after them.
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

  const [{ data: steps }, { data: senders }, { data: accounts }, { data: settings }, { data: templates }, { data: tags }, { data: cps }, { data: fields }, { data: emailAccounts }, { data: owners }] = await Promise.all([
    supabase.from("campaign_steps").select("*").eq("campaign_id", id).order("position"),
    supabase.from("campaign_senders").select("account_id, is_paused").eq("campaign_id", id),
    supabase.from("linkedin_accounts").select("*").eq("workspace_id", workspace.id).is("deleted_at", null).order("created_at"),
    supabase.from("account_settings").select("*").eq("workspace_id", workspace.id),
    supabase.from("templates").select("*").eq("workspace_id", workspace.id).is("deleted_at", null).order("name"),
    supabase.from("tags").select("id, name").eq("workspace_id", workspace.id).order("name"),
    supabase.from("campaign_prospects").select("id, status, assigned_account_id, prospect_id, track, current_step").eq("campaign_id", id).limit(20000),
    supabase.from("prospect_custom_fields").select("key").eq("workspace_id", workspace.id).limit(2000),
    supabase.from("email_accounts").select("*").eq("workspace_id", workspace.id).is("deleted_at", null).order("created_at"),
    supabase.from("campaign_owners").select("account_id").eq("campaign_id", id).order("created_at"),
  ]);

  // Which variables are missing for which share of prospects (for warnings in review).
  const prospectIds = (cps ?? []).slice(0, 1000).map((c) => c.prospect_id as string);
  const [{ data: sampleProspects }, { data: sampleCustom }, handoffTargets] = await Promise.all([
    prospectIds.length ? supabase.from("prospects").select("id, first_name, last_name, company, job_title, linkedin_url, email").in("id", prospectIds) : Promise.resolve({ data: [] }),
    prospectIds.length ? supabase.from("prospect_custom_fields").select("prospect_id, key, value").in("prospect_id", prospectIds) : Promise.resolve({ data: [] }),
    handoffTargetsPromise,
  ]);
  const customByProspect = new Map<string, Record<string, string>>();
  for (const c of (sampleCustom ?? []) as { prospect_id: string; key: string; value: string }[]) {
    const m = customByProspect.get(c.prospect_id) ?? {};
    m[c.key] = c.value;
    customByProspect.set(c.prospect_id, m);
  }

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
      prospects={(cps ?? []).map((c) => ({ id: c.id as string, status: c.status as string, assigned: c.assigned_account_id as string | null, track: c.track as string, step: c.current_step as number }))}
      handoffTargets={handoffTargets}
      customFields={[...new Set((fields ?? []).map((f) => f.key as string))].sort()}
      sample={(sampleProspects ?? []).map((p) => ({
        ...p,
        custom: customByProspect.get(p.id as string) ?? {},
      }))}
    />
  );
}
