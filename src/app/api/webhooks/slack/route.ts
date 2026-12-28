import { NextResponse, after } from "next/server";
import { revalidatePath } from "next/cache";
import { env } from "@/lib/env";
import { logger } from "@/lib/logger";
import { audit } from "@/lib/audit";
import { createAdminClient } from "@/lib/supabase/admin";
import { hasRole, type WorkspaceRole } from "@/lib/db/types";
import { verifySlackSignature } from "@/lib/slack-signature";
import { respondToSlack, slackUserEmail } from "@/lib/slack";
import { decideHandoff, sendToSuggestedRoute } from "@/lib/handoffs";
import { decidedSlackBlocks, HANDOFF_APPROVE, HANDOFF_DISMISS, HANDOFF_ROUTE, handoffDecidedNote } from "@/lib/handoffs/shared";
import { INBOX_ACTIONS, INBOX_EDIT_CALLBACK, inboxActionBase, parseActionValue, parseEditSubmission } from "@/lib/inbox/slack-blocks";
import { handleInboxAction, openEditModal, saveEditedDraft } from "@/lib/inbox/slack-actions";
import { refreshReplyAlert } from "@/lib/inbox/slack-alert";
import { SCORECARD_PREFIX, type SlackView } from "@/lib/scorecards/blocks";
import { handleScorecardClick, handleScorecardSubmit } from "@/lib/scorecards/flow";

/** Writing a scorecard runs after the response and can take a few minutes. */
export const maxDuration = 300;

