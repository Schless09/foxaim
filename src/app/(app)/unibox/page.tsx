import type { Metadata } from "next";
import { startOfDay, subDays } from "date-fns";
import { requirePageContext, getWorkspaces } from "@/lib/auth/context";
import { hasRole, type Conversation } from "@/lib/db/types";
import { Unibox } from "./unibox";

export const metadata: Metadata = { title: "Unibox" };

export default async function UniboxPage({ searchParams }: PageProps<"/unibox">) {
  const { supabase, workspace, user } = await requirePageContext();
  const sp = await searchParams;
  const filter = typeof sp.f === "string" ? sp.f : "all";
  const account = typeof sp.account === "string" ? sp.account : "";
  const campaign = typeof sp.campaign === "string" ? sp.campaign : "";
  const audience = sp.aud === "recruiting" || sp.aud === "business_development" ? sp.aud : "";
  const allWorkspaces = sp.ws === "all";
  const search = typeof sp.q === "string" ? sp.q.trim().slice(0, 100) : "";
  const workspaces = await getWorkspaces();

  let q = supabase.from("conversations").select("*").order("last_activity_at", { ascending: false }).limit(200);
  q = allWorkspaces ? q.in("workspace_id", workspaces.map((w) => w.id)) : q.eq("workspace_id", workspace.id);
  if (filter === "unread") q = q.gt("unread_count", 0).neq("status", "archived");
  else if (filter === "new") q = q.eq("is_new_connection", true).neq("status", "archived");
  else if (filter === "needs_reply") q = q.eq("status", "needs_reply");
  else if (filter === "archived") q = q.eq("status", "archived");
  else q = q.neq("status", "archived");
  // From the dashboard's "Messages sent · today" and "Replies · last 7 days" cards (same windows).
  if (filter === "sent_today" || filter === "replied") {
    const outbound = filter === "sent_today";
    const since = (outbound ? startOfDay(new Date()) : subDays(new Date(), 7)).toISOString();
    let mq = supabase.from("messages").select("conversation_id").eq("direction", outbound ? "outbound" : "inbound").gte("sent_at", since).order("sent_at", { ascending: false }).limit(2000);
    mq = allWorkspaces ? mq.in("workspace_id", workspaces.map((w) => w.id)) : mq.eq("workspace_id", workspace.id);
    const { data: msgs } = await mq;
    // The list shows 200 at most; keeping the id list short keeps the request URL short.
    q = q.in("id", [...new Set((msgs ?? []).map((m) => m.conversation_id as string))].slice(0, 200));
  }
  if (search) {
    // Escape PostgREST/LIKE metacharacters in user input.
    const safe = search.replace(/[%_\\,()*"]/g, " ").trim();
    if (safe) q = q.or(`attendee_name.ilike.*${safe}*,lead_email.ilike.*${safe}*`);
  }
  if (account) q = q.eq("account_id", account);
  if (campaign) q = q.eq("campaign_id", campaign);
  if (audience) {
    const { data: ids } = await supabase.from("campaigns").select("id").in("workspace_id", allWorkspaces ? workspaces.map((w) => w.id) : [workspace.id]).eq("audience", audience);
    q = q.in("campaign_id", (ids ?? []).map((r) => r.id as string).concat("00000000-0000-0000-0000-000000000000"));
  }
  const { data: listed } = await q;
  // A conversation opened by link (e.g. from Network) shows even if it's older than the list.
  const selectedId = typeof sp.c === "string" ? sp.c : null;
  let conversations = (listed ?? []) as Conversation[];
  if (selectedId && !conversations.some((c) => c.id === selectedId)) {
    const { data: extra } = await supabase.from("conversations").select("*").eq("id", selectedId).in("workspace_id", workspaces.map((w) => w.id)).maybeSingle();
    if (extra) conversations = [extra as Conversation, ...conversations];
  }

  const wsIds = allWorkspaces ? workspaces.map((w) => w.id) : [workspace.id];
  const [{ data: accounts }, { data: campaigns }, newCount, { data: draftRows }] = await Promise.all([
    supabase.from("linkedin_accounts").select("id, display_name, avatar_url, workspace_id, status").in("workspace_id", wsIds).is("deleted_at", null),
    supabase.from("campaigns").select("id, name").in("workspace_id", wsIds).is("deleted_at", null).neq("status", "draft"),
    supabase.from("conversations").select("id", { count: "exact", head: true }).in("workspace_id", wsIds).eq("is_new_connection", true).neq("status", "archived"),
    // Conversations with an AI reply waiting for review: flagged in the list as "Draft ready".
    supabase.from("ai_drafts").select("conversation_id").in("workspace_id", wsIds).eq("status", "pending").not("conversation_id", "is", null).limit(500),
  ]);
  const roles = Object.fromEntries(workspaces.map((w) => [w.id, w.role]));

  return (
    <Unibox
      userId={user.id}
      workspaceId={workspace.id}
      workspaceNames={Object.fromEntries(workspaces.map((w) => [w.id, w.name]))}
      canReplyIn={Object.fromEntries(Object.entries(roles).map(([id, r]) => [id, hasRole(r, "member")]))}
      conversations={conversations}
      accounts={(accounts ?? []) as { id: string; display_name: string | null; avatar_url: string | null; workspace_id: string; status: string }[]}
      campaigns={(campaigns ?? []) as { id: string; name: string }[]}
      newConnections={newCount.count ?? 0}
      draftConversationIds={[...new Set((draftRows ?? []).map((r) => r.conversation_id as string))]}
      filters={{ f: filter, account, campaign, audience, ws: allWorkspaces ? "all" : "", q: search }}
      selectedId={selectedId}
      multiWorkspace={workspaces.length > 1}
    />
  );
}
