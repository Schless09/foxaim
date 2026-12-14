"use server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { action, check, UserFacingError } from "@/lib/actions";
import { requireWorkspace } from "@/lib/auth/context";
import { createAdminClient } from "@/lib/supabase/admin";
import { deleteUnipileAccount, startHostedAuth } from "@/lib/sync/accounts";
import { forgetAccountConnections } from "@/lib/sync/connections";
import { refreshPendingInvites } from "@/lib/sync/pending-invites";
import { enforceRateLimit } from "@/lib/rate-limit";
import { audit, recordActivity } from "@/lib/audit";
import { isValidTimeZone } from "@/lib/engine/window";
import type { LinkedInAccount } from "@/lib/db/types";
import { nextWarmupUntil } from "@/lib/engine/warmup";
import { MIN_AUTO_WITHDRAW_DAYS } from "@/lib/accounts/pending-invites";
import { holdEmailJobs } from "@/lib/campaigns/email-hold";
import { CONNECT_LINK_EXPIRY_DAYS, createConnectLink, createReconnectLink, RECONNECT_LINK_EXPIRY_DAYS, revokeConnectLink } from "@/lib/accounts/connect-links";

async function loadAccount(accountId: string, min: "manager" | "admin") {
  const ctx = await requireWorkspace(min);
  const { data } = await ctx.supabase.from("linkedin_accounts").select("*").eq("id", accountId).eq("workspace_id", ctx.workspace.id).is("deleted_at", null).maybeSingle();
  if (!data) throw new UserFacingError("Account not found");
  return { ...ctx, account: data };
}

export const connectAccount = action(z.object({}), async () => {
  const { workspace, user } = await requireWorkspace("manager");
  await enforceRateLimit(`hosted-auth:${user.id}`, 10, 3600);
  const link = await startHostedAuth({ workspaceId: workspace.id, userId: user.id });
  return { link };
});

export const reconnectAccount = action(z.object({ accountId: z.string().uuid() }), async ({ accountId }) => {
  const { workspace, user } = await loadAccount(accountId, "manager");
  await enforceRateLimit(`hosted-auth:${user.id}`, 10, 3600);
  const link = await startHostedAuth({ workspaceId: workspace.id, userId: user.id, reconnectAccountId: accountId });
  return { link };
});

/** A link to send the account's owner so they can reconnect it themselves (no login needed). */
export const createAccountReconnectLink = action(z.object({ accountId: z.string().uuid() }), async ({ accountId }) => {
  const { workspace, user, account } = await loadAccount(accountId, "manager");
  await enforceRateLimit(`connect-link:${user.id}`, 20, 3600);
  const link = await createReconnectLink({ workspaceId: workspace.id, userId: user.id, accountId, label: account.display_name ? `Reconnect ${account.display_name}` : "Reconnect" });
  await audit({ workspaceId: workspace.id, actorId: user.id, action: "connect_link.created", entityType: "connect_link", entityId: link.id, metadata: { kind: "reconnect", account_id: accountId, expires_in_days: RECONNECT_LINK_EXPIRY_DAYS } });
  return { url: link.url, expiresInDays: RECONNECT_LINK_EXPIRY_DAYS };
});

export const createAccountConnectLink = action(
  z.object({
    label: z.string().trim().max(80).optional(),
    expiresInDays: z.union(CONNECT_LINK_EXPIRY_DAYS.map((d) => z.literal(d)) as unknown as [z.ZodLiteral<1>, z.ZodLiteral<7>, z.ZodLiteral<30>]),
    singleUse: z.boolean(),
  }),
  async ({ label, expiresInDays, singleUse }) => {
    const { workspace, user } = await requireWorkspace("manager");
    await enforceRateLimit(`connect-link:${user.id}`, 20, 3600);
    const link = await createConnectLink({ workspaceId: workspace.id, userId: user.id, label, expiresInDays, singleUse });
    await audit({ workspaceId: workspace.id, actorId: user.id, action: "connect_link.created", entityType: "connect_link", entityId: link.id, metadata: { label: label || null, expires_in_days: expiresInDays, single_use: singleUse } });
    revalidatePath("/accounts");
    return { url: link.url };
  },
);

