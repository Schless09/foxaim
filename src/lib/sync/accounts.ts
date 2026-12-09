import "server-only";
import { createHash, randomBytes } from "node:crypto";
import { createAdminClient } from "@/lib/supabase/admin";
import { getUnipile, UnipileError } from "@/lib/unipile";
import { appUrl } from "@/lib/env";
import { audit, notifyWorkspace, recordActivity } from "@/lib/audit";
import { logger } from "@/lib/logger";
import { postWorkspaceJoinAlert } from "@/lib/slack-join";
import type { AccountStatus, LinkedInAccount } from "@/lib/db/types";
import { EMAIL_PROVIDERS, type UnipileAccount } from "@/lib/unipile/types";
import { completeEmailHostedAuth } from "./email-accounts";
import { forgetAccountConnections } from "./connections";

export const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const HOSTED_AUTH_TTL_MINUTES = 30;

/**
 * Starts Unipile Hosted Auth. The `state` is a random secret bound (hashed) to
 * the workspace + user that requested it; the account is only attached to that
 * workspace when the same state comes back.
 */
export async function startHostedAuth(args: {
  workspaceId: string;
  userId: string;
  reconnectAccountId?: string;
  channel?: "linkedin" | "email";
  /** Started from a share link by someone without a login: tied to the link, returns to the public /connect pages. */
  connectLinkId?: string;
}) {
  const admin = createAdminClient();
  const state = randomBytes(24).toString("base64url");
  const expires = new Date(Date.now() + HOSTED_AUTH_TTL_MINUTES * 60_000);
  const channel = args.channel ?? "linkedin";

  if (channel === "email") {
    let target: { id: string; unipile_account_id: string } | null = null;
    if (args.reconnectAccountId) {
      const { data } = await admin.from("email_accounts").select("id, unipile_account_id").eq("id", args.reconnectAccountId).eq("workspace_id", args.workspaceId).is("deleted_at", null).single();
      if (!data) throw new Error("Email account not found in this workspace");
      target = data as { id: string; unipile_account_id: string };
    }
    await admin.from("unipile_auth_sessions").insert({
      workspace_id: args.workspaceId,
      user_id: args.userId,
      state_hash: sha256(state),
      channel: "email",
      kind: target ? "reconnect" : "create",
      target_email_account_id: target?.id ?? null,
      expires_at: expires.toISOString(),
    });
    const { link } = await getUnipile().createHostedAuthLink({
      redirectUri: appUrl("/api/accounts/callback"),
      state,
      expiresOn: expires,
      reconnectAccountId: target?.unipile_account_id,
      providers: EMAIL_PROVIDERS,
    });
    return link;
  }

  let target: LinkedInAccount | null = null;
  if (args.reconnectAccountId) {
    const { data } = await admin.from("linkedin_accounts").select("*").eq("id", args.reconnectAccountId).eq("workspace_id", args.workspaceId).single();
    if (!data) throw new Error("Account not found in this workspace");
    target = data as LinkedInAccount;
  }

  const { error: insertError } = await admin.from("unipile_auth_sessions").insert({
    workspace_id: args.workspaceId,
    user_id: args.userId,
    state_hash: sha256(state),
    kind: target ? "reconnect" : "create",
    target_account_id: target?.id ?? null,
    expires_at: expires.toISOString(),
    ...(args.connectLinkId ? { connect_link_id: args.connectLinkId } : {}),
  });
  if (insertError) throw new Error(`auth session insert failed: ${insertError.message}`);

  const { link } = await getUnipile().createHostedAuthLink({
    redirectUri: appUrl(args.connectLinkId ? "/connect/callback" : "/api/accounts/callback"),
    state,
    expiresOn: expires,
    reconnectAccountId: target?.unipile_account_id,
  });
  return link;
}

export function mapUnipileStatus(a: Pick<UnipileAccount, "status">): AccountStatus {
  switch (a.status) {
    case "running":
    case "errored":
    case "disconnected":
    case "degraded":
    case "partial":
      return a.status;
    default:
      return "errored";
  }
}

