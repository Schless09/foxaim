import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import type { ContactScope, LinkedInAccount } from "@/lib/db/types";
import { normalizePublicIdentifier } from "./normalize";

export const CONTACT_SCOPES: ContactScope[] = ["all", "campaign_and_list"];
export const CONTACT_SCOPE_LABEL: Record<ContactScope, string> = {
  all: "Everyone",
  campaign_and_list: "Campaign and list contacts only",
};

type ScopedAccount = Pick<LinkedInAccount, "id" | "workspace_id" | "public_identifier"> & { contact_scope?: ContactScope | null };
type Person = { provider_id: string; public_identifier?: string | null };

export const isRestricted = (account: { contact_scope?: ContactScope | null }) => account.contact_scope === "campaign_and_list";

/**
 * The people an account with contact_scope 'campaign_and_list' may record:
 * campaign prospects assigned to it, and people on its own part of the
 * imported network list. Everyone passes for an unrestricted account.
 */
export async function keepTrackedContacts<T extends Person>(account: ScopedAccount, people: T[]): Promise<T[]> {
  if (!isRestricted(account) || people.length === 0) return people;
  const admin = createAdminClient();
  const pids = [...new Set(people.map((p) => p.provider_id).filter((id) => id && !id.startsWith("pub:")))];
  const pubs = [...new Set(people.map((p) => normalizePublicIdentifier(p.public_identifier ?? (p.provider_id.startsWith("pub:") ? p.provider_id.slice(4) : null))).filter(Boolean) as string[])];

  const [byPid, byPub, listed] = await Promise.all([
    pids.length ? admin.from("prospects").select("id, provider_id, public_identifier").eq("workspace_id", account.workspace_id).is("deleted_at", null).in("provider_id", pids) : Promise.resolve({ data: [] }),
    pubs.length ? admin.from("prospects").select("id, provider_id, public_identifier").eq("workspace_id", account.workspace_id).is("deleted_at", null).in("public_identifier", pubs) : Promise.resolve({ data: [] }),
    pubs.length && account.public_identifier
      ? admin.from("network_list").select("public_identifier").eq("workspace_id", account.workspace_id).eq("teammate_public_identifier", normalizePublicIdentifier(account.public_identifier)!).in("public_identifier", pubs)
      : Promise.resolve({ data: [] }),
  ]);
  type P = { id: string; provider_id: string | null; public_identifier: string | null };
  const prospects = [...((byPid.data ?? []) as P[]), ...((byPub.data ?? []) as P[])];
  let campaignPids = new Set<string>();
  let campaignPubs = new Set<string>();
  if (prospects.length) {
    const { data: cps } = await admin
      .from("campaign_prospects")
      .select("prospect_id")
      .eq("assigned_account_id", account.id)
      .in("prospect_id", [...new Set(prospects.map((p) => p.id))]);
    const inCampaign = new Set((cps ?? []).map((c) => c.prospect_id as string));
    const mine = prospects.filter((p) => inCampaign.has(p.id));
    campaignPids = new Set(mine.map((p) => p.provider_id).filter(Boolean) as string[]);
    campaignPubs = new Set(mine.map((p) => normalizePublicIdentifier(p.public_identifier)).filter(Boolean) as string[]);
  }
  const onList = new Set((listed.data ?? []).map((r) => (r as { public_identifier: string }).public_identifier));
  return people.filter((p) => {
    const pub = normalizePublicIdentifier(p.public_identifier ?? (p.provider_id.startsWith("pub:") ? p.provider_id.slice(4) : null));
    return campaignPids.has(p.provider_id) || (!!pub && (campaignPubs.has(pub) || onList.has(pub)));
  });
}

export async function isTrackedContact(account: ScopedAccount, person: Person): Promise<boolean> {
  return (await keepTrackedContacts(account, [person])).length > 0;
}