export const revokeAccountConnectLink = action(z.object({ linkId: z.string().uuid() }), async ({ linkId }) => {
  const { workspace, user } = await requireWorkspace("manager");
  const done = await revokeConnectLink({ workspaceId: workspace.id, linkId, userId: user.id });
  if (!done) throw new UserFacingError("Link not found or already turned off");
  await audit({ workspaceId: workspace.id, actorId: user.id, action: "connect_link.revoked", entityType: "connect_link", entityId: linkId });
  revalidatePath("/accounts");
  return { ok: true };
});

export const setAccountPaused = action(z.object({ accountId: z.string().uuid(), paused: z.boolean() }), async ({ accountId, paused }) => {
  const { supabase, workspace, user, account } = await loadAccount(accountId, "manager");
  check(
    await supabase
      .from("linkedin_accounts")
      .update(paused ? { is_paused: true, paused_reason: "Paused manually", paused_at: new Date().toISOString() } : { is_paused: false, paused_reason: null, paused_at: null, next_action_at: null })
      .eq("id", accountId),
  );
  if (paused) await createAdminClient().rpc("engine_cancel_account_jobs", { p_account_id: accountId, p_reason: "account_paused" });
  await audit({ workspaceId: workspace.id, actorId: user.id, action: paused ? "linkedin_account.paused" : "linkedin_account.resumed", entityType: "linkedin_account", entityId: accountId });
  await recordActivity({ workspaceId: workspace.id, kind: paused ? "account_paused" : "account_resumed", title: `${account.display_name ?? "Account"} ${paused ? "paused" : "resumed"}`, accountId });
  revalidatePath("/accounts");
  return { ok: true };
});

/**
 * Primary ("alpha") sender: when several teammates are already connected to a
 * lead, this account is the one that messages them (if it can send).
 * Managers can set it; workspace_settings is admin-only under RLS, so the
 * write goes through the service role after the role check, scoped to the workspace.
 */
export const setPrimarySender = action(z.object({ accountId: z.string().uuid().nullable() }), async ({ accountId }) => {
  const { workspace, user } = accountId ? await loadAccount(accountId, "manager") : await requireWorkspace("manager");
  check(await createAdminClient().from("workspace_settings").update({ primary_sender_account_id: accountId }).eq("workspace_id", workspace.id));
  await audit({ workspaceId: workspace.id, actorId: user.id, action: "workspace.primary_sender_set", entityType: "linkedin_account", entityId: accountId ?? undefined });
  revalidatePath("/accounts");
  return { ok: true };
});

/** Whether this account records everyone it connects with or messages, or only campaign and network-list contacts. */
export const setAccountContactScope = action(z.object({ accountId: z.string().uuid(), scope: z.enum(["all", "campaign_and_list"]) }), async ({ accountId, scope }) => {
  const { workspace, user } = await loadAccount(accountId, "manager");
  check(await createAdminClient().from("linkedin_accounts").update({ contact_scope: scope }).eq("id", accountId).eq("workspace_id", workspace.id));
  await audit({ workspaceId: workspace.id, actorId: user.id, action: "linkedin_account.contact_scope_updated", entityType: "linkedin_account", entityId: accountId, metadata: { scope } });
  revalidatePath("/accounts");
  return { ok: true };
});

