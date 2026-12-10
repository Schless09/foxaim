import type { Metadata } from "next";
import type { CompanyBrief } from "@/lib/intel/company-brief";
import { Forward } from "lucide-react";
import { requirePageContext } from "@/lib/auth/context";
import { createAdminClient } from "@/lib/supabase/admin";
import { hasRole } from "@/lib/db/types";
import { EmptyState, PageBody, PageHeader } from "@/components/shell/page";
import { HandoffList, type HandoffView } from "./handoff-list";
import { SlackRepostButton } from "./slack-button";
import { loadHandoffTargets } from "@/lib/handoffs/targets";
import { suggestedRoutes } from "@/lib/handoffs/route";
import { routeButtonLabel } from "@/lib/handoffs/shared";

export const metadata: Metadata = { title: "Hand-offs" };

export default async function HandoffsPage() {
  const { supabase, workspace } = await requirePageContext();
  const { data } = await supabase
    .from("handoffs")
    .select("*, prospects(first_name, last_name, headline, avatar_url), campaigns(id, name), linkedin_accounts(display_name), campaign_prospects!handoffs_workspace_id_campaign_prospect_id_fkey(connected_at, replied_at)")
    .eq("workspace_id", workspace.id)
    .in("status", ["pending", "failed"])
    .order("created_at", { ascending: true })
    .limit(300);
  const rows = data ?? [];

  // Link each lead to their conversation with the sender, when there is one.
  const convKeys = rows.filter((r) => r.account_id).map((r) => r.prospect_id as string);
  const { data: convs } = convKeys.length
    ? await supabase.from("conversations").select("id, account_id, prospect_id").eq("workspace_id", workspace.id).in("prospect_id", convKeys)
    : { data: [] };
  // FoxAim targets may sit in another workspace of the company: read just their names.
  const foxaimTargets = [...new Set(rows.filter((r) => r.provider === "foxaim").map((r) => r.target_campaign_id as string))];
  const { data: targetRows } = foxaimTargets.length
    ? await createAdminClient().from("campaigns").select("id, name, workspaces!inner(name, company_id)").in("id", foxaimTargets).eq("workspaces.company_id", workspace.company_id)
    : { data: [] };
  const targetName = new Map(
    ((targetRows ?? []) as unknown as { id: string; name: string; workspaces: { name: string } }[]).map((t) => [t.id, `${t.name} (${t.workspaces.name})`]),
  );

  // "RecruiterBrain checks first": why RecruiterBrain chose to hand each lead off.
  const decisionIds = [...new Set(rows.map((r) => r.decision_id as string | null).filter((id): id is string => !!id))];
  const { data: decisions } = decisionIds.length ? await supabase.from("outreach_decisions").select("id, reason, company").in("id", decisionIds) : { data: [] };
  const aiReason = new Map(((decisions ?? []) as { id: string; reason: string | null }[]).map((d) => [d.id, d.reason]));
  const aiCompany = new Map(((decisions ?? []) as { id: string; company: CompanyBrief | null }[]).map((d) => [d.id, d.company]));

  // Who asked for each manual move.
  const movers = [...new Set(rows.filter((r) => r.source === "manual" && r.requested_by).map((r) => r.requested_by as string))];
  const { data: moverRows } = movers.length ? await createAdminClient().from("profiles").select("id, full_name, email").in("id", movers) : { data: [] };
  const moverName = new Map(((moverRows ?? []) as { id: string; full_name: string | null; email: string | null }[]).map((m) => [m.id, m.full_name?.trim() || m.email || "A teammate"]));
  const canDecide = hasRole(workspace.role, "member");
  const targets = canDecide ? await loadHandoffTargets(workspace.company_id) : [];
  // Each campaign's suggested route (its hand-off step's campaign + relationship owner, e.g. Andy intro).
  const routes = canDecide ? await suggestedRoutes(rows.map((r) => r.campaign_id as string)) : new Map();

  const convFor = (accountId: string | null, prospectId: string) => (convs ?? []).find((c) => c.account_id === accountId && c.prospect_id === prospectId)?.id ?? null;

  const items: HandoffView[] = rows.map((r) => {
    const p = r.prospects as unknown as { first_name: string | null; last_name: string | null; headline: string | null; avatar_url: string | null } | null;
    const cp = r.campaign_prospects as unknown as { connected_at: string | null; replied_at: string | null } | null;
    return {
      id: r.id,
      status: r.status,
      error: r.error,
      name: [p?.first_name, p?.last_name].filter(Boolean).join(" ") || "LinkedIn member",
      headline: p?.headline ?? null,
      avatarUrl: p?.avatar_url ?? null,
      profileUrl: r.profile_url,
      campaign: r.campaigns as unknown as { id: string; name: string } | null,
      sender: (r.linkedin_accounts as unknown as { display_name: string | null } | null)?.display_name ?? null,
      connectedAt: cp?.connected_at ?? null,
      repliedAt: cp?.replied_at ?? null,
      queuedAt: r.created_at,
      targetCampaignId: r.target_campaign_id,
      provider: (r.provider as string | null) ?? "aimfox",
      targetName: targetName.get(r.target_campaign_id as string) ?? null,
      conversationId: convFor(r.account_id, r.prospect_id),
      source: (r.source as string | null) === "manual" ? "manual" : "step",
      movedBy: r.source === "manual" ? (moverName.get(r.requested_by as string) ?? "A teammate") : null,
      note: (r.note as string | null) ?? null,
      routeLabel: routeButtonLabel(routes.get(r.campaign_id as string) ?? [], r.target_campaign_id as string),
      aiReason: r.decision_id ? aiReason.get(r.decision_id as string) ?? null : null,
      company: r.decision_id ? aiCompany.get(r.decision_id as string) ?? null : null,
    };
  });

  return (
    <PageBody>
      <PageHeader
        title="Hand-offs"
        description="Leads who accepted an invitation and stayed quiet, and leads a teammate moved to another campaign. Approve to add them to the campaign shown (in Aimfox, or another FoxAim campaign), or send them elsewhere; dismiss to keep them where they are. Nothing is handed off without your approval."
        actions={hasRole(workspace.role, "member") ? <SlackRepostButton count={items.filter((i) => i.status === "pending").length} /> : undefined}
      />
      {items.length === 0 ? (
        <EmptyState icon={Forward} title="No hand-offs waiting" description="Add a “Hand off” step to a campaign's “When they accept” steps, or select leads on a campaign's Prospects tab and choose “Move to…”. They show up here for approval." />
      ) : (
        <HandoffList items={items} canDecide={canDecide} targets={targets} />
      )}
    </PageBody>
  );
}
