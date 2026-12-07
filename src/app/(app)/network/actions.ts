"use server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { action, UserFacingError } from "@/lib/actions";
import { requireWorkspace } from "@/lib/auth/context";
import { createAdminClient } from "@/lib/supabase/admin";
import { audit } from "@/lib/audit";
import { upsertConversation } from "@/lib/sync/inbox";
import { isPlaceholderProviderId, resolvePlaceholderPerson } from "@/lib/sync/connections";
import { ingestProspects } from "@/lib/prospects/ingest";
import { parseLinkedInProfileUrl } from "@/lib/prospects/linkedin-url";
import type { ImportCandidate } from "@/lib/prospects/csv-import";

type RelationRow = {
  account_id: string;
  provider_id: string;
  public_identifier: string | null;
  first_name: string | null;
  last_name: string | null;
  display_name: string | null;
  headline: string | null;
  profile_url: string | null;
  avatar_url: string | null;
};

/**
 * Opens the conversation with someone in the team network, creating an empty
 * one if none exists yet, so it can be read or started from the Unibox.
 * Without `accountId` it picks: an existing conversation, else the primary
 * sender if they're connected and can send, else any connected teammate who can.
 * Nothing is sent here: messages go out through the Unibox composer and its safety gate.
 */
export const openNetworkConversation = action(z.object({ providerId: z.string().min(1).max(200), accountId: z.string().uuid().optional() }), async ({ providerId: requestedId, accountId }) => {
  let providerId = requestedId;
  const { workspace } = await requireWorkspace("member");
  const admin = createAdminClient();
  let rels = (await admin.from("linkedin_relations").select("*").eq("workspace_id", workspace.id).eq("provider_id", providerId)).data as RelationRow[] | null;
  // A list person's placeholder may already have been swapped for their real id (e.g. a second click
  // before the page refreshed): find them by public identifier instead.
  if (!rels?.length && isPlaceholderProviderId(providerId)) {
    const byPub = (await admin.from("linkedin_relations").select("*").eq("workspace_id", workspace.id).eq("public_identifier", providerId.slice("pub:".length))).data as RelationRow[] | null;
    const real = byPub?.find((r) => !isPlaceholderProviderId(r.provider_id));
    if (real) {
      providerId = real.provider_id;
      rels = byPub!.filter((r) => r.provider_id === providerId);
    }
  }
  if (!rels?.length) throw new UserFacingError("This person isn't in your team's network");
  const { data: accRows } = await admin
    .from("linkedin_accounts")
    .select("id, workspace_id, unipile_account_id, status, is_paused, is_locked")
    .eq("workspace_id", workspace.id)
    .is("deleted_at", null)
    .in("id", rels.map((r) => r.account_id));
  const accounts = (accRows ?? []) as { id: string; workspace_id: string; unipile_account_id: string; status: string; is_paused: boolean; is_locked: boolean }[];
  if (!accounts.length) throw new UserFacingError("None of the teammates connected to this person has an active LinkedIn account");

  let chosen = accountId ? accounts.find((a) => a.id === accountId) : undefined;
  if (accountId && !chosen) throw new UserFacingError("That LinkedIn account isn't connected to this person");
  if (!chosen) {
    const { data: existing } = await admin
      .from("conversations")
      .select("id, account_id")
      .eq("workspace_id", workspace.id)
      .eq("attendee_provider_id", providerId)
      .in("account_id", accounts.map((a) => a.id))
      .order("last_activity_at", { ascending: false })
      .limit(1);
    if (existing?.[0]) return { conversationId: existing[0].id as string, created: false };
    const { data: ws } = await admin.from("workspace_settings").select("primary_sender_account_id").eq("workspace_id", workspace.id).maybeSingle();
    const usable = accounts.filter((a) => a.status === "running" && !a.is_paused && !a.is_locked);
    chosen = usable.find((a) => a.id === ws?.primary_sender_account_id) ?? usable[0] ?? accounts[0];
  }

  // People from the network list have no LinkedIn id yet: look it up once, through the chosen account.
  let fresh: { avatarUrl: string | null; headline: string | null } | null = null;
  if (isPlaceholderProviderId(providerId)) {
    const person = await resolvePlaceholderPerson(workspace.id, chosen!.unipile_account_id, providerId);
    if (!person) throw new UserFacingError("LinkedIn couldn't find this person's profile");
    providerId = person.id;
    fresh = person;
  }

  const r = rels.find((x) => x.account_id === chosen!.id) ?? rels[0];
  const name = r.display_name ?? ([r.first_name, r.last_name].filter(Boolean).join(" ") || null);
  const conv = await upsertConversation(chosen, {
    providerId,
    name,
    avatarUrl: fresh?.avatarUrl ?? r.avatar_url,
    profileUrl: r.profile_url ?? (r.public_identifier ? `https://www.linkedin.com/in/${r.public_identifier}` : null),
    headline: fresh?.headline ?? r.headline,
    publicIdentifier: r.public_identifier,
  });
  revalidatePath("/unibox");
  return { conversationId: conv.id, created: true };
});

/**
 * Saves people from the team network as prospects (tagged), so they can be
 * added to campaigns from the Prospects page.
 */
export const saveConnectionsAsProspects = action(
  z.object({ providerIds: z.array(z.string().min(1).max(200)).min(1).max(500), tag: z.string().trim().min(1).max(40).default("network") }),
  async ({ providerIds, tag }) => {
    const { supabase, workspace, user } = await requireWorkspace("member");
    const admin = createAdminClient();
    const { data } = await admin.from("linkedin_relations").select("*").eq("workspace_id", workspace.id).in("provider_id", providerIds);
    const byPerson = new Map<string, RelationRow>();
    for (const r of (data ?? []) as RelationRow[]) if (!byPerson.has(r.provider_id) || r.public_identifier) byPerson.set(r.provider_id, r);

    const candidates: ImportCandidate[] = [];
    let noProfileUrl = 0;
    for (const r of byPerson.values()) {
      const parsed = r.public_identifier ? parseLinkedInProfileUrl(`https://www.linkedin.com/in/${r.public_identifier}`) : null;
      if (!parsed?.ok) {
        noProfileUrl++;
        continue;
      }
      candidates.push({
        first_name: r.first_name, last_name: r.last_name, linkedin_url: parsed.normalized, linkedin_url_normalized: parsed.normalized,
        public_identifier: parsed.publicIdentifier, company: null, job_title: r.headline?.slice(0, 200) ?? null, email: null, custom: {},
      });
    }
    const result = candidates.length ? await ingestProspects(supabase, candidates, { workspaceId: workspace.id, tagName: tag, source: "network" }) : null;
    // Remember the LinkedIn id so matching and sending skip a profile lookup.
    for (const r of byPerson.values()) {
      if (r.public_identifier && !isPlaceholderProviderId(r.provider_id)) await supabase.from("prospects").update({ provider_id: r.provider_id }).eq("workspace_id", workspace.id).eq("public_identifier", r.public_identifier).is("provider_id", null);
    }
    await audit({ workspaceId: workspace.id, actorId: user.id, action: "prospects.saved_from_network", metadata: { created: result?.created ?? 0, existing: result?.existing ?? 0 } });
    revalidatePath("/prospects");
    revalidatePath("/network");
    const { data: tagRow } = await supabase.from("tags").select("id").eq("workspace_id", workspace.id).ilike("name", tag).maybeSingle();
    return { created: result?.created ?? 0, existing: result?.existing ?? 0, skipped: noProfileUrl + (providerIds.length - byPerson.size), tagId: (tagRow?.id as string | undefined) ?? null };
  },
);
