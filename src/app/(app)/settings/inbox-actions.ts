"use server";
import { revalidatePath } from "next/cache";
import { z } from "zod";
import { action, check, UserFacingError } from "@/lib/actions";
import { requireWorkspace } from "@/lib/auth/context";
import { createAdminClient } from "@/lib/supabase/admin";
import { audit } from "@/lib/audit";
import { isOperator, keyEnvNames } from "@/lib/operators";
import { disconnectDover } from "@/lib/dover/oauth";
import { ASHBY_KEY_ENV_RE } from "@/lib/ashby/client";
import { INSTANTLY_KEY_ENV_RE, currentOrgId, instantlyKeyEnvs, listMailboxes } from "@/lib/instantly/client";
import { normalizeEmail } from "@/lib/email/address";

const keyName = (re: RegExp, label: string) =>
  z
    .string()
    .nullable()
    .refine((v) => v === null || (re.test(v) && keyEnvNames(re).includes(v)), `That ${label} key isn't configured`);

/** Where reply alerts go, who's CC'd on email replies, and the ATS keys replies are logged with. */
export const updateInboxSettings = action(
  z.object({
    slack_channel: z.string().trim().max(80).nullable(),
    reply_cc: z.string().trim().max(500).nullable(),
    ashby_key_env: keyName(ASHBY_KEY_ENV_RE, "Ashby"),
  }),
  async (input) => {
    const { workspace, user } = await requireWorkspace("admin");
    const cc = (input.reply_cc ?? "")
      .split(/[,;\s]+/)
      .filter(Boolean)
      .map((e) => normalizeEmail(e));
    if (cc.some((e) => !e)) throw new UserFacingError("One of the CC addresses isn't a valid email");
    const channel = input.slack_channel?.replace(/^#/, "").trim() || null;
    if (channel && !/^[a-z0-9][a-z0-9_-]{0,79}$/i.test(channel)) throw new UserFacingError("Use a Slack channel name like unibox or a channel id");
    const patch = { slack_channel: channel, reply_cc: cc.length ? cc.join(", ") : null, ashby_key_env: input.ashby_key_env };
    check(await createAdminClient().from("workspace_settings").update(patch).eq("workspace_id", workspace.id));
    await audit({ workspaceId: workspace.id, actorId: user.id, action: "workspace.inbox_settings_updated", metadata: patch });
    revalidatePath("/settings");
    return { ok: true };
  },
);

async function requireOperator() {
  const ctx = await requireWorkspace("admin");
  if (!isOperator(ctx.user.email)) throw new UserFacingError("Only platform operators can route Instantly mailboxes");
  return ctx;
}

const keyEnv = z.string().refine((v) => INSTANTLY_KEY_ENV_RE.test(v) && instantlyKeyEnvs().includes(v), "That Instantly key isn't configured");

export type InstantlyMailboxes = { keyEnv: string; orgId: string; mailboxes: { email: string; workspace: string | null }[]; catchAll: string | null };

/** The key's mailboxes and which workspace each is routed to (operators only). */
export const loadInstantlyMailboxes = action(z.object({ keyEnv }), async ({ keyEnv }): Promise<InstantlyMailboxes> => {
  await requireOperator();
  let orgId: string;
  let mailboxes: string[];
  try {
    orgId = await currentOrgId(keyEnv);
    mailboxes = await listMailboxes(keyEnv);
  } catch (e) {
    throw new UserFacingError(`Instantly: ${(e as Error).message.slice(0, 200)}`);
  }
  const admin = createAdminClient();
  const { data: routes } = await admin.from("instantly_routes").select("mailbox, workspaces(name)").eq("org_id", orgId);
  const name = (r: { workspaces: unknown }) => (r.workspaces as { name: string } | null)?.name ?? "another workspace";
  const byMailbox = new Map((routes ?? []).filter((r) => r.mailbox).map((r) => [r.mailbox as string, name(r)]));
  const catchAll = (routes ?? []).find((r) => !r.mailbox);
  return { keyEnv, orgId, mailboxes: mailboxes.map((m) => ({ email: m, workspace: byMailbox.get(m) ?? null })), catchAll: catchAll ? name(catchAll) : null };
});

/** Routes mailboxes (or, with none, every other mailbox) of an Instantly key to this workspace. */
export const routeInstantlyMailboxes = action(z.object({ keyEnv, mailboxes: z.array(z.string().email()).max(200), catchAll: z.boolean() }), async ({ keyEnv, mailboxes, catchAll }) => {
  const { workspace, user } = await requireOperator();
  const orgId = await currentOrgId(keyEnv).catch((e: Error) => {
    throw new UserFacingError(`Instantly: ${e.message.slice(0, 200)}`);
  });
  const admin = createAdminClient();
  if (catchAll) {
    const { data: existing } = await admin.from("instantly_routes").select("workspace_id").eq("org_id", orgId).is("mailbox", null).maybeSingle();
    if (existing && existing.workspace_id !== workspace.id) throw new UserFacingError("Another workspace already takes every other mailbox of this Instantly workspace. Remove that route first.");
    if (!existing) check(await admin.from("instantly_routes").insert({ workspace_id: workspace.id, key_env: keyEnv, org_id: orgId, mailbox: null }));
  }
  for (const m of mailboxes.map((x) => x.trim().toLowerCase())) {
    const { data: existing } = await admin.from("instantly_routes").select("workspace_id").eq("org_id", orgId).eq("mailbox", m).maybeSingle();
    if (existing && existing.workspace_id !== workspace.id) throw new UserFacingError(`${m} is already routed to another workspace. Remove that route first.`);
    if (!existing) check(await admin.from("instantly_routes").insert({ workspace_id: workspace.id, key_env: keyEnv, org_id: orgId, mailbox: m }));
  }
  await audit({ workspaceId: workspace.id, actorId: user.id, action: "instantly.routes_added", metadata: { keyEnv, orgId, mailboxes, catchAll } });
  revalidatePath("/settings");
  return { ok: true };
});

export const removeInstantlyRoute = action(z.object({ id: z.string().uuid() }), async ({ id }) => {
  const { workspace, user } = await requireOperator();
  const admin = createAdminClient();
  const { data: r } = await admin.from("instantly_routes").select("id, mailbox, org_id").eq("id", id).eq("workspace_id", workspace.id).maybeSingle();
  if (!r) throw new UserFacingError("Route not found");
  check(await admin.from("instantly_routes").delete().eq("id", id));
  await audit({ workspaceId: workspace.id, actorId: user.id, action: "instantly.route_removed", metadata: { mailbox: r.mailbox, orgId: r.org_id } });
  revalidatePath("/settings");
  return { ok: true };
});

export const disconnectDoverAction = action(z.object({}), async () => {
  const { workspace, user } = await requireWorkspace("admin");
  await disconnectDover(workspace.id);
  await audit({ workspaceId: workspace.id, actorId: user.id, action: "dover.disconnected" });
  revalidatePath("/settings");
  return { ok: true };
});