/**
 * Completes Hosted Auth from either the browser redirect or the account.add /
 * account.reconnect webhook (whichever arrives first; the other is a no-op).
 * The account is re-fetched from Unipile with our API key, so a forged callback
 * cannot attach an account that doesn't exist in our Unipile application.
 */
export async function completeHostedAuth(args: { state: string; unipileAccountId: string; expectedUserId?: string; sharedOnly?: boolean }) {
  const admin = createAdminClient();
  const { data: session } = await admin.from("unipile_auth_sessions").select("*").eq("state_hash", sha256(args.state)).maybeSingle();
  if (!session) return { ok: false as const, error: "Unknown or expired connection attempt" };
  // The public /connect callback only finishes attempts that a share link started.
  if (args.sharedOnly && !session.connect_link_id) return { ok: false as const, error: "Unknown or expired connection attempt" };
  if (args.expectedUserId && session.user_id !== args.expectedUserId) return { ok: false as const, error: "This connection link belongs to another user" };
  if (session.status === "completed") {
    return session.unipile_account_id === args.unipileAccountId
      ? { ok: true as const, workspaceId: session.workspace_id as string, already: true }
      : { ok: false as const, error: "Connection attempt already used" };
  }
  if (Date.parse(session.expires_at) < Date.now()) {
    await admin.from("unipile_auth_sessions").update({ status: "expired" }).eq("id", session.id);
    return { ok: false as const, error: "Connection attempt expired. Please try again." };
  }

  let remote: UnipileAccount;
  try {
    remote = await getUnipile().getAccount(args.unipileAccountId);
  } catch (e) {
    logger.warn("hosted_auth.verify_failed", { error: (e as Error).message });
    return { ok: false as const, error: session.channel === "email" ? "Could not verify the email account with Unipile" : "Could not verify the LinkedIn account with Unipile" };
  }
  if (session.channel === "email") return completeEmailHostedAuth(session, remote);
  if (remote.provider && remote.provider.toLowerCase() !== "linkedin") return { ok: false as const, error: "Only LinkedIn accounts are supported here. Use “Connect email” for mailboxes." };

  const workspaceId = session.workspace_id as string;
  const status = mapUnipileStatus(remote);
  const profile = await fetchOwnProfile(remote.id);

  if (session.kind === "reconnect") {
    const { data: target } = await admin.from("linkedin_accounts").select("*").eq("id", session.target_account_id).single();
    if (!target || target.unipile_account_id !== remote.id) {
      await admin.from("unipile_auth_sessions").update({ status: "failed", error: "account_mismatch" }).eq("id", session.id);
      return { ok: false as const, error: "A different LinkedIn account was used to reconnect" };
    }
    // Reconnect share link: single use, so count it (fails if it was revoked meanwhile).
    if (session.connect_link_id) {
      const { data: consumed } = await admin.rpc("consume_account_connect_link", { p_link_id: session.connect_link_id });
      if (consumed !== true) {
        await admin.from("unipile_auth_sessions").update({ status: "failed", error: "connect_link_unavailable" }).eq("id", session.id);
        return { ok: false as const, error: "This connect link is no longer valid. Ask for a new one." };
      }
    }
    await admin
      .from("linkedin_accounts")
      .update({ status, is_locked: Boolean(remote.is_locked), status_reason: null, status_changed_at: new Date().toISOString(), last_error: null, products: remote.metadata?.products_connection_status ?? {}, ...profile })
      .eq("id", target.id);
    await finishSession(session.id, remote.id);
    const viaLink = Boolean(session.connect_link_id);
    await audit({ workspaceId, actorId: session.user_id, action: "linkedin_account.reconnected", entityType: "linkedin_account", entityId: target.id, ...(viaLink ? { metadata: { via: "connect_link", connect_link_id: session.connect_link_id } } : {}) });
    await recordActivity({ workspaceId, kind: "account_reconnected", title: `${target.display_name ?? "LinkedIn account"} reconnected${viaLink ? " via a reconnect link" : ""}`, accountId: target.id });
    if (viaLink) {
      await notifyWorkspace(workspaceId, { kind: "account_connected", title: `${target.display_name ?? "A LinkedIn account"} reconnected through your link`, body: "Campaign actions can resume.", link: "/accounts" }, "manager");
    }
    return { ok: true as const, workspaceId, accountId: target.id as string };
  }

  // New account: one account belongs to exactly one workspace.
  let { data: existing } = await admin.from("linkedin_accounts").select("id, workspace_id, deleted_at").eq("unipile_account_id", remote.id).maybeSingle();
  if (existing && existing.workspace_id !== workspaceId && !existing.deleted_at) {
    await admin.from("unipile_auth_sessions").update({ status: "failed", error: "account_in_other_workspace" }).eq("id", session.id);
    return { ok: false as const, error: "This LinkedIn account is already connected to another workspace" };
  }
  // Same LinkedIn person signing in again (often a share link opened twice). Unipile
  // makes a new account on every "create" sign-in, so match on the LinkedIn member id.
  // The account's user_id is the same member id, so a failed profile read doesn't skip the check.
  const providerId = profile.provider_id ?? remote.user_id ?? null;
  if (!existing && providerId) {
    const { data: twin } = await admin
      .from("linkedin_accounts")
      .select("*")
      .eq("workspace_id", workspaceId)
      .eq("provider_id", providerId)
      .is("deleted_at", null)
      .neq("unipile_account_id", remote.id)
      .limit(1)
      .maybeSingle();
    if (twin) return mergeDuplicateSignIn({ session, remote, status, profile, twin: twin as LinkedInAccount });
    // Removing an account deletes it in Unipile, so a returning member signs in to a
    // new Unipile account. Bring back their removed account row (campaign and inbox
    // history) instead of starting a new one.
    const { data: removed } = await admin
      .from("linkedin_accounts")
      .select("id, workspace_id, deleted_at")
      .eq("workspace_id", workspaceId)
      .eq("provider_id", providerId)
      .not("deleted_at", "is", null)
      .order("deleted_at", { ascending: false })
      .limit(1)
      .maybeSingle();
    if (removed) existing = removed;
  }
  // Share link: count this connection against it (fails if it was revoked or used up meanwhile).
  if (session.connect_link_id) {
    const { data: consumed } = await admin.rpc("consume_account_connect_link", { p_link_id: session.connect_link_id });
    if (consumed !== true) {
      await admin.from("unipile_auth_sessions").update({ status: "failed", error: "connect_link_unavailable" }).eq("id", session.id);
      return { ok: false as const, error: "This connect link is no longer valid. Ask for a new one." };
    }
  }
  const row = {
    workspace_id: workspaceId,
    unipile_account_id: remote.id,
    status,
    is_locked: Boolean(remote.is_locked),
    products: remote.metadata?.products_connection_status ?? {},
    connected_by: session.user_id,
    deleted_at: null,
    display_name: profile.display_name ?? remote.name ?? null,
    ...profile,
  };
  let accountId: string;
  if (existing) {
    // Re-adding a previously removed account (same workspace or freed up).
    await admin.from("linkedin_accounts").update(row).eq("id", existing.id);
    accountId = existing.id as string;
  } else {
    // A new account starts with the workspace's default contact scope.
    const { data: ws } = await admin.from("workspace_settings").select("default_contact_scope").eq("workspace_id", workspaceId).maybeSingle();
    const { data, error } = await admin.from("linkedin_accounts").insert({ ...row, contact_scope: ws?.default_contact_scope ?? "all" }).select("id").single();
    if (error) {
      if (error.code === "23505") return { ok: false as const, error: "This LinkedIn account is already connected" };
      throw new Error(error.message);
    }
    accountId = data.id as string;
  }
  await finishSession(session.id, remote.id);
  const viaLink = Boolean(session.connect_link_id);
  await audit({ workspaceId, actorId: session.user_id, action: "linkedin_account.connected", entityType: "linkedin_account", entityId: accountId, ...(viaLink ? { metadata: { via: "connect_link", connect_link_id: session.connect_link_id } } : {}) });
  await recordActivity({ workspaceId, kind: "account_connected", title: `${row.display_name ?? "LinkedIn account"} connected${viaLink ? " via a share link" : ""}`, accountId });
  if (viaLink) {
    await notifyWorkspace(workspaceId, { kind: "account_connected", title: `${row.display_name ?? "A LinkedIn account"} connected through your share link`, body: "It's ready to use as a campaign sender.", link: "/accounts" }, "manager");
    await postWorkspaceJoinAlert(workspaceId, `*${row.display_name ?? "A LinkedIn account"}* connected their LinkedIn through a share link`);
  }
  return { ok: true as const, workspaceId, accountId };
}

