/**
 * The recruiter's scorecard card and its two forms in Slack (pure, tested). It starts as a DM
 * asking who the call was for, and moves to the bios channel once there's a draft. Button values
 * carry only the id and the draft's version.
 */
import { BIOS_CHANNEL, SCORECARD_CLIENTS, scorecardClient, scorecardRole, type ScorecardClient } from "./clients";
import { normalizeLinkedInInput, renderSlack, splitText, type WriteUp } from "./format";

export type ScorecardRow = {
  id: string;
  fathom_recording_id: number;
  title: string;
  occurred_at: string;
  duration_seconds: number | null;
  recorder_name: string | null;
  share_url: string;
  candidate_name: string | null;
  candidate_email: string | null;
  status: "offered" | "skipped" | "writing" | "draft" | "posting" | "posted" | "failed";
  client: string | null;
  role: string | null;
  verdict: string | null;
  rating: number | null;
  thoughts: string | null;
  linkedin_url: string | null;
  body: string | null;
  version: number;
  error: string | null;
  ats_candidate_id: string | null;
  ats_url: string | null;
  ats_match: string | null;
  ats_source: string | null;
  ats_note_id: string | null;
  ats_note_url: string | null;
  ats_error: string | null;
  slack_channel: string | null;
  slack_ts: string | null;
  status_changed_at: string;
  last_reminded_at: string | null;
};

export const SCORECARD_PREFIX = "scorecard_";
const START = "scorecard_start_";
export const SCORECARD_FORM = "scorecard_form";
export const SCORECARD_EDIT = "scorecard_edit_form";
export type ScorecardAction = { kind: "start"; clientId: string } | { kind: "skip" | "edit" | "redo" | "share" | "post" | "retry_ats" };

export function parseScorecardAction(actionId: string): ScorecardAction | null {
  if (actionId.startsWith(START)) return scorecardClient(actionId.slice(START.length)) ? { kind: "start", clientId: actionId.slice(START.length) } : null;
  const kind = actionId.slice(SCORECARD_PREFIX.length);
  return kind === "skip" || kind === "edit" || kind === "redo" || kind === "share" || kind === "post" || kind === "retry_ats" ? { kind } : null;
}

