import "server-only";
/**
 * Shareable "connect your LinkedIn" links. Someone without a login opens the
 * link, signs in to LinkedIn on Unipile's hosted page, and the account joins
 * the link's workspace. They get no access to the workspace itself.
 *
 * Only a hash of the token is stored; every table here is service-role only,
 * so callers check the workspace role before calling in.
 */
import { randomBytes } from "node:crypto";
import { createAdminClient } from "@/lib/supabase/admin";
import { appUrl } from "@/lib/env";
import { sha256, startHostedAuth } from "@/lib/sync/accounts";

export const CONNECT_LINK_EXPIRY_DAYS = [1, 7, 30] as const;
const TOKEN_RE = /^[A-Za-z0-9_-]{20,64}$/;

export type ConnectLinkRow = {
  id: string;
  workspace_id: string;
  created_by: string | null;
  label: string | null;
  max_uses: number | null;
  uses: number;
  expires_at: string;
  revoked_at: string | null;
  last_used_at: string | null;
  created_at: string;
  /** Set on reconnect links: the LinkedIn account the visitor must sign back in to. */
  target_account_id: string | null;
};

export type ConnectLinkState = "active" | "expired" | "revoked" | "used_up";

export function connectLinkState(l: Pick<ConnectLinkRow, "expires_at" | "revoked_at" | "max_uses" | "uses">, now = Date.now()): ConnectLinkState {
  if (l.revoked_at) return "revoked";
  if (Date.parse(l.expires_at) <= now) return "expired";
  if (l.max_uses !== null && l.uses >= l.max_uses) return "used_up";
  return "active";
}

export const connectLinkUrl = (token: string) => appUrl(`/connect/${token}`);

export async function createConnectLink(args: { workspaceId: string; userId: string; label?: string | null; expiresInDays: number; singleUse: boolean }) {
  const token = randomBytes(24).toString("base64url");
  const { data, error } = await createAdminClient()
    .from("account_connect_links")
    .insert({
      workspace_id: args.workspaceId,
      created_by: args.userId,
      token_hash: sha256(token),
      label: args.label?.trim() || null,
      max_uses: args.singleUse ? 1 : null,
      expires_at: new Date(Date.now() + args.expiresInDays * 86400_000).toISOString(),
    })
    .select("id")
    .single();
  if (error) throw new Error(`connect link insert failed: ${error.message}`);
  return { id: data.id as string, token, url: connectLinkUrl(token) };
}

export const RECONNECT_LINK_EXPIRY_DAYS = 7;

/**
 * A single-use link that lets the owner of a disconnected LinkedIn account sign
 * it back in without a login. Making a new one turns off the account's older ones,
 * so only the latest link sent works.
 */
export async function createReconnectLink(args: { workspaceId: string; userId: string; accountId: string; label?: string | null }) {
  const admin = createAdminClient();
  await admin
    .from("account_connect_links")
    .update({ revoked_at: new Date().toISOString(), revoked_by: args.userId })
    .eq("workspace_id", args.workspaceId)
    .eq("target_account_id", args.accountId)
    .is("revoked_at", null);
  const token = randomBytes(24).toString("base64url");
  const { data, error } = await admin
    .from("account_connect_links")
    .insert({
      workspace_id: args.workspaceId,
      created_by: args.userId,
      token_hash: sha256(token),
      label: args.label?.trim().slice(0, 80) || null,
      max_uses: 1,
      target_account_id: args.accountId,
      expires_at: new Date(Date.now() + RECONNECT_LINK_EXPIRY_DAYS * 86400_000).toISOString(),
    })
    .select("id")
    .single();
  if (error) throw new Error(`reconnect link insert failed: ${error.message}`);
  return { id: data.id as string, token, url: connectLinkUrl(token) };
}

export async function revokeConnectLink(args: { workspaceId: string; linkId: string; userId: string }) {
  const { data } = await createAdminClient()
    .from("account_connect_links")
    .update({ revoked_at: new Date().toISOString(), revoked_by: args.userId })
    .eq("id", args.linkId)
    .eq("workspace_id", args.workspaceId)
    .is("revoked_at", null)
    .select("id");
  return (data?.length ?? 0) > 0;
}

export async function listConnectLinks(workspaceId: string): Promise<ConnectLinkRow[]> {
  const { data } = await createAdminClient()
    .from("account_connect_links")
    .select("id, workspace_id, created_by, label, max_uses, uses, expires_at, revoked_at, last_used_at, created_at, target_account_id")
    .eq("workspace_id", workspaceId)
    .is("target_account_id", null)
    .order("created_at", { ascending: false })
    .limit(50);
  return (data ?? []) as ConnectLinkRow[];
}