/**
 * A new sign-in turned out to be a LinkedIn account the workspace already has.
 * The existing account row (campaigns, settings, history) always stays. It keeps
 * whichever Unipile login works: its own if that is still running, otherwise the
 * new one. The other Unipile account is deleted so nothing runs on it.
 */
export function pickDuplicateSurvivor(existingStatus: AccountStatus): "existing" | "new" {
  return existingStatus === "running" ? "existing" : "new";
}

async function mergeDuplicateSignIn(args: {
  session: { id: string; workspace_id: string; user_id: string; connect_link_id: string | null };
  remote: UnipileAccount;
  status: AccountStatus;
  profile: OwnProfile;
  twin: LinkedInAccount;
}) {
  const { session, remote, status, profile, twin } = args;
  const admin = createAdminClient();
  const workspaceId = session.workspace_id;
  const survivor = pickDuplicateSurvivor(twin.status);
  const dropped = survivor === "existing" ? remote.id : twin.unipile_account_id;

  if (survivor === "new") {
    const { error } = await admin
      .from("linkedin_accounts")
      .update({ unipile_account_id: remote.id, status, is_locked: Boolean(remote.is_locked), status_reason: null, status_changed_at: new Date().toISOString(), last_error: null, products: remote.metadata?.products_connection_status ?? {}, ...profile })
      .eq("id", twin.id);
    if (error) throw new Error(error.message);
  }
  try {
    await getUnipile().deleteAccount(dropped);
  } catch (e) {
    logger.error("hosted_auth.duplicate_delete_failed", { unipileAccountId: dropped, error: (e as Error).message });
  }
  // The callback and webhook for this attempt both carry remote.id, so record that.
  await finishSession(session.id, remote.id);
  await audit({
    workspaceId,
    actorId: session.user_id,
    action: survivor === "new" ? "linkedin_account.reconnected" : "linkedin_account.duplicate_sign_in",
    entityType: "linkedin_account",
    entityId: twin.id,
    metadata: { kept_unipile_account_id: survivor === "new" ? remote.id : twin.unipile_account_id, deleted_unipile_account_id: dropped, ...(session.connect_link_id ? { via: "connect_link", connect_link_id: session.connect_link_id } : {}) },
  });
  if (survivor === "new") {
    await recordActivity({ workspaceId, kind: "account_reconnected", title: `${twin.display_name ?? "LinkedIn account"} reconnected`, accountId: twin.id });
  }
  logger.info("hosted_auth.duplicate_sign_in", { workspaceId, accountId: twin.id, survivor });
  return { ok: true as const, workspaceId, accountId: twin.id, duplicate: true as const };
}

