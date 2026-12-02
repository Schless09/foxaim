import "server-only";
import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";
import type { EmailAccount, LinkedInAccount } from "@/lib/db/types";
import { refreshEmailAccountStatus } from "./email-accounts";
import { refreshAccountStatus } from "./accounts";
import { backfillRelations, checkPendingInvitations, reconcileRelations } from "./connections";

/**
 * Low-frequency reconciliation (cron, hourly). Unipile v2 does not cache
 * LinkedIn data, so every read hits LinkedIn through Unipile's rate limiter:
 * relation checks are spaced out to every ~3-5h per account, with jitter.
 */
export async function runPeriodicSync() {
  const admin = createAdminClient();
  const { data: accounts } = await admin.from("linkedin_accounts").select("*").is("deleted_at", null).neq("status", "removed");
  const summary = { accounts: 0, mailboxes: 0, newConnections: 0, profileChecks: 0, backfilledRelations: 0 };
  for (const a of (accounts ?? []) as LinkedInAccount[]) {
    summary.accounts++;
    await refreshAccountStatus(a);
    const { data: fresh } = await admin.from("linkedin_accounts").select("*").eq("id", a.id).single();
    const acc = fresh as LinkedInAccount;
    if (acc.status !== "running" || acc.is_locked) continue;
    const { data: ws } = await admin.from("workspace_settings").select("test_mode").eq("workspace_id", acc.workspace_id).single();
    if (ws?.test_mode) continue; // test mode never reads from LinkedIn
    const last = acc.last_relations_sync_at ? Date.parse(acc.last_relations_sync_at) : 0;
    const spacing = (3 + Math.random() * 2) * 3600_000;
    if (Date.now() - last >= spacing) {
      try {
        const r = await reconcileRelations(acc);
        summary.newConnections += r.newCount;
        const p = await checkPendingInvitations(acc);
        summary.profileChecks += p.found;
      } catch (e) {
        logger.warn("sync.account_failed", { account: acc.id, error: (e as Error).message });
        continue;
      }
    }
    // One-time full connection import (resumable), so leads can be matched
    // against every teammate's network. Runs every tick until finished.
    const { data: latest } = await admin.from("linkedin_accounts").select("*").eq("id", acc.id).single();
    const cur = latest as LinkedInAccount | null;
    if (cur && cur.relations_bootstrapped && !cur.relations_backfilled_at) {
      try {
        const b = await backfillRelations(cur);
        summary.backfilledRelations += b.added;
      } catch (e) {
        logger.warn("sync.backfill_failed", { account: acc.id, error: (e as Error).message });
      }
    }
  }
  const { data: mailboxes } = await admin.from("email_accounts").select("*").is("deleted_at", null).neq("status", "removed");
  for (const m of (mailboxes ?? []) as EmailAccount[]) {
    summary.mailboxes++;
    await refreshEmailAccountStatus(m);
  }
  await cleanup();
  logger.info("sync.periodic", summary);
  return summary;
}

/** Retention: webhook payloads, expired auth sessions, old read notifications. */
async function cleanup() {
  const admin = createAdminClient();
  const { data: settings } = await admin.from("workspace_settings").select("workspace_id, webhook_retention_days");
  for (const s of settings ?? []) {
    const cutoff = new Date(Date.now() - (s.webhook_retention_days as number) * 86400_000).toISOString();
    await admin.from("webhook_events").delete().eq("workspace_id", s.workspace_id).lt("received_at", cutoff).in("status", ["processed", "ignored", "dead"]);
  }
  await admin.from("webhook_events").delete().is("workspace_id", null).lt("received_at", new Date(Date.now() - 3 * 86400_000).toISOString());
  await admin.from("unipile_auth_sessions").delete().lt("expires_at", new Date(Date.now() - 86400_000).toISOString());
  await admin.from("notifications").delete().not("read_at", "is", null).lt("created_at", new Date(Date.now() - 60 * 86400_000).toISOString());
}
