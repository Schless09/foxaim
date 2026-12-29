import "server-only";
/**
 * Post-call scorecards. When Fathom finishes a call, the recruiter gets a Slack DM: pick the
 * client and add your thoughts. Only then is the write-up drafted, in the bios channel, where the
 * recruiter edits and approves it. Approving saves it to the candidate in the client's ATS.
 * Nothing is written before the form is sent, and nothing reaches a client before approval.
 *
 * Every step claims the row first (status and version), so a double click, a Slack retry or a
 * stale card can't write or post twice.
 */
import { env } from "@/lib/env";
import { FathomClient, pickInterviewee, type FathomMeeting } from "@/lib/fathom/client";
import { ensureFathomWebhook } from "@/lib/fathom/webhook";
import { logger } from "@/lib/logger";
import { openSlackModal, postToChannelDetailed, respondToSlack, updateSlackMessage, type SlackPostResult } from "@/lib/slack";
import { createAdminClient } from "@/lib/supabase/admin";
import { findInAts, saveToAts } from "./ats";
import { cardMessage, draftUrl, editModal, formModal, inBiosChannel, movedMessage, NOT_FOUND, parseEdit, parseForm, parseScorecardAction, parseScorecardValue, SCORECARD_FORM, writeUpOf, candidateName, type ScorecardRow, type SlackView } from "./blocks";
import { BIOS_CHANNEL, scorecardClient, scorecardRole } from "./clients";
import { renderSlack, richTextBlock } from "./format";
import { writeScorecard } from "./writer";

const MINUTE = 60_000;
/** The hourly sweep offers a call Fathom's webhook missed, if it's this recent. */
const MISSED_CALL_MINUTES = 6 * 60;
/** Work still unfinished after this long was cut off. */
const STUCK_MINUTES = 10;
const REMIND_MINUTES = 3 * 60;
const UNSURE_POSTED = "Slack didn't confirm the post. Check the channel before trying again.";

const table = () => createAdminClient().from("call_scorecards");
const ago = (now: Date, minutes: number) => new Date(now.getTime() - minutes * MINUTE).toISOString();

/** The recruiter's Slack user ID, or null when scorecards are off. */
export function scorecardRecruiter(): string | null {
  const e = env();
  return e.SLACK_BOT_TOKEN && e.SLACK_SIGNING_SECRET ? e.SCORECARD_SLACK_USER_ID?.trim() || null : null;
}

async function load(id: string): Promise<ScorecardRow | null> {
  const { data, error } = await table().select("*").eq("id", id).maybeSingle();
  if (error) throw new Error(error.message);
  return (data as ScorecardRow | null) ?? null;
}

/** Moves a row on only if it's still where the caller saw it. Null: someone or something got there first. */
async function claim(id: string, from: { status: ScorecardRow["status"][]; version: number }, patch: Partial<ScorecardRow> & Record<string, unknown>): Promise<ScorecardRow | null> {
  const { data, error } = await table()
    .update({ ...patch, status_changed_at: new Date().toISOString() })
    .eq("id", id)
    .eq("version", from.version)
    .in("status", from.status)
    .select("*")
    .maybeSingle();
  if (error) throw new Error(error.message);
  return (data as ScorecardRow | null) ?? null;
}

async function refreshCard(r: ScorecardRow) {
  if (r.slack_channel && r.slack_ts) await updateSlackMessage(r.slack_channel, r.slack_ts, cardMessage(r));
}

/** Moves the card from the DM to the bios channel. If Slack refuses, the DM keeps a button to try again. */
async function shareDraft(r: ScorecardRow) {
  const res = await postToChannelDetailed(BIOS_CHANNEL.id, cardMessage({ ...r, slack_channel: BIOS_CHANNEL.id, error: null }));
  const patch = res.ok
    ? { slack_channel: BIOS_CHANNEL.id, slack_ts: res.ts, error: null, status_changed_at: new Date().toISOString() }
    : { error: res.uncertain ? UNSURE_POSTED : `Slack refused it (${res.error}).${res.error === "not_in_channel" ? " Invite the bot to the channel first." : ""}` };
  const { data, error } = await table().update(patch).eq("id", r.id).select("*").single();
  if (error) throw new Error(error.message);
  const now = data as ScorecardRow;
  if (!res.ok) await refreshCard(now);
  else if (r.slack_channel && r.slack_ts) await updateSlackMessage(r.slack_channel, r.slack_ts, movedMessage(now));
}

