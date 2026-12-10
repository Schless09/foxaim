/**
 * The Slack message for a conversation that needs a reply (pure, tested).
 * One message per conversation, updated in place as it's drafted, sent or
 * acknowledged. Button values carry only ids; the handler reloads everything.
 */

export const INBOX_ACTIONS = {
  ai: "inbox_ai",
  template: "inbox_template",
  softReject: "inbox_soft_reject",
  edit: "inbox_edit",
  send: "inbox_send",
  acknowledge: "inbox_acknowledge",
  open: "inbox_open",
  handoff: "inbox_handoff",
} as const;
export const INBOX_EDIT_CALLBACK = "inbox_edit_submit";

/**
 * Slack rejects a message (invalid_blocks) when two buttons share an action_id,
 * so each quick-reply button gets a numbered one ("inbox_template:1"). This
 * gives back the action it stands for.
 */
export function inboxActionBase(actionId: string): string {
  return actionId.split(":")[0];
}

export type AlertView = {
  conversationId: string;
  channel: "linkedin" | "instantly";
  leadName: string;
  /** The lead's LinkedIn profile, so their name links to it (like the hand-off alerts). */
  profileUrl?: string | null;
  leadDetail: string | null;
  /** The LinkedIn account or mailbox they wrote to. */
  sender: string | null;
  campaignName: string | null;
  intentLabel: string | null;
  summary: string | null;
  latestReply: string;
  /** `stamp` (when the draft last changed) rides on Send, so a stale button never sends a newer draft. */
  draft: { body: string; subject: string | null; label: string; stamp?: string | null } | null;
  quickReplies: { id: string; name: string; isDefault: boolean }[];
  aiAvailable: boolean;
  state: "open" | "sent" | "acknowledged";
  /** Who sent or acknowledged it, and when (for the closing line). */
  doneBy?: string | null;
  url: string;
  testMode?: boolean;
  /** Their campaign's suggested hand-off route (e.g. "Nirat · Senior Full Stack Engineer + Andy intro"): a button sends them down it. */
  route?: string | null;
};

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const quote = (s: string, max = 1500) => {
  const t = s.trim().slice(0, max) + (s.trim().length > max ? "…" : "");
  return t
    .split("\n")
    .map((l) => `>${esc(l)}`)
    .join("\n");
};
const btn = (text: string, action_id: string, value: string, style?: "primary" | "danger") => ({ type: "button", text: { type: "plain_text", text: text.slice(0, 75) }, action_id, value, ...(style ? { style } : {}) });

export function alertBlocks(v: AlertView): { text: string; blocks: unknown[] } {
  const via = v.channel === "instantly" ? "by email" : "on LinkedIn";
  const text = `${v.leadName} replied ${via}${v.intentLabel ? ` (${v.intentLabel})` : ""}`;
  const head = [
    `*${v.profileUrl ? `<${v.profileUrl}|${esc(v.leadName)}>` : esc(v.leadName)}* replied ${via}${v.sender ? ` to *${esc(v.sender)}*` : ""}${v.intentLabel ? ` · ${esc(v.intentLabel)}` : ""}`,
    v.leadDetail ? `_${esc(v.leadDetail.slice(0, 150))}_` : null,
    v.campaignName ? `Campaign: ${esc(v.campaignName)}` : null,
  ]
    .filter(Boolean)
    .join("\n");
  const blocks: unknown[] = [{ type: "section", text: { type: "mrkdwn", text: head } }];
  if (v.latestReply.trim()) blocks.push({ type: "section", text: { type: "mrkdwn", text: quote(v.latestReply) } });
  if (v.summary) blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: esc(v.summary.slice(0, 300)) }] });

  if (v.state !== "open") {
    const line = v.state === "sent" ? `:white_check_mark: *Replied*${v.doneBy ? ` by ${esc(v.doneBy)}` : ""}` : `:ballot_box_with_check: *Acknowledged*${v.doneBy ? ` by ${esc(v.doneBy)}` : ""} (no reply sent)`;
    blocks.push({ type: "context", elements: [{ type: "mrkdwn", text: line }] });
    blocks.push({ type: "actions", elements: [{ type: "button", text: { type: "plain_text", text: "Open in Unibox" }, action_id: INBOX_ACTIONS.open, url: v.url }] });
    return { text, blocks };
  }

  const id = v.conversationId;
  if (v.draft) {
    blocks.push({ type: "divider" });
    blocks.push({
      type: "section",
      text: { type: "mrkdwn", text: `*Draft* (${esc(v.draft.label)})${v.draft.subject ? `\nSubject: ${esc(v.draft.subject)}` : ""}\n${quote(v.draft.body, 2500)}` },
    });
    blocks.push({
      type: "actions",
      elements: [
        {
          ...btn(v.testMode ? "Send (test mode)" : "Send", INBOX_ACTIONS.send, sendValue(id, v.draft.stamp), "primary"),
          confirm: {
            title: { type: "plain_text", text: "Send this reply?" },
            text: { type: "mrkdwn", text: `It goes to ${esc(v.leadName)} ${v.channel === "instantly" ? "by email" : "on LinkedIn"}${v.sender ? ` from ${esc(v.sender)}` : ""}.` },
            confirm: { type: "plain_text", text: "Send" },
            deny: { type: "plain_text", text: "Cancel" },
          },
        },
        btn("Edit", INBOX_ACTIONS.edit, id),
      ],
    });
  }
  const choose: unknown[] = [];
  v.quickReplies.slice(0, 3).forEach((q, i) => choose.push(btn(q.isDefault ? `${q.name} ★` : q.name, `${INBOX_ACTIONS.template}:${i}`, `${id}:${q.id}`)));
  if (v.aiAvailable) choose.push(btn(v.draft?.label === "AI draft" ? "Regenerate" : "Draft with AI", INBOX_ACTIONS.ai, id));
  choose.push(btn("Soft reject", INBOX_ACTIONS.softReject, id));
  if (!v.draft) choose.push(btn("Write reply", INBOX_ACTIONS.edit, id));
  choose.push(btn("Acknowledge", INBOX_ACTIONS.acknowledge, id));
  choose.push({ type: "button", text: { type: "plain_text", text: "Open in Unibox" }, action_id: INBOX_ACTIONS.open, url: v.url });
  blocks.push({ type: "actions", elements: choose.slice(0, 25) });
  if (v.route) {
    blocks.push({
      type: "actions",
      elements: [
        {
          ...btn(`Hand off: ${v.route}`, INBOX_ACTIONS.handoff, id),
          confirm: {
            title: { type: "plain_text", text: "Hand off now?" },
            text: { type: "mrkdwn", text: `${esc(v.leadName)} is added to ${esc(v.route)} right away and leaves ${v.campaignName ? esc(v.campaignName) : "their campaign"}.` },
            confirm: { type: "plain_text", text: "Hand off" },
            deny: { type: "plain_text", text: "Cancel" },
          },
        },
      ],
    });
  }
  return { text, blocks };
}