/** What the public /connect page shows: the workspace (name, company, logo) and whether the link still works. */
export async function lookupConnectLink(token: string) {
  if (!TOKEN_RE.test(token)) return null;
  const admin = createAdminClient();
  const { data: link } = await admin
    .from("account_connect_links")
    .select("id, workspace_id, created_by, label, max_uses, uses, expires_at, revoked_at, last_used_at, created_at, target_account_id")
    .eq("token_hash", sha256(token))
    .maybeSingle();
  if (!link) return null;
  const { data: ws } = await admin.from("workspaces").select("name, logo_data_url, deleted_at, companies(name)").eq("id", link.workspace_id).maybeSingle();
  if (!ws || ws.deleted_at) return null;
  const row = link as ConnectLinkRow;
  let state: ConnectLinkState = row.created_by ? connectLinkState(row) : "revoked";
  let target: { displayName: string | null; avatarUrl: string | null } | null = null;
  if (row.target_account_id) {
    const { data: acct } = await admin
      .from("linkedin_accounts")
      .select("display_name, avatar_url, status, deleted_at, workspace_id")
      .eq("id", row.target_account_id)
      .maybeSingle();
    if (!acct || acct.deleted_at || acct.workspace_id !== row.workspace_id) state = "revoked";
    else if (state === "active" && acct.status === "running") state = "used_up"; // already reconnected
    target = acct ? { displayName: (acct.display_name as string | null) ?? null, avatarUrl: (acct.avatar_url as string | null) ?? null } : null;
  }
  return {
    link: row,
    target,
    state,
    workspace: {
      name: ws.name as string,
      companyName: ((ws.companies as unknown as { name: string } | null)?.name ?? null) as string | null,
      logo: (ws.logo_data_url as string | null) ?? null,
    },
  };
}

/** Starts Unipile hosted auth for a visitor holding a valid link. Returns the Unipile URL, or why it can't. */
export async function startSharedConnect(token: string): Promise<{ ok: true; link: string } | { ok: false; error: string }> {
  const found = await lookupConnectLink(token);
  if (!found) return { ok: false, error: "This link isn't valid. Ask for a new one." };
  if (found.state !== "active") return { ok: false, error: STATE_MESSAGES[found.state] };
  const link = await startHostedAuth({
    workspaceId: found.link.workspace_id,
    userId: found.link.created_by!,
    connectLinkId: found.link.id,
    ...(found.link.target_account_id ? { reconnectAccountId: found.link.target_account_id } : {}),
  });
  return { ok: true, link };
}

export const STATE_MESSAGES: Record<Exclude<ConnectLinkState, "active">, string> = {
  expired: "This link has expired. Ask for a new one.",
  revoked: "This link was turned off. Ask for a new one.",
  used_up: "This link has already been used. Ask for a new one.",
};

// ----------------------------------------------------------------------------- workspace logo

export const LOGO_MAX_BYTES = 256 * 1024;
type LogoType = "image/png" | "image/jpeg" | "image/webp" | "image/svg+xml";

/**
 * Validates an uploaded logo (as a base64 data URL) by its actual bytes, not just
 * its declared type. Returns the normalized data URL or an error message.
 */
export function validateLogoDataUrl(dataUrl: string): { ok: true; dataUrl: string } | { ok: false; error: string } {
  const m = /^data:(image\/(?:png|jpeg|webp|svg\+xml));base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!m) return { ok: false, error: "Upload a PNG, JPEG, WebP or SVG image." };
  const type = m[1] as LogoType;
  const bytes = Buffer.from(m[2], "base64");
  if (bytes.length === 0) return { ok: false, error: "That file is empty." };
  if (bytes.length > LOGO_MAX_BYTES) return { ok: false, error: "Logos can be up to 256 KB." };
  const sniffed = sniffImage(bytes);
  if (sniffed !== type) return { ok: false, error: "That file doesn't look like the image type it claims to be." };
  return { ok: true, dataUrl: `data:${type};base64,${bytes.toString("base64")}` };
}

function sniffImage(b: Buffer): string | null {
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b.length >= 12 && b.subarray(0, 4).toString("ascii") === "RIFF" && b.subarray(8, 12).toString("ascii") === "WEBP") return "image/webp";
  const head = b.subarray(0, 1024).toString("utf8").replace(/^﻿/, "").trimStart();
  if (/^(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE svg[^>]*>\s*)?<svg[\s>]/i.test(head)) return "image/svg+xml";
  return null;
}
