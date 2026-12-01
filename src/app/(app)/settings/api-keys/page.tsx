import type { Metadata } from "next";
import Link from "next/link";
import { ArrowLeft, BookOpen } from "lucide-react";
import { Button } from "@/components/ui/button";
import { requirePageContext } from "@/lib/auth/context";
import { hasRole, type ApiKey, type ApiKeyScope } from "@/lib/db/types";
import { env } from "@/lib/env";
import { PageBody, PageHeader } from "@/components/shell/page";
import { ApiKeysManager, type AppRow, type KeyRow } from "./client";

export const metadata: Metadata = { title: "API keys" };

export default async function ApiKeysPage() {
  const { supabase, workspace, user } = await requirePageContext("manager");
  const isAdmin = hasRole(workspace.role, "admin");

  // RLS: admins see every key in the workspace, managers only their own.
  const { data } = await supabase
    .from("api_keys")
    .select("id, workspace_id, name, prefix, scopes, created_by, expires_at, last_used_at, last_used_client, revoked_at, revoked_by, created_at")
    .eq("workspace_id", workspace.id)
    .order("created_at", { ascending: false });
  const keys = (data ?? []) as ApiKey[];

  // Apps connected with OAuth ("Connect" in claude.ai etc.). Same visibility rules as keys.
  const { data: grantData } = await supabase
    .from("oauth_grants")
    .select("id, client_id, user_id, scopes, last_used_at, last_used_client, created_at")
    .eq("workspace_id", workspace.id)
    .is("revoked_at", null)
    .order("created_at", { ascending: false });
  const grants = (grantData ?? []) as { id: string; client_id: string; user_id: string; scopes: ApiKeyScope[]; last_used_at: string | null; last_used_client: string | null; created_at: string }[];
  const { data: clientData } = grants.length
    ? await supabase.from("oauth_clients").select("client_id, client_name").in("client_id", [...new Set(grants.map((g) => g.client_id))])
    : { data: [] as { client_id: string; client_name: string }[] };
  const clientName = new Map((clientData ?? []).map((c) => [c.client_id as string, c.client_name as string]));

  const creatorIds = [...new Set([...keys.map((k) => k.created_by), ...grants.map((g) => g.user_id)])];
  const { data: profiles } = creatorIds.length
    ? await supabase.from("profiles").select("id, full_name, email").in("id", creatorIds)
    : { data: [] as { id: string; full_name: string | null; email: string }[] };
  const nameOf = new Map((profiles ?? []).map((p) => [p.id as string, (p.full_name as string | null) || (p.email as string)]));

  const rows = toRows(keys, { userId: user.id, isAdmin, nameOf });
  const apps: AppRow[] = grants.map((g) => ({
    id: g.id,
    name: clientName.get(g.client_id) ?? "Unknown app",
    scopes: g.scopes,
    connectedAt: g.created_at,
    connectedBy: g.user_id === user.id ? "You" : (nameOf.get(g.user_id) ?? "A teammate"),
    lastUsedAt: g.last_used_at,
  }));

  return (
    <PageBody className="max-w-4xl">
      <Link href="/settings" className="mb-4 inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft className="size-4" /> Settings
      </Link>
      <PageHeader
        title="API keys"
        description="Connect Claude, Cursor, Codex or your own scripts to this workspace to read campaigns and add prospects."
        actions={
          <div className="flex gap-2">
            <Button asChild size="sm" variant="outline"><Link href="/docs/mcp" target="_blank"><BookOpen /> MCP docs</Link></Button>
            <Button asChild size="sm" variant="outline"><Link href="/docs/api" target="_blank"><BookOpen /> API docs</Link></Button>
          </div>
        }
      />
      <ApiKeysManager keys={rows} apps={apps} baseUrl={env().NEXT_PUBLIC_APP_URL} isAdmin={isAdmin} />
    </PageBody>
  );
}

function toRows(keys: ApiKey[], opts: { userId: string; isAdmin: boolean; nameOf: Map<string, string> }): KeyRow[] {
  const now = Date.now();
  return keys.map((k) => ({
    id: k.id,
    name: k.name,
    prefix: k.prefix,
    scopes: k.scopes,
    createdAt: k.created_at,
    createdBy: k.created_by === opts.userId ? "You" : (opts.nameOf.get(k.created_by) ?? "A teammate"),
    lastUsedAt: k.last_used_at,
    lastUsedClient: k.last_used_client,
    expiresAt: k.expires_at,
    status: k.revoked_at ? "revoked" : k.expires_at && new Date(k.expires_at).getTime() <= now ? "expired" : "active",
    canRevoke: !k.revoked_at && (opts.isAdmin || k.created_by === opts.userId),
  }));
}
