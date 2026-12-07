import type { Metadata } from "next";
import { requirePageContext } from "@/lib/auth/context";
import { hasRole, type Prospect } from "@/lib/db/types";
import { PageBody, PageHeader } from "@/components/shell/page";
import { ProspectsTable } from "./table";
import { ImportButton } from "./import-button";

export const metadata: Metadata = { title: "Prospects" };
const PAGE_SIZE = 50;

export default async function ProspectsPage({ searchParams }: PageProps<"/prospects">) {
  const { supabase, workspace } = await requirePageContext();
  const sp = await searchParams;
  const q = typeof sp.q === "string" ? sp.q.trim().slice(0, 100) : "";
  const tag = typeof sp.tag === "string" ? sp.tag : "";
  const page = Math.max(1, Number(sp.page) || 1);

  let query = supabase.from("prospects").select("*", { count: "exact" }).eq("workspace_id", workspace.id).is("deleted_at", null);
  if (q) {
    // Escape PostgREST/LIKE metacharacters in user input.
    const safe = q.replace(/[%_\\,()*]/g, " ").trim();
    if (safe) query = query.or(`first_name.ilike.*${safe}*,last_name.ilike.*${safe}*,company.ilike.*${safe}*,job_title.ilike.*${safe}*,linkedin_url_normalized.ilike.*${safe}*`);
  }
  if (tag) {
    const { data: tagged } = await supabase.from("prospect_tags").select("prospect_id").eq("workspace_id", workspace.id).eq("tag_id", tag).limit(5000);
    query = query.in("id", (tagged ?? []).map((t) => t.prospect_id as string).concat("00000000-0000-0000-0000-000000000000"));
  }
  const { data, count } = await query.order("created_at", { ascending: false }).range((page - 1) * PAGE_SIZE, page * PAGE_SIZE - 1);
  const prospects = (data ?? []) as Prospect[];
  const ids = prospects.map((p) => p.id);

  const [{ data: tags }, { data: ptags }, { data: cps }, { data: campaigns }] = await Promise.all([
    supabase.from("tags").select("id, name").eq("workspace_id", workspace.id).order("name"),
    ids.length ? supabase.from("prospect_tags").select("prospect_id, tags(name)").in("prospect_id", ids) : Promise.resolve({ data: [] }),
    ids.length ? supabase.from("campaign_prospects").select("prospect_id, status, campaigns(name)").in("prospect_id", ids) : Promise.resolve({ data: [] }),
    supabase.from("campaigns").select("id, name, status").eq("workspace_id", workspace.id).is("deleted_at", null).in("status", ["draft", "active", "paused"]).order("created_at", { ascending: false }),
  ]);

  const rows = prospects.map((p) => ({
    ...p,
    tags: (ptags ?? []).filter((t) => t.prospect_id === p.id).map((t) => (t.tags as unknown as { name: string }).name),
    campaigns: (cps ?? []).filter((c) => c.prospect_id === p.id).map((c) => ({ name: (c.campaigns as unknown as { name: string }).name, status: c.status as string })),
  }));

  return (
    <PageBody className="max-w-none">
      <PageHeader
        title="Prospects"
        description={`${(count ?? 0).toLocaleString()} people in this workspace. Deduplicated by LinkedIn profile URL.`}
        actions={hasRole(workspace.role, "member") && <ImportButton />}
      />
      <ProspectsTable
        rows={rows}
        total={count ?? 0}
        page={page}
        pageSize={PAGE_SIZE}
        q={q}
        tag={tag}
        tags={(tags ?? []) as { id: string; name: string }[]}
        campaigns={(campaigns ?? []) as { id: string; name: string; status: string }[]}
        canEdit={hasRole(workspace.role, "member")}
        canManageCampaigns={hasRole(workspace.role, "manager")}
      />
    </PageBody>
  );
}