// --- A call finishes ----------------------------------------------------------

type NewCall = Pick<ScorecardRow, "fathom_recording_id" | "title" | "occurred_at" | "duration_seconds" | "recorder_name" | "share_url" | "candidate_name" | "candidate_email">;

/** The call to offer, or null for one with nobody from outside on it. */
export function callFromMeeting(m: FathomMeeting): NewCall | null {
  const who = pickInterviewee(m);
  if (!m.recording_id || !m.share_url?.startsWith("https://") || (!who.name && !who.email)) return null;
  const start = m.recording_start_time ?? m.scheduled_start_time ?? m.created_at;
  const seconds = m.recording_end_time ? Math.round((Date.parse(m.recording_end_time) - Date.parse(start)) / 1000) : NaN;
  return {
    fathom_recording_id: m.recording_id,
    title: m.title?.trim() || m.meeting_title?.trim() || "",
    occurred_at: start,
    duration_seconds: seconds > 0 ? seconds : null,
    recorder_name: m.recorded_by?.name ?? null,
    share_url: m.share_url,
    candidate_name: who.name,
    candidate_email: who.email,
  };
}

/** Saves the call once. Null when it was already there. */
export async function saveCall(call: NewCall): Promise<ScorecardRow | null> {
  const { data, error } = await table().insert(call).select("*").single();
  if (error?.code === "23505") return null;
  if (error) throw new Error(error.message);
  return data as ScorecardRow;
}

export async function sendCard(r: ScorecardRow) {
  const recruiter = scorecardRecruiter();
  if (!recruiter) return;
  const res = await postToChannelDetailed(recruiter, cardMessage(r));
  if (res.ok) await table().update({ slack_channel: res.channel, slack_ts: res.ts }).eq("id", r.id);
}

// --- Buttons and forms ----------------------------------------------------------

export type ScorecardClick = { actionId: string; value?: string; slackUserId: string; triggerId?: string; responseUrl?: string };

/** Handles a click. Opening a form happens now (Slack's trigger lasts 3 seconds); slow work is returned to run after the response. */
export async function handleScorecardClick(c: ScorecardClick): Promise<(() => Promise<void>) | null> {
  const tell = async (text: string) => {
    if (c.responseUrl) await respondToSlack(c.responseUrl, { response_type: "ephemeral", replace_original: false, text });
  };
  const action = parseScorecardAction(c.actionId);
  const target = parseScorecardValue(c.value);
  if (!action || !target) return null;
  if (c.slackUserId !== scorecardRecruiter()) return () => tell("Only the recruiter who took the call can use these buttons.");
  const row = await load(target.id);
  if (!row) return () => tell("This scorecard no longer exists.");
  const stale = async () => {
    await refreshCard((await load(row.id)) ?? row);
    await tell("This card was out of date. It now shows the latest version.");
  };
  if (row.version !== target.version) return stale;

  if (action.kind === "start" || action.kind === "redo" || action.kind === "edit") {
    const client = scorecardClient(action.kind === "start" ? action.clientId : row.client);
    const open = action.kind === "start" ? ["offered", "skipped"] : action.kind === "redo" ? ["draft", "failed"] : ["draft"];
    if (!client || !open.includes(row.status)) return stale;
    const r = c.triggerId ? await openSlackModal(c.triggerId, action.kind === "edit" ? editModal(row) : formModal(row, client)) : { ok: false, error: "no trigger" };
    return r.ok ? null : () => tell(`Couldn't open the form (${r.error}). Click the button again.`);
  }
  if (action.kind === "skip") {
    const skipped = await claim(row.id, { status: ["offered", "failed"], version: row.version }, { status: "skipped" });
    return skipped ? () => refreshCard(skipped) : stale;
  }
  if (action.kind === "share") {
    // Moving the time on is the claim, so two clicks send one draft.
    const { data } = await table().update({ status_changed_at: new Date().toISOString() }).eq("id", row.id).eq("status", "draft").eq("status_changed_at", row.status_changed_at).neq("slack_channel", BIOS_CHANNEL.id).select("*").maybeSingle();
    return data ? () => shareDraft(data as ScorecardRow) : stale;
  }
  if (action.kind === "post") {
    if (!inBiosChannel(row)) return stale;
    const posting = await claim(row.id, { status: ["draft"], version: row.version }, { status: "posting", error: null });
    return posting ? () => post(posting) : stale;
  }
  // Retry the ATS: clearing the error is the claim, so two clicks save it once.
  const { data } = await table().update({ ats_error: null, status_changed_at: new Date().toISOString() }).eq("id", row.id).eq("status", "posted").is("ats_note_id", null).not("ats_error", "is", null).select("*").maybeSingle();
  return data ? () => addAtsNote(data as ScorecardRow) : stale;
}