/** Minutes before retrying a reply alert Slack refused, after `attempts` tries; null once we give up. */
const ALERT_RETRY_MINUTES = [1, 5, 15, 60, 180];
export function alertRetryDelayMinutes(attempts: number): number | null {
  return attempts >= 1 && attempts <= ALERT_RETRY_MINUTES.length ? ALERT_RETRY_MINUTES[attempts - 1] : null;
}

/** Send button value: the conversation and the draft's version. */
export function sendValue(conversationId: string, stamp?: string | null): string {
  return stamp ? `${conversationId}|${stamp}` : conversationId;
}

/** Splits a button value into the conversation id and its extra part (template id or draft version). */
export function parseActionValue(value: string | undefined | null): { conversationId: string; extra: string | null } | null {
  if (!value) return null;
  const m = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[:|](.{1,80}))?$/i.exec(value);
  return m ? { conversationId: m[1].toLowerCase(), extra: m[2] ?? null } : null;
}

/** Reads the edit modal's submission. */
export function parseEditSubmission(view: { private_metadata?: string; state?: { values?: Record<string, Record<string, { value?: string | null }>> } }): { conversationId: string; channelId: string | null; ts: string | null; body: string; subject: string | null } | null {
  let meta: { c?: string; ch?: string; ts?: string };
  try {
    meta = JSON.parse(view.private_metadata ?? "");
  } catch {
    return null;
  }
  const id = parseActionValue(meta.c ?? "");
  if (!id) return null;
  const vals = view.state?.values ?? {};
  const body = (vals.body?.v?.value ?? "").trim();
  const subject = vals.subject?.v?.value?.trim() || null;
  return { conversationId: id.conversationId, channelId: meta.ch ?? null, ts: meta.ts ?? null, body, subject };
}

/** The pop-up to write or edit the reply before sending. */
export function editModal(v: { conversationId: string; leadName: string; channel: "linkedin" | "instantly"; body: string; subject: string | null; channelId: string; ts: string }) {
  const blocks: unknown[] = [];
  if (v.channel === "instantly") {
    blocks.push({ type: "input", block_id: "subject", label: { type: "plain_text", text: "Subject" }, element: { type: "plain_text_input", action_id: "v", initial_value: (v.subject ?? "").slice(0, 150), max_length: 200 } });
  }
  blocks.push({ type: "input", block_id: "body", label: { type: "plain_text", text: "Message" }, element: { type: "plain_text_input", action_id: "v", multiline: true, initial_value: v.body.slice(0, 3000), max_length: 3000 } });
  return {
    type: "modal",
    callback_id: INBOX_EDIT_CALLBACK,
    private_metadata: JSON.stringify({ c: v.conversationId, ch: v.channelId, ts: v.ts }),
    title: { type: "plain_text", text: "Reply" },
    submit: { type: "plain_text", text: "Save draft" },
    close: { type: "plain_text", text: "Cancel" },
    blocks: [{ type: "context", elements: [{ type: "mrkdwn", text: `To *${esc(v.leadName)}* ${v.channel === "instantly" ? "by email" : "on LinkedIn"}. Saving updates the draft in Slack and the Unibox; press Send there.` }] }, ...blocks],
  };
}