type SlackAction = { action_id?: string; value?: string };
type BlockActions = {
  type: string;
  user?: { id?: string };
  trigger_id?: string;
  channel?: { id?: string };
  container?: { channel_id?: string; message_ts?: string };
  view?: SlackView;
  actions?: SlackAction[];
  response_url?: string;
  message?: { text?: string; blocks?: unknown[] };
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Slack interactivity: the Approve / Dismiss buttons on hand-off messages,
 * the reply alert's buttons and edit modal (lib/inbox/slack-actions.ts), and
 * post-call scorecards (lib/scorecards/flow.ts).
 * Slack needs an answer within 3 seconds, so the request is verified and
 * acknowledged, and the decision (which may call Aimfox) runs after the
 * response; the outcome replaces the message's buttons.
 *
 * Only a person whose Slack email belongs to a member of the hand-off's
 * workspace can decide, and it's recorded as their decision.
 */
export async function POST(request: Request) {
  const raw = await request.text();
  if (raw.length > 256_000) return NextResponse.json({ error: "payload too large" }, { status: 413 });
  const secret = env().SLACK_SIGNING_SECRET;
  if (!secret) {
    logger.error("slack.interactions.no_signing_secret");
    return NextResponse.json({ error: "not configured" }, { status: 503 });
  }
  const v = verifySlackSignature({ rawBody: raw, timestamp: request.headers.get("x-slack-request-timestamp"), signature: request.headers.get("x-slack-signature"), secret });
  if (!v.ok) {
    logger.warn("slack.interactions.rejected", { reason: v.reason });
    return NextResponse.json({ error: "invalid signature" }, { status: 401 });
  }

  let payload: BlockActions;
  try {
    payload = JSON.parse(new URLSearchParams(raw).get("payload") ?? "");
  } catch {
    return NextResponse.json({ error: "invalid payload" }, { status: 400 });
  }
  // The reply alert's edit modal was submitted: save the draft (errors show in the modal).
  if (payload.type === "view_submission" && payload.view?.callback_id === INBOX_EDIT_CALLBACK) {
    const sub = parseEditSubmission(payload.view);
    if (!sub || !payload.user?.id) return NextResponse.json({ response_action: "errors", errors: { body: "Something went wrong. Close this and try again." } });
    const err = await saveEditedDraft({ slackUserId: payload.user.id, conversationId: sub.conversationId, body: sub.body, subject: sub.subject });
    if (err) return NextResponse.json({ response_action: "errors", errors: { body: err } });
    after(() => refreshReplyAlert(sub.conversationId).catch((e) => logger.warn("slack.inbox_refresh_failed", { error: (e as Error).message })));
    return new Response(null, { status: 200 });
  }

  const later = (work: () => Promise<void>) => after(() => work().catch((e) => logger.error("slack.scorecard_failed", { error: (e as Error).message })));
  if (payload.type === "view_submission" && payload.view?.callback_id?.startsWith(SCORECARD_PREFIX)) {
    const r = await handleScorecardSubmit(payload.view, payload.user?.id ?? "");
    if ("errors" in r) return NextResponse.json({ response_action: "errors", errors: r.errors });
    later(r.work);
    return new Response(null, { status: 200 });
  }

  const act = payload.type === "block_actions" ? payload.actions?.[0] : undefined;
  if (act?.action_id?.startsWith(SCORECARD_PREFIX)) {
    const work = await handleScorecardClick({ actionId: act.action_id, value: act.value, slackUserId: payload.user?.id ?? "", triggerId: payload.trigger_id, responseUrl: payload.response_url });
    if (work) later(work);
    return new Response(null, { status: 200 });
  }

  // The reply alert's buttons.
  const inboxAction = act?.action_id?.startsWith("inbox_") ? inboxActionBase(act.action_id) : null;
  if (inboxAction && inboxAction !== INBOX_ACTIONS.open) {
    const target = parseActionValue(act!.value);
    if (!target || !payload.user?.id) return new Response(null, { status: 200 });
    if (inboxAction === INBOX_ACTIONS.edit) {
      const channelId = payload.container?.channel_id ?? payload.channel?.id ?? "";
      const ts = payload.container?.message_ts ?? "";
      if (payload.trigger_id) {
        const r = await openEditModal({ triggerId: payload.trigger_id, conversationId: target.conversationId, channelId, ts });
        if (!r.ok && payload.response_url) after(() => respondToSlack(payload.response_url!, { response_type: "ephemeral", replace_original: false, text: `Couldn't open the editor (${r.error}). Use “Open in Unibox” instead.` }));
      }
      return new Response(null, { status: 200 });
    }
    if (!payload.response_url) return new Response(null, { status: 200 });
    after(() =>
      handleInboxAction({ actionId: inboxAction, conversationId: target.conversationId, extra: target.extra, slackUserId: payload.user!.id!, responseUrl: payload.response_url! }).catch((e) =>
        logger.error("slack.inbox_action_failed", { error: (e as Error).message }),
      ),
    );
    return new Response(null, { status: 200 });
  }
  const decision = act?.action_id === HANDOFF_APPROVE ? "approve" : act?.action_id === HANDOFF_DISMISS ? "dismiss" : act?.action_id === HANDOFF_ROUTE ? "route" : null;
  // Link buttons ("Review in app", "Open in Unibox") also report clicks: nothing to do.
  if (!decision || !act?.value || !UUID.test(act.value) || !payload.user?.id || !payload.response_url) return new Response(null, { status: 200 });

  after(() => handle(payload, act.value!, decision).catch((e) => logger.error("slack.interactions.failed", { error: (e as Error).message })));
  return new Response(null, { status: 200 });
}

async function handle(payload: BlockActions, handoffId: string, decision: "approve" | "dismiss" | "route") {
  const responseUrl = payload.response_url!;
  const tell = (text: string) => respondToSlack(responseUrl, { response_type: "ephemeral", replace_original: false, text });
  const admin = createAdminClient();

  const { data: h } = await admin.from("handoffs").select("id, workspace_id, campaign_prospect_id, status").eq("id", handoffId).maybeSingle();
  if (!h) return tell("This hand-off no longer exists.");

  const who = await slackUserEmail(payload.user!.id!);
  if (!who.email) return tell(`Couldn't confirm who you are in Recruitcha GTM (${who.error ?? "no email"}). Use “Review in app” instead.`);
  const { data: profile } = await admin.from("profiles").select("id, full_name, email").ilike("email", who.email).maybeSingle();
  const { data: member } = profile
    ? await admin.from("workspace_members").select("role").eq("workspace_id", h.workspace_id).eq("user_id", profile.id).maybeSingle()
    : { data: null };
  if (!profile || !hasRole(member?.role as WorkspaceRole | undefined, "member")) {
    return tell(`Only members of this Recruitcha GTM workspace can decide hand-offs, and ${who.email} isn't one.`);
  }

  const name = (profile.full_name as string | null) || (profile.email as string);
  if (decision === "route") {
    if (h.status === "sent" || h.status === "dismissed") return tell("This hand-off was already decided.");
    // Audited per hand-off inside; the step's own hand-off is closed and this message updated there too.
    const rr = await sendToSuggestedRoute({ workspaceId: h.workspace_id as string, userId: profile.id as string, campaignProspectId: h.campaign_prospect_id as string });
    revalidatePath("/handoffs");
    revalidatePath("/", "layout");
    if (!rr.sent.length) return tell(`Hand-off failed: ${rr.errors.join("; ") || "nothing was sent"}. You can try again.`);
    const note = handoffDecidedNote({ status: "sent", by: name, note: `sent to ${rr.sent.join(" + ")}` });
    await respondToSlack(responseUrl, { replace_original: true, text: payload.message?.text ?? "Hand-off", blocks: decidedSlackBlocks(payload.message?.blocks, note) });
    if (rr.errors.length) await tell(`Some of the route failed: ${rr.errors.join("; ")}`);
    return;
  }

  const r = await decideHandoff(handoffId, h.workspace_id as string, profile.id as string, decision);
  await audit({
    workspaceId: h.workspace_id as string,
    actorId: profile.id as string,
    action: !r.ok ? "handoff.failed" : r.status === "sent" ? "handoff.sent" : r.status === "dismissed" ? "handoff.dismissed" : "handoff.skipped",
    entityType: "handoff",
    entityId: handoffId,
    metadata: { via: "slack", ...(r.ok ? { note: r.note } : { error: r.error }) },
  });
  revalidatePath("/handoffs");
  revalidatePath("/", "layout"); // the sidebar's hand-off count and the notification bell

  if (!r.ok) return tell(`Hand-off failed: ${r.error}. You can try again.`);
  const note = handoffDecidedNote({ status: r.status, by: name, note: r.note });
  await respondToSlack(responseUrl, { replace_original: true, text: payload.message?.text ?? "Hand-off", blocks: decidedSlackBlocks(payload.message?.blocks, note) });
}