/** Handles a submitted form: errors to show in it, or work to run after it closes. */
export async function handleScorecardSubmit(view: SlackView, slackUserId: string): Promise<{ errors: Record<string, string> } | { work: () => Promise<void> }> {
  const isForm = view.callback_id === SCORECARD_FORM;
  const field = isForm ? "name" : "body_0";
  if (slackUserId !== scorecardRecruiter()) return { errors: { [field]: "Only the recruiter this card was sent to can do this." } };
  const changed = { errors: { [field]: "This scorecard changed while the form was open. Close it and use the latest card." } };

  if (isForm) {
    const f = parseForm(view);
    if (!f.ok) return { errors: f.errors };
    const { name, role, verdict, rating, thoughts, linkedinUrl } = f.values;
    const writing = await claim(
      f.id,
      { status: ["offered", "skipped", "failed", "draft"], version: f.version },
      { status: "writing", version: f.version + 1, client: f.client.id, candidate_name: name, role, verdict, rating, thoughts, linkedin_url: linkedinUrl, error: null, ats_candidate_id: null, ats_url: null, ats_match: null, ats_source: null },
    );
    return writing ? { work: () => write(writing) } : changed;
  }

  const e = parseEdit(view);
  if (!e) return { errors: { [field]: "Something went wrong. Close this and try again." } };
  if (!e.body) return { errors: { [field]: "The bio can't be empty." } };
  const saved = await claim(e.id, { status: ["draft"], version: e.version }, { body: e.body, version: e.version + 1 });
  return saved ? { work: () => refreshCard(saved) } : changed;
}

// --- Writing and posting ----------------------------------------------------------

async function lookUp(r: ScorecardRow) {
  const client = scorecardClient(r.client)!;
  const hit = await findInAts(client, scorecardRole(client, r.role)!, { name: r.candidate_name ?? "", email: r.candidate_email, linkedInUrl: r.linkedin_url });
  return {
    ats_candidate_id: hit?.id ?? null,
    ats_url: hit?.url ?? null,
    ats_match: hit?.matchedBy ?? null,
    ats_source: hit?.source ?? null,
    linkedin_url: r.linkedin_url ?? hit?.linkedInUrl ?? null,
  };
}

