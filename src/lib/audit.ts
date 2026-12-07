import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";
import type { WorkspaceRole } from "@/lib/db/types";
import { ROLE_RANK } from "@/lib/db/types";

export async function audit(entry: {
  workspaceId?: string | null;
  companyId?: string | null;
  actorId?: string | null;
  action: string;
  entityType?: string;
  entityId?: string;
  metadata?: Record<string, unknown>;
  /** Set when the action was performed through the public API / MCP. */
  apiKeyId?: string | null;
  /** Set when the action was performed by an OAuth-connected app. */
  oauthGrantId?: string | null;
}) {
  const { error } = await createAdminClient().from("audit_logs").insert({
    workspace_id: entry.workspaceId ?? null,
    company_id: entry.companyId ?? null,
    actor_id: entry.actorId ?? null,
    action: entry.action,
    entity_type: entry.entityType ?? null,
    entity_id: entry.entityId ?? null,
    metadata: entry.metadata ?? {},
    ...(entry.apiKeyId ? { api_key_id: entry.apiKeyId } : {}),
    ...(entry.oauthGrantId ? { oauth_grant_id: entry.oauthGrantId } : {}),
  });
  if (error) logger.error("audit.failed", { action: entry.action, error: error.message });
}

export async function recordActivity(a: {
  workspaceId: string;
  kind: string;
  title: string;
  accountId?: string | null;
  campaignId?: string | null;
  prospectId?: string | null;
  conversationId?: string | null;
  /** When it happened, if not now (e.g. an acceptance found by a later sync). */
  occurredAt?: string | null;
}) {
  const { error } = await createAdminClient().from("activities").insert({
    ...(a.occurredAt ? { created_at: a.occurredAt } : {}),
    workspace_id: a.workspaceId,
    kind: a.kind,
    title: a.title,
    account_id: a.accountId ?? null,
    campaign_id: a.campaignId ?? null,
    prospect_id: a.prospectId ?? null,
    conversation_id: a.conversationId ?? null,
  });
  if (error) logger.error("activity.failed", { kind: a.kind, error: error.message });
}

/** Fan out an in-app notification to every member of a workspace with at least `minRole`. */
export async function notifyWorkspace(
  workspaceId: string,
  n: { kind: string; title: string; body?: string | null; link?: string | null },
  minRole: WorkspaceRole = "viewer",
) {
  const admin = createAdminClient();
  const { data: ws } = await admin.from("workspaces").select("company_id").eq("id", workspaceId).single();
  const [{ data: wm }, { data: cm }] = await Promise.all([
    admin.from("workspace_members").select("user_id, role").eq("workspace_id", workspaceId),
    ws ? admin.from("company_members").select("user_id, role").eq("company_id", ws.company_id).in("role", ["owner", "admin"]) : Promise.resolve({ data: [] }),
  ]);
  const users = new Set<string>();
  for (const m of wm ?? []) if (ROLE_RANK[m.role as WorkspaceRole] >= ROLE_RANK[minRole]) users.add(m.user_id as string);
  for (const m of cm ?? []) users.add(m.user_id as string);
  if (users.size === 0) return;
  const { error } = await admin.from("notifications").insert(
    [...users].map((user_id) => ({ workspace_id: workspaceId, user_id, kind: n.kind, title: n.title, body: n.body ?? null, link: n.link ?? null })),
  );
  if (error) logger.error("notify.failed", { kind: n.kind, error: error.message });
}