const time = z.string().regex(/^\d{2}:\d{2}(:\d{2})?$/, "Use HH:MM");
export const updateAccountSettings = action(
  z
    .object({
      accountId: z.string().uuid(),
      daily_invite_limit: z.number().int().min(0).max(100),
      daily_message_limit: z.number().int().min(0).max(150),
      daily_inmail_limit: z.number().int().min(0).max(50),
      daily_profile_visit_limit: z.number().int().min(0).max(100),
      daily_action_limit: z.number().int().min(0).max(250),
      /** New connection requests wait while this many invitations are pending. 0: no cap. Left out: unchanged. */
      max_pending_invites: z.number().int().min(0).max(1000).optional(),
      /** Withdraw pending invitations older than this many days. 0: off. Left out: unchanged. */
      auto_withdraw_after_days: z
        .number()
        .int()
        .refine((d) => d === 0 || (d >= MIN_AUTO_WITHDRAW_DAYS && d <= 180), `0 (off) or ${MIN_AUTO_WITHDRAW_DAYS} to 180 days`)
        .optional(),
      daily_withdraw_limit: z.number().int().min(1).max(100).optional(),
      timezone: z.string().refine(isValidTimeZone, "Unknown timezone"),
      working_days: z.array(z.number().int().min(1).max(7)).min(1, "Pick at least one day"),
      window_start: time,
      window_end: time,
      min_interval_seconds: z.number().int().min(60, "At least 60 seconds").max(7200),
      max_interval_seconds: z.number().int().min(60).max(14400),
      cooldown_after_actions: z.number().int().min(0).max(100),
      cooldown_minutes: z.number().int().min(0).max(600),
      /** Two-week warm-up for a new account: fewer connection requests a day. Left out: unchanged. */
      warmup: z.boolean().optional(),
    })
    .refine((v) => v.max_interval_seconds >= v.min_interval_seconds, { message: "Max interval must be ≥ min interval", path: ["max_interval_seconds"] })
    .refine((v) => v.window_end > v.window_start, { message: "End must be after start", path: ["window_end"] }),
  async ({ accountId, warmup, ...rest }) => {
    const { supabase, workspace, user } = await loadAccount(accountId, "manager");
    let settings: typeof rest & { warmup_until?: string | null } = rest;
    if (warmup !== undefined) {
      const { data: current } = await supabase.from("account_settings").select("warmup_until").eq("account_id", accountId).eq("workspace_id", workspace.id).single();
      settings = { ...rest, warmup_until: nextWarmupUntil((current?.warmup_until as string | null) ?? null, warmup) };
    }
    check(await supabase.from("account_settings").update(settings).eq("account_id", accountId).eq("workspace_id", workspace.id));
    await audit({ workspaceId: workspace.id, actorId: user.id, action: "linkedin_account.settings_updated", entityType: "linkedin_account", entityId: accountId, metadata: settings });
    revalidatePath("/accounts");
    return { ok: true };
  },
);

/** Reads the account's pending invitations from LinkedIn now, instead of waiting for the next sync. */
export const refreshAccountPendingInvites = action(z.object({ accountId: z.string().uuid() }), async ({ accountId }) => {
  const { workspace, account } = await loadAccount(accountId, "manager");
  if (account.status !== "running" || account.is_locked) throw new UserFacingError("Reconnect this account first");
  const { data: ws } = await createAdminClient().from("workspace_settings").select("test_mode").eq("workspace_id", workspace.id).maybeSingle();
  if (ws?.test_mode) throw new UserFacingError("Test mode is on: nothing is read from LinkedIn");
  // Each check lists every pending invitation on LinkedIn: a few per hour at most.
  await enforceRateLimit(`pending-invites:${accountId}`, 3, 3600);
  const summary = await refreshPendingInvites(account as LinkedInAccount);
  revalidatePath("/accounts");
  return { ok: true, ...summary };
});

/** Removes the account from this workspace and deletes it in Unipile. Pending activity stops immediately. */
export const disconnectAccount = action(z.object({ accountId: z.string().uuid() }), async ({ accountId }) => {
  const { workspace, user, account } = await loadAccount(accountId, "admin");
  const admin = createAdminClient();
  await admin.from("linkedin_accounts").update({ deleted_at: new Date().toISOString(), status: "removed", is_paused: true }).eq("id", accountId).eq("workspace_id", workspace.id);
  await admin.rpc("engine_cancel_account_jobs", { p_account_id: accountId, p_reason: "account_removed" });
  await forgetAccountConnections(accountId, admin);
  const unipileDeleted = await deleteUnipileAccount(account.unipile_account_id as string);
  await audit({ workspaceId: workspace.id, actorId: user.id, action: "linkedin_account.removed", entityType: "linkedin_account", entityId: accountId, metadata: { unipile_account_id: account.unipile_account_id, unipile_deleted: unipileDeleted } });
  await recordActivity({ workspaceId: workspace.id, kind: "account_disconnected", title: `${account.display_name ?? "Account"} removed`, accountId });
  revalidatePath("/accounts");
  return { ok: true, unipileDeleted };
});

// ----------------------------------------------------------------------------- email accounts

async function loadEmailAccount(emailAccountId: string, min: "manager" | "admin") {
  const ctx = await requireWorkspace(min);
  const { data } = await ctx.supabase.from("email_accounts").select("*").eq("id", emailAccountId).eq("workspace_id", ctx.workspace.id).is("deleted_at", null).maybeSingle();
  if (!data) throw new UserFacingError("Email account not found");
  return { ...ctx, emailAccount: data };
}