/**
 * Deletes an account in our Unipile application, ending its session there and
 * its billing. An account Unipile no longer has counts as deleted. Returns
 * false (and logs) on any other failure, so callers can finish their own
 * removal and tell the user to delete it in Unipile.
 */
export async function deleteUnipileAccount(unipileAccountId: string): Promise<boolean> {
  try {
    await getUnipile().deleteAccount(unipileAccountId);
    return true;
  } catch (e) {
    if (e instanceof UnipileError && e.isNotFound) return true;
    logger.error("unipile.account_delete_failed", { unipileAccountId, error: (e as Error).message });
    return false;
  }
}

async function finishSession(id: string, unipileAccountId: string) {
  await createAdminClient()
    .from("unipile_auth_sessions")
    .update({ status: "completed", unipile_account_id: unipileAccountId, completed_at: new Date().toISOString() })
    .eq("id", id);
}

type OwnProfile = Partial<{ display_name: string | null; provider_id: string; public_identifier: string | null; profile_url: string | null; avatar_url: string | null; headline: string | null; can_send_inmail: boolean }>;

async function fetchOwnProfile(unipileAccountId: string): Promise<OwnProfile> {
  try {
    const me = await getUnipile().getUserProfile(unipileAccountId, "me");
    let canInmail = false;
    try {
      const credits = await getUnipile().getInmailCredits(unipileAccountId);
      canInmail = Object.values(credits).some((n) => typeof n === "number" && n > 0);
    } catch {
      /* credits unavailable for this account type */
    }
    return {
      display_name: me.display_name ?? ([me.first_name, me.last_name].filter(Boolean).join(" ") || null),
      provider_id: me.id,
      public_identifier: me.public_identifier ?? null,
      profile_url: me.profile_url ?? (me.public_identifier ? `https://www.linkedin.com/in/${me.public_identifier}` : null),
      avatar_url: me.public_picture_url ?? null,
      headline: me.description?.slice(0, 200) ?? null,
      can_send_inmail: canInmail,
    };
  } catch (e) {
    logger.warn("account.profile_fetch_failed", { error: (e as Error).message });
    return {};
  }
}

