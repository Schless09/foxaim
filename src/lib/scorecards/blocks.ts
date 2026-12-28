/**
 * The recruiter's scorecard card and its two forms in Slack (pure, tested). One DM per call,
 * updated in place. Button values carry only the id and the draft's version.
 */
import { SCORECARD_CLIENTS, scorecardClient, type ScorecardClient } from "./clients";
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
export type ScorecardAction = { kind: "start"; clientId: string } | { kind: "skip" | "edit" | "redo" | "post" | "retry_ats" };

export function parseScorecardAction(actionId: string): ScorecardAction | null {
  if (actionId.startsWith(START)) return scorecardClient(actionId.slice(START.length)) ? { kind: "start", clientId: actionId.slice(START.length) } : null;
  const kind = actionId.slice(SCORECARD_PREFIX.length);
  return kind === "skip" || kind === "edit" || kind === "redo" || kind === "post" || kind === "retry_ats" ? { kind } : null;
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
    verdictLabel: client.verdicts.find((v) => v.id === r.verdict)?.label ?? "",
    occurredAt: r.occurred_at,
    durationSeconds: r.duration_seconds,
    shareUrl: r.share_url,
    atsUrl: r.ats_url,
    source: r.ats_source,
    body: r.body ?? "",
  };
}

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
    return { text: `Call finished: ${name}. Who is it for?`, blocks: [head, section("Who is this candidate for?"), { type: "actions", elements: [...starts(), btn("Skip this call", "skip")] }] };
  }
  if (r.status === "skipped") {
    return { text: `Skipped: ${name}`, blocks: [head, context("Skipped. Changed your mind?"), { type: "actions", elements: starts("Write up for ") }] };
  }
  if (r.status === "writing") return { text: `Writing the bio for ${name}`, blocks: [head, context(`Writing the ${client?.name ?? ""} bio. This takes about a minute.`)] };
  if (r.status === "failed" || !client) {
    return { text: `The bio for ${name} didn't get written`, blocks: [head, section(`*The bio didn't get written.* ${esc(r.error ?? "")} Your notes are saved.`), { type: "actions", elements: [client ? btn("Try again", "redo", "primary") : null, btn("Skip this call", "skip")].filter(Boolean) }] };
  }

  const body = splitText(renderSlack(writeUpOf(r, client), client), 2900)
    .filter((t) => t.trim())
    .map(section);
  if (r.status === "posting") return { text: `Posting the bio for ${name}`, blocks: [...body, context(`Posting to #${client.channel.name}.`)] };
  if (r.status === "posted") {
    const ats = r.ats_note_id ? "Added to Ashby." : r.ats_error ? `Not in Ashby: ${esc(r.ats_error)}` : "Adding the note to Ashby.";
    return {
      text: `Posted: ${name}`,
      blocks: [...body, { type: "divider" }, context(`Posted to <#${client.channel.id}>. ${ats}`), ...(r.ats_error && !r.ats_note_id ? [{ type: "actions", elements: [btn("Retry Ashby", "retry_ats")] }] : [])],
    };
  }

  const ats = !r.ats_candidate_id
    ? "Not found in Ashby. Add them there and the note goes in when you post."
    : r.ats_match === "email"
      ? null
      : "Found in Ashby by name or LinkedIn, not by email. Check the profile link is the right person.";
  return {
    text: `Draft ready: ${name}`,
    blocks: [
      ...body,
      { type: "divider" },
      ...(r.error ? [section(`*${esc(r.error)}*`)] : []),
      ...(ats ? [context(ats)] : []),
      {
        type: "actions",
        elements: [
          {
            ...btn(`Post to ${client.name}`, "post", "primary"),
            confirm: { title: plain("Post this bio?"), text: { type: "mrkdwn", text: `It goes to #${client.channel.name}, where the client can read it, and onto their Ashby profile.` }, confirm: plain("Post"), deny: plain("Cancel") },
          },
          btn("Edit", "edit"),
          btn("Redo with new notes", "redo"),
        ],
      },
    ],
  };
}

/** The form behind a client button: role, verdict and the recruiter's thoughts (kept when redoing). */
export function formModal(r: ScorecardRow, client: ScorecardClient) {
  const option = (text: string, value: string) => ({ text: plain(text), value });
  const roles = client.roles.map((x) => option(x, x));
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
      { type: "input", block_id: "role", label: plain("Role"), element: { type: "static_select", action_id: "v", options: roles, ...(role ? { initial_option: role } : {}) } },
      { type: "input", block_id: "verdict", label: plain("Your call"), element: { type: "static_select", action_id: "v", options: verdicts, ...(verdict ? { initial_option: verdict } : {}) } },
      {
        type: "input",
        block_id: "thoughts",
        label: plain("Your thoughts"),
        hint: plain("What stood out, and any concerns. The bio follows your view."),
        element: { type: "plain_text_input", action_id: "v", multiline: true, max_length: 3000, ...(r.thoughts ? { initial_value: r.thoughts.slice(0, 3000) } : {}) },
      },
      { type: "input", block_id: "linkedin", optional: true, label: plain("LinkedIn URL"), hint: plain("Leave empty to use the one in Ashby."), element: { type: "plain_text_input", action_id: "v", max_length: 300, ...(r.linkedin_url ? { initial_value: r.linkedin_url } : {}) } },
    ],
  };
}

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
export type FormValues = { name: string; role: string; verdict: string; thoughts: string; linkedinUrl: string | null };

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
  if (!client.roles.includes(pick("role"))) errors.role = "Pick a role.";
  if (!client.verdicts.some((v) => v.id === pick("verdict"))) errors.verdict = "Pick one.";
  if (!text("thoughts")) errors.thoughts = "Add a line or two.";
  if (!linkedin.ok) errors.linkedin = "That isn't a LinkedIn profile link (linkedin.com/in/...).";
  if (!linkedin.ok || Object.keys(errors).length) return { ok: false, errors };
  return { ok: true, id: meta.id, version: meta.version, client, values: { name: text("name"), role: pick("role"), verdict: pick("verdict"), thoughts: text("thoughts"), linkedinUrl: linkedin.url } };
}

export function parseEdit(view: SlackView): { id: string; version: number; body: string } | null {
  const meta = viewMeta(view);
  if (!meta) return null;
  const vals = view.state?.values ?? {};
  const parts: string[] = [];
  for (let i = 0; vals[`body_${i}`]; i++) parts.push(vals[`body_${i}`].v?.value ?? "");
  return { id: meta.id, version: meta.version, body: parts.join("\n").trim() };
}