async function write(r: ScorecardRow) {
  await refreshCard(r);
  const client = scorecardClient(r.client)!;
  const verdict = client.verdicts.find((v) => v.id === r.verdict)!;
  let patch: Partial<ScorecardRow>;
  try {
    const fathom = FathomClient.fromEnv();
    if (!fathom) throw new Error("The Fathom API key is not set.");
    const [transcript, ats] = await Promise.all([
      fathom.getTranscript(r.fathom_recording_id),
      // The ATS being down shouldn't cost the draft: posting looks them up again.
      lookUp(r).catch((e) => {
        logger.warn("scorecard.ats_lookup_failed", { id: r.id, error: (e as Error).message });
        return {};
      }),
    ]);
    const body = await writeScorecard({ client, role: scorecardRole(client, r.role)!, verdict, thoughts: r.thoughts!, candidateName: candidateName(r), recorderName: r.recorder_name, transcript });
    patch = { ...ats, body, status: "draft" };
  } catch (e) {
    logger.warn("scorecard.write_failed", { id: r.id, error: (e as Error).message });
    patch = { status: "failed", error: (e as Error).message.slice(0, 300) };
  }
  const done = await claim(r.id, { status: ["writing"], version: r.version }, { ...patch, version: r.version + 1 });
  if (!done) return;
  if (done.status === "draft" && !inBiosChannel(done)) await shareDraft(done);
  else await refreshCard(done);
}

/** Approved: to the role's channel if it has one, then the ATS. */
async function post(r: ScorecardRow) {
  const client = scorecardClient(r.client)!;
  const channel = scorecardRole(client, r.role)?.channel;
  const text = renderSlack(writeUpOf(r, client), client);
  const res = channel ? await postToChannelDetailed(channel.id, { text, blocks: [richTextBlock(text)] }, env().SCORECARD_SLACK_USER_TOKEN) : ({ ok: true } as SlackPostResult);
  const from = { status: ["posting" as const], version: r.version };
  if (!res.ok) {
    const back = await claim(r.id, from, { status: "draft", error: res.uncertain ? UNSURE_POSTED : `Slack refused the post (${res.error}). Nothing was sent.` });
    if (back) await refreshCard(back);
    return;
  }
  const posted = await claim(r.id, from, { status: "posted", posted_channel: res.channel ?? null, posted_ts: res.ts ?? null, posted_at: new Date().toISOString() });
  if (!posted) return;
  await refreshCard(posted);
  await addAtsNote(posted);
}

/** Saves the write-up to the candidate in the ATS. Never creates a candidate: that's the recruiter's call. */
async function addAtsNote(r: ScorecardRow) {
  const client = scorecardClient(r.client)!;
  let patch: Partial<ScorecardRow>;
  try {
    const found = r.ats_candidate_id ? {} : await lookUp(r);
    const row = { ...r, ...found };
    if (!row.ats_candidate_id) patch = { ats_error: `they aren't in ${client.ats.name} yet${client.ats.kind === "atlas" ? ", or their email and LinkedIn there don't match" : NOT_FOUND[client.ats.kind]}. Add them, then retry.` };
    else {
      const saved = await saveToAts(client, row.ats_candidate_id, writeUpOf(row, client), { rating: row.rating, thoughts: row.thoughts });
      patch = saved.ok ? { ...found, ats_note_id: saved.id, ats_note_url: saved.url, ats_error: null } : { ...found, ats_error: saved.reason.slice(0, 300) };
    }
  } catch (e) {
    patch = { ats_error: (e as Error).message.slice(0, 300) };
  }
  if (patch.ats_error) logger.warn("scorecard.ats_note_failed", { id: r.id, error: patch.ats_error });
  const { data } = await table().update(patch).eq("id", r.id).select("*").maybeSingle();
  if (data) await refreshCard(data as ScorecardRow);
}

// --- Hourly sweep ----------------------------------------------------------

/** Weekdays, 7am to 7pm Central. */
export function reminderHours(now: Date): boolean {
  const parts = Object.fromEntries(new Intl.DateTimeFormat("en-US", { weekday: "short", hour: "numeric", hourCycle: "h23", timeZone: "America/Chicago" }).formatToParts(now).map((p) => [p.type, p.value]));
  return !["Sat", "Sun"].includes(parts.weekday) && Number(parts.hour) >= 7 && Number(parts.hour) < 19;
}