/** Hosted Auth for a Google, Outlook or IMAP mailbox (used by campaign email steps). */
export const connectEmailAccount = action(z.object({}), async () => {
  const { workspace, user } = await requireWorkspace("manager");
  await enforceRateLimit(`hosted-auth:${user.id}`, 10, 3600);
  const link = await startHostedAuth({ workspaceId: workspace.id, userId: user.id, channel: "email" });
  return { link };
});

export const reconnectEmailAccount = action(z.object({ emailAccountId: z.string().uuid() }), async ({ emailAccountId }) => {
  const { workspace, user } = await loadEmailAccount(emailAccountId, "manager");
  await enforceRateLimit(`hosted-auth:${user.id}`, 10, 3600);
  const link = await startHostedAuth({ workspaceId: workspace.id, userId: user.id, channel: "email", reconnectAccountId: emailAccountId });
  return { link };
});

export const setEmailAccountPaused = action(z.object({ emailAccountId: z.string().uuid(), paused: z.boolean() }), async ({ emailAccountId, paused }) => {
  const { supabase, workspace, user } = await loadEmailAccount(emailAccountId, "manager");
  // Pending email jobs are held by the email safety gate while the mailbox is paused.
  check(
    await supabase
      .from("email_accounts")
      .update(paused ? { is_paused: true, paused_reason: "Paused manually", paused_at: new Date().toISOString() } : { is_paused: false, paused_reason: null, paused_at: null, next_action_at: null })
      .eq("id", emailAccountId),
  );
  await audit({ workspaceId: workspace.id, actorId: user.id, action: paused ? "email_account.paused" : "email_account.resumed", entityType: "email_account", entityId: emailAccountId });
  revalidatePath("/accounts");
  return { ok: true };
});

export const updateEmailAccountSettings = action(
  z
    .object({
      emailAccountId: z.string().uuid(),
      daily_email_limit: z.number().int().min(0).max(500),
      min_interval_seconds: z.number().int().min(30, "At least 30 seconds").max(7200),
      max_interval_seconds: z.number().int().min(30).max(14400),
      timezone: z.string().refine(isValidTimeZone, "Unknown timezone"),
    })
    .refine((v) => v.max_interval_seconds >= v.min_interval_seconds, { message: "Max interval must be ≥ min interval", path: ["max_interval_seconds"] }),
  async ({ emailAccountId, ...settings }) => {
    const { supabase, workspace, user } = await loadEmailAccount(emailAccountId, "manager");
    check(await supabase.from("email_accounts").update(settings).eq("id", emailAccountId).eq("workspace_id", workspace.id));
    await audit({ workspaceId: workspace.id, actorId: user.id, action: "email_account.settings_updated", entityType: "email_account", entityId: emailAccountId, metadata: settings });
    revalidatePath("/accounts");
    return { ok: true };
  },
);

/** Detaches the mailbox and deletes it in Unipile: campaigns stop using it and their pending emails are put on hold. */
export const removeEmailAccount = action(z.object({ emailAccountId: z.string().uuid() }), async ({ emailAccountId }) => {
  const { workspace, user, emailAccount } = await loadEmailAccount(emailAccountId, "admin");
  const admin = createAdminClient();
  await admin.from("email_accounts").update({ deleted_at: new Date().toISOString(), status: "removed", is_paused: true }).eq("id", emailAccountId).eq("workspace_id", workspace.id);
  await admin.from("campaigns").update({ email_account_id: null }).eq("workspace_id", workspace.id).eq("email_account_id", emailAccountId);
  await holdEmailJobs(workspace.id, emailAccountId);
  const unipileDeleted = await deleteUnipileAccount(emailAccount.unipile_account_id as string);
  await audit({ workspaceId: workspace.id, actorId: user.id, action: "email_account.removed", entityType: "email_account", entityId: emailAccountId, metadata: { unipile_account_id: emailAccount.unipile_account_id, unipile_deleted: unipileDeleted } });
  await recordActivity({ workspaceId: workspace.id, kind: "account_disconnected", title: `${emailAccount.email_address ?? "Email account"} removed` });
  revalidatePath("/accounts");
  return { ok: true, unipileDeleted };
});