const VALUE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(\d{1,9})$/i;
export function parseScorecardValue(value: string | null | undefined): { id: string; version: number } | null {
  const m = VALUE.exec(value ?? "");
  return m ? { id: m[1].toLowerCase(), version: Number(m[2]) } : null;
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
const plain = (text: string) => ({ type: "plain_text", text });
const section = (text: string) => ({ type: "section", text: { type: "mrkdwn", text } });
const context = (text: string) => ({ type: "context", elements: [{ type: "mrkdwn", text: text.slice(0, 2000) }] });

export const candidateName = (r: ScorecardRow) => r.candidate_name?.trim() || r.title.trim() || "Fathom call";

export function writeUpOf(r: ScorecardRow, client: ScorecardClient): WriteUp {
  return {
    candidateName: candidateName(r),
    linkedinUrl: r.linkedin_url,
    role: r.role ?? "",
    verdictLabel: `${client.verdicts.find((v) => v.id === r.verdict)?.label ?? ""}${client.asksRating && r.rating ? `, ${r.rating}/4` : ""}`,
    occurredAt: r.occurred_at,
    durationSeconds: r.duration_seconds,
    shareUrl: r.share_url,
    atsUrl: r.ats_url,
    atsName: client.ats.name,
    source: r.ats_source,
    body: r.body ?? "",
  };
}

/** How each ATS was searched, for the "not found" line. */
export const NOT_FOUND = { ashby: "", dover: " for this role", atlas: " by email or LinkedIn" };

export const inBiosChannel = (r: Pick<ScorecardRow, "slack_channel">) => r.slack_channel === BIOS_CHANNEL.id;

/** What the DM says once the draft has moved to the bios channel. */
export function movedMessage(r: ScorecardRow): { text: string; blocks: unknown[] } {
  const text = `The draft bio for ${esc(candidateName(r))} is in <${draftUrl(r)}|#${BIOS_CHANNEL.name}>.`;
  return { text, blocks: [section(text)] };
}

export const draftUrl = (r: Pick<ScorecardRow, "slack_ts">) => `${BIOS_CHANNEL.url}/p${(r.slack_ts ?? "").replace(".", "")}`;

export function cardMessage(r: ScorecardRow): { text: string; blocks: unknown[] } {
  const client = scorecardClient(r.client);
  const value = `${r.id}:${r.version}`;
  const btn = (text: string, action: string, style?: "primary") => ({ type: "button", text: plain(text), action_id: `${SCORECARD_PREFIX}${action}`, value, ...(style ? { style } : {}) });
  const starts = (lead = "") => SCORECARD_CLIENTS.map((c) => btn(`${lead}${c.name}`, `start_${c.id}`, "primary"));
  const name = candidateName(r);
  const when = new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZone: "America/Chicago" }).format(new Date(r.occurred_at));
  const minutes = r.duration_seconds ? `, ${Math.max(1, Math.round(r.duration_seconds / 60))} min` : "";
  const head = section(`*${esc(name)}*\n<${r.share_url}|Fathom recording>, ${when} CT${minutes}`);

  if (r.status === "offered") {
    return { text: `Call finished: ${name}. Who is it for?`, blocks: [head, section("Who is this candidate for?"), { type: "actions", elements: [...starts(), btn("N/A", "skip")] }] };
  }
  if (r.status === "skipped") {
    return { text: `No bio: ${name}`, blocks: [head, context("No bio for this call. Changed your mind?"), { type: "actions", elements: starts("Write up for ") }] };
  }
  if (r.status === "writing") return { text: `Writing the bio for ${name}`, blocks: [head, context(`Writing the ${client?.name ?? ""} bio. The draft will be in <#${BIOS_CHANNEL.id}> in about a minute.`)] };
  if (r.status === "failed" || !client) {
    return { text: `The bio for ${name} didn't get written`, blocks: [head, section(`*The bio didn't get written.* ${esc(r.error ?? "")} Your notes are saved.`), { type: "actions", elements: [client ? btn("Try again", "redo", "primary") : null, btn("Skip this call", "skip")].filter(Boolean) }] };
  }

  const body = splitText(renderSlack(writeUpOf(r, client), client), 2900)
    .filter((t) => t.trim())
    .map(section);
  const atsName = client.ats.name;
  const approvedChannel = scorecardRole(client, r.role)?.channel;
  if (r.status === "posting") return { text: `Posting the bio for ${name}`, blocks: [...body, context("Approved. Posting it now.")] };
  if (r.status === "posted") {
    const ats = r.ats_note_id ? savedNote(r, client) : r.ats_error ? `Not saved to ${atsName}: ${esc(r.ats_error)}` : `Saving to ${atsName}.`;
    return {
      text: `Approved: ${name}`,
      blocks: [...body, { type: "divider" }, context(`Approved for ${client.name}. ${approvedChannel ? `Posted to <#${approvedChannel.id}>. ` : ""}${ats}`), ...(r.ats_error && !r.ats_note_id ? [{ type: "actions", elements: [btn(`Retry ${atsName}`, "retry_ats")] }] : [])],
    };
  }

  if (!inBiosChannel(r)) {
    return {
      text: `Draft ready: ${name}`,
      blocks: [head, section(`*The bio is written, but it isn't in #${BIOS_CHANNEL.name} yet.* ${esc(r.error ?? "")}`), { type: "actions", elements: [btn(`Send draft to #${BIOS_CHANNEL.name}`, "share", "primary")] }],
    };
  }

  const ats = !r.ats_candidate_id
    ? `Not found in ${atsName}${NOT_FOUND[client.ats.kind]}. Add them there and it gets saved when you approve.`
    : r.ats_match === "email"
      ? null
      : `Found in ${atsName} by name or LinkedIn, not by email. Check the profile link is the right person.`;
  return {
    text: `Draft ready: ${name}`,
    blocks: [
      context(`*Draft for ${client.name}*, waiting for review`),
      ...body,
      { type: "divider" },
      ...(r.error ? [section(`*${esc(r.error)}*`)] : []),
      ...(ats ? [context(ats)] : []),
      {
        type: "actions",
        elements: [
          {
            ...btn("Approve", "post", "primary"),
            confirm: { title: plain("Approve this bio?"), text: { type: "mrkdwn", text: `It goes ${approvedChannel ? `to #${approvedChannel.name} and ` : ""}${client.ats.kind === "dover" ? "into the recruiter screen scorecard in Dover, as a draft" : `onto their ${atsName} profile`}.` }, confirm: plain("Approve"), deny: plain("Cancel") },
          },
          btn("Edit", "edit"),
          btn("Redo with new notes", "redo"),
        ],
      },
    ],
  };
}

function savedNote(r: ScorecardRow, client: ScorecardClient): string {
  if (client.ats.kind !== "dover") return `Added to ${client.ats.name}.`;
  return `Saved in Dover as a draft scorecard. ${r.ats_note_url ? `<${r.ats_note_url}|Open it to submit>.` : "Submit it there."}`;
}

/** The form behind a client button: role, verdict and the recruiter's thoughts (kept when redoing). */
export function formModal(r: ScorecardRow, client: ScorecardClient) {
  const option = (text: string, value: string) => ({ text: plain(text), value });
  const roles = client.roles.map((x) => option(x.name, x.name));
  const verdicts = client.verdicts.map((v) => option(v.label, v.id));
  const same = r.client === client.id;
  const role = same ? roles.find((o) => o.value === r.role) : undefined;
  const verdict = same ? verdicts.find((o) => o.value === r.verdict) : undefined;
  return {
    type: "modal",
    callback_id: SCORECARD_FORM,
    private_metadata: JSON.stringify({ v: `${r.id}:${r.version}`, client: client.id }),
    title: plain(`${client.name} bio`.slice(0, 24)),
    submit: plain("Write the bio"),
    close: plain("Cancel"),
    blocks: [
      { type: "input", block_id: "name", label: plain("Candidate"), element: { type: "plain_text_input", action_id: "v", max_length: 100, ...(r.candidate_name ? { initial_value: r.candidate_name.slice(0, 100) } : {}) } },
      {
        type: "input",
        block_id: "role",
        label: plain("Role"),
        element: roles.length
          ? { type: "static_select", action_id: "v", options: roles, ...(role ? { initial_option: role } : {}) }
          : { type: "plain_text_input", action_id: "v", max_length: 100, placeholder: plain("Senior Backend Engineer"), ...(same && r.role ? { initial_value: r.role } : {}) },
      },
      { type: "input", block_id: "verdict", label: plain("Your call"), element: { type: "static_select", action_id: "v", options: verdicts, ...(verdict ? { initial_option: verdict } : {}) } },
      ...(client.asksRating
        ? [{ type: "input", block_id: "rating", label: plain("Overall rating"), element: { type: "static_select", action_id: "v", options: RATINGS.map((n) => option(n, n)), ...(same && r.rating ? { initial_option: option(String(r.rating), String(r.rating)) } : {}) } }]
        : []),
      {
        type: "input",
        block_id: "thoughts",
        label: plain("Your thoughts"),
        hint: plain("What stood out, and any concerns. The bio follows your view."),
        element: { type: "plain_text_input", action_id: "v", multiline: true, max_length: 3000, ...(r.thoughts ? { initial_value: r.thoughts.slice(0, 3000) } : {}) },
      },
      { type: "input", block_id: "linkedin", optional: true, label: plain("LinkedIn URL"), hint: plain(`Leave empty to use the one in ${client.ats.name}.`), element: { type: "plain_text_input", action_id: "v", max_length: 300, ...(r.linkedin_url ? { initial_value: r.linkedin_url } : {}) } },
    ],
  };
}

const RATINGS = ["1", "2", "3", "4"];
const EDIT_CHUNK = 2500; // Slack allows 3,000 per box: leaves room to add to each

export function editModal(r: ScorecardRow) {
  return {
    type: "modal",
    callback_id: SCORECARD_EDIT,
    private_metadata: JSON.stringify({ v: `${r.id}:${r.version}` }),
    title: plain("Edit the bio"),
    submit: plain("Save"),
    close: plain("Cancel"),
    blocks: [
      context("[4:04] becomes a link to that moment of the call, and @Name tags them. The title line is added for you."),
      ...splitText(r.body ?? "", EDIT_CHUNK).map((text, i) => ({ type: "input", block_id: `body_${i}`, optional: true, label: plain(i ? "Bio, continued" : "Bio"), element: { type: "plain_text_input", action_id: "v", multiline: true, initial_value: text, max_length: 3000 } })),
    ],
  };
}

export type SlackView = { callback_id?: string; private_metadata?: string; state?: { values?: Record<string, Record<string, { value?: string | null; selected_option?: { value?: string } | null }>> } };
export type FormValues = { name: string; role: string; verdict: string; rating: number | null; thoughts: string; linkedinUrl: string | null };

function viewMeta(view: SlackView): { id: string; version: number; client: string | null } | null {
  try {
    const meta = JSON.parse(view.private_metadata ?? "") as { v?: string; client?: string };
    const v = parseScorecardValue(meta.v);
    return v ? { ...v, client: meta.client ?? null } : null;
  } catch {
    return null;
  }
}

export function parseForm(view: SlackView): { ok: true; id: string; version: number; client: ScorecardClient; values: FormValues } | { ok: false; errors: Record<string, string> } {
  const meta = viewMeta(view);
  const client = scorecardClient(meta?.client);
  if (!meta || !client) return { ok: false, errors: { name: "Something went wrong. Close this and try again." } };
  const vals = view.state?.values ?? {};
  const text = (block: string) => (vals[block]?.v?.value ?? "").trim();
  const pick = (block: string) => vals[block]?.v?.selected_option?.value ?? "";
  const linkedin = normalizeLinkedInInput(text("linkedin"));
  const errors: Record<string, string> = {};
  if (!text("name")) errors.name = "Add the candidate's name.";
  const role = client.roles.length ? pick("role") : text("role");
  if (!scorecardRole(client, role)) errors.role = client.roles.length ? "Pick a role." : "Add the role.";
  if (!client.verdicts.some((v) => v.id === pick("verdict"))) errors.verdict = "Pick one.";
  if (client.asksRating && !RATINGS.includes(pick("rating"))) errors.rating = "Pick a rating.";
  if (!text("thoughts")) errors.thoughts = "Add a line or two.";
  if (!linkedin.ok) errors.linkedin = "That isn't a LinkedIn profile link (linkedin.com/in/...).";
  if (!linkedin.ok || Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, id: meta.id, version: meta.version, client, values: { name: text("name"), role, verdict: pick("verdict"), rating: client.asksRating ? Number(pick("rating")) : null, thoughts: text("thoughts"), linkedinUrl: linkedin.url } };
}

export function parseEdit(view: SlackView): { id: string; version: number; body: string } | null {
  const meta = viewMeta(view);
  if (!meta) return null;
  const vals = view.state?.values ?? {};
  const parts: string[] = [];
  for (let i = 0; vals[`body_${i}`]; i++) parts.push(vals[`body_${i}`].v?.value ?? "");
  return { id: meta.id, version: meta.version, body: parts.join("\n").trim() };
}