/** Hourly cron: registers the Fathom webhook if there is none, offers calls the webhook missed, un-sticks cut-off work, and reminds about drafts nobody approved. */
export async function sweepScorecards(now = new Date()) {
  if (!scorecardRecruiter()) return { off: true };
  const out = { offered: 0, unstuck: 0, reminded: 0 };
  await ensureFathomWebhook(now).catch((e) => logger.error("fathom.webhook.register_failed", { error: (e as Error).message }));

  const { data: calls } = await createAdminClient()
    .from("mpc_interviews")
    .select("fathom_recording_id, title, occurred_at, duration_seconds, recorded_by_name, interviewee_name, interviewee_email, share_url")
    .gte("occurred_at", ago(now, MISSED_CALL_MINUTES));
  for (const c of calls ?? []) {
    if (!c.share_url || (!c.interviewee_name && !c.interviewee_email)) continue;
    const saved = await saveCall({
      fathom_recording_id: c.fathom_recording_id,
      title: c.title ?? "",
      occurred_at: c.occurred_at,
      duration_seconds: c.duration_seconds,
      recorder_name: c.recorded_by_name,
      share_url: c.share_url,
      candidate_name: c.interviewee_name,
      candidate_email: c.interviewee_email,
    });
    if (!saved) continue;
    await sendCard(saved);
    out.offered++;
  }
  // Calls saved without a card (Slack was down). Not the last few minutes: the webhook may be sending those now.
  const { data: unsent } = await table().select("*").eq("status", "offered").is("slack_ts", null).gte("occurred_at", ago(now, 24 * 60)).lt("status_changed_at", ago(now, STUCK_MINUTES));
  for (const r of (unsent ?? []) as ScorecardRow[]) {
    await sendCard(r);
    out.offered++;
  }

  const { data: stuck } = await table().select("*").in("status", ["writing", "posting"]).lt("status_changed_at", ago(now, STUCK_MINUTES));
  for (const r of (stuck ?? []) as ScorecardRow[]) {
    const patch = r.status === "writing" ? { status: "failed" as const, error: "It took too long.", version: r.version + 1 } : { status: "draft" as const, error: UNSURE_POSTED };
    const freed = await claim(r.id, { status: [r.status], version: r.version }, patch);
    if (freed) {
      await refreshCard(freed);
      out.unstuck++;
    }
  }
  const { data: noNote } = await table().select("*").eq("status", "posted").is("ats_note_id", null).is("ats_error", null).lt("status_changed_at", ago(now, STUCK_MINUTES));
  for (const r of (noNote ?? []) as ScorecardRow[]) {
    const { data } = await table().update({ ats_error: "it didn't finish. Check their profile, then retry." }).eq("id", r.id).is("ats_note_id", null).select("*").maybeSingle();
    if (data) await refreshCard(data as ScorecardRow);
    out.unstuck++;
  }

  // Drafts that never reached the bios channel. Not when Slack's answer was unclear: it may be there already.
  const { data: unshared } = await table().select("*").eq("status", "draft").neq("slack_channel", BIOS_CHANNEL.id).lt("status_changed_at", ago(now, STUCK_MINUTES));
  for (const r of (unshared ?? []) as ScorecardRow[]) {
    if (r.error === UNSURE_POSTED) continue;
    await shareDraft(r);
    out.unstuck++;
  }

  if (reminderHours(now)) {
    const { data: drafts } = await table().select("*").eq("status", "draft").lt("status_changed_at", ago(now, REMIND_MINUTES));
    for (const r of (drafts ?? []) as ScorecardRow[]) {
      if (!r.slack_ts || !inBiosChannel(r) || (r.last_reminded_at && Date.parse(r.last_reminded_at) > now.getTime() - (REMIND_MINUTES - 5) * MINUTE)) continue;
      const res = await postToChannelDetailed(scorecardRecruiter(), { text: `The bio for ${candidateName(r).replace(/[&<>]/g, "")} is waiting for your review: ${draftUrl(r)}` });
      if (!res.ok) continue;
      await table().update({ last_reminded_at: now.toISOString() }).eq("id", r.id);
      out.reminded++;
    }
  }
  return out;
}