/** Applies an account status change (webhook or sync) and its side effects. */
export async function applyAccountStatus(account: LinkedInAccount, next: AccountStatus, reason?: string | null, extra: Record<string, unknown> = {}) {
  const admin = createAdminClient();
  const changed = account.status !== next;
  await admin
    .from("linkedin_accounts")
    .update({ status: next, status_reason: reason ?? null, ...(changed ? { status_changed_at: new Date().toISOString() } : {}), ...extra })
    .eq("id", account.id);
  if (!changed) return;

  const name = account.display_name ?? "LinkedIn account";
  if (next === "disconnected" || next === "errored" || next === "removed") {
    const cancelled = await admin.rpc("engine_cancel_account_jobs", { p_account_id: account.id, p_reason: `account_${next}` });
    await notifyWorkspace(account.workspace_id, {
      kind: next === "disconnected" ? "account_disconnected" : "auth_issue",
      title: next === "disconnected" ? `${name} was disconnected` : next === "removed" ? `${name} was removed from Unipile` : `${name} has an error`,
      body: next === "disconnected" ? "Reconnect it to resume campaigns. Pending actions were paused." : `Reason: ${reason ?? "unknown"}. Pending actions were paused.`,
      link: "/accounts",
    }, "manager");
    await recordActivity({ workspaceId: account.workspace_id, kind: next === "disconnected" ? "account_disconnected" : "account_error", title: `${name} ${next}`, accountId: account.id });
    if (next === "removed") await forgetAccountConnections(account.id, admin);
    logger.info("account.status", { account: account.id, status: next, cancelled: cancelled.data });
  } else if (next === "running" && (account.status === "disconnected" || account.status === "errored")) {
    await recordActivity({ workspaceId: account.workspace_id, kind: "account_reconnected", title: `${name} is running again`, accountId: account.id });
  }
}

/** Periodic health check against Unipile (catches missed status webhooks). */
export async function refreshAccountStatus(account: LinkedInAccount) {
  try {
    const remote = await getUnipile().getAccount(account.unipile_account_id);
    await applyAccountStatus(account, mapUnipileStatus(remote), null, {
      is_locked: Boolean(remote.is_locked),
      products: remote.metadata?.products_connection_status ?? {},
    });
  } catch (e) {
    if (e instanceof UnipileError && e.isNotFound) await applyAccountStatus(account, "removed", "not found in Unipile");
    else logger.warn("account.refresh_failed", { account: account.id, error: (e as Error).message });
  }
}
