import "server-only";
/**
 * Resumes for MpcBrain candidates: attached by hand (PDF, Word, text) or read from Slack
 * channels the workspace picks. A Slack file that matches exactly one candidate is attached and
 * the profile rebuilt; anything else waits in the resume inbox on the candidates page. When a
 * new candidate is made, waiting resumes are checked against them too.
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { env } from "@/lib/env";
import { logger } from "@/lib/logger";
import { emailsIn, extractResumeText, isResumeFile, RESUME_MAX_BYTES } from "@/lib/mpc/resume-text";
import { matchResume, type MatchableCandidate } from "@/lib/mpc/resume-match";

type Admin = ReturnType<typeof createAdminClient>;
/** First Slack read looks this far back. */
export const MPC_SLACK_LOOKBACK_DAYS = 30;

/** Saves the resume on the candidate and as a context item. The caller rebuilds the profile. */
export async function attachResume(args: {
  workspaceId: string;
  candidateId: string;
  text: string;
  filename: string;
  source: "manual" | "slack" | "atlas";
  externalId: string;
  occurredAt?: string;
  admin?: Admin;
}) {
  const admin = args.admin ?? createAdminClient();
  await admin.from("mpc_candidates").update({ resume_text: args.text, resume_filename: args.filename }).eq("workspace_id", args.workspaceId).eq("id", args.candidateId);
  await admin.from("mpc_context_items").upsert(
    {
      workspace_id: args.workspaceId,
      candidate_id: args.candidateId,
      kind: "resume",
      source: args.source,
      external_id: args.externalId,
      title: args.filename,
      content_text: args.text,
      occurred_at: args.occurredAt ?? new Date().toISOString(),
    },
    { onConflict: "candidate_id,source,external_id" },
  );
}

async function loadCandidates(admin: Admin, workspaceId: string): Promise<MatchableCandidate[]> {
  const { data } = await admin.from("mpc_candidates").select("id, full_name, primary_email, emails").eq("workspace_id", workspaceId).neq("status", "archived");
  return (data ?? []) as MatchableCandidate[];
}

/** Attaches an inbox resume to a candidate (matched, or picked by the recruiter). */
export async function attachInboxResume(args: { workspaceId: string; inboxId: string; candidateId: string; admin?: Admin }) {
  const admin = args.admin ?? createAdminClient();
  const { data: row } = await admin.from("mpc_resume_inbox").select("*").eq("workspace_id", args.workspaceId).eq("id", args.inboxId).single();
  if (!row) throw new Error("Resume not found");
  await attachResume({
    workspaceId: args.workspaceId,
    candidateId: args.candidateId,
    text: row.resume_text as string,
    filename: row.filename as string,
    source: "slack",
    externalId: row.slack_file_id as string,
    occurredAt: row.posted_at as string,
    admin,
  });
  await admin.from("mpc_resume_inbox").update({ status: "attached", candidate_id: args.candidateId }).eq("id", args.inboxId);
}

/** A new candidate: attach a waiting Slack resume that is clearly theirs. Returns true if one was attached. */
export async function claimInboxResumeFor(args: { workspaceId: string; candidateId: string; admin?: Admin }): Promise<boolean> {
  const admin = args.admin ?? createAdminClient();
  const { data: waiting } = await admin
    .from("mpc_resume_inbox")
    .select("id, filename, message_text, resume_text, emails, posted_at")
    .eq("workspace_id", args.workspaceId)
    .eq("status", "unmatched")
    .order("posted_at", { ascending: false })
    .limit(200);
  if (!waiting?.length) return false;
  const candidates = await loadCandidates(admin, args.workspaceId);
  for (const w of waiting) {
    const id = matchResume(candidates, { emails: (w.emails as string[]) ?? [], filename: w.filename as string, messageText: w.message_text as string | null, resumeText: w.resume_text as string });
    if (id === args.candidateId) {
      await attachInboxResume({ workspaceId: args.workspaceId, inboxId: w.id as string, candidateId: id, admin });
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------------------------
// Slack

type SlackFile = { id: string; name?: string; title?: string; size?: number; url_private_download?: string; permalink?: string };
type SlackMessage = { ts: string; user?: string; text?: string; files?: SlackFile[] };

async function slackApi<T>(method: string, params: Record<string, string>): Promise<T & { ok: boolean; error?: string }> {
  const res = await fetch(`https://slack.com/api/${method}?${new URLSearchParams(params)}`, {
    headers: { authorization: `Bearer ${env().SLACK_BOT_TOKEN}` },
    signal: AbortSignal.timeout(20_000),
  });
  return (await res.json()) as T & { ok: boolean; error?: string };
}

/** "#resumes", "resumes" or a channel ID → the ID. */
export async function resolveSlackChannels(names: string[]): Promise<{ ids: string[]; missing: string[]; error?: string }> {
  const ids: string[] = [];
  const wanted = new Set<string>();
  for (const raw of names.map((n) => n.trim()).filter(Boolean)) {
    if (/^[CG][A-Z0-9]{6,}$/.test(raw)) ids.push(raw);
    else wanted.add(raw.replace(/^#/, "").toLowerCase());
  }
  if (!wanted.size) return { ids, missing: [] };
  let cursor = "";
  for (let page = 0; page < 20 && wanted.size; page++) {
    const r = await slackApi<{ channels?: { id: string; name: string }[]; response_metadata?: { next_cursor?: string } }>("conversations.list", {
      types: "public_channel,private_channel",
      exclude_archived: "true",
      limit: "1000",
      ...(cursor ? { cursor } : {}),
    });
    if (!r.ok) return { ids, missing: [...wanted], error: r.error };
    for (const c of r.channels ?? []) if (wanted.delete(c.name.toLowerCase())) ids.push(c.id);
    cursor = r.response_metadata?.next_cursor ?? "";
    if (!cursor) break;
  }
  return { ids, missing: [...wanted] };
}

async function downloadSlackFile(f: SlackFile): Promise<Uint8Array> {
  const res = await fetch(f.url_private_download!, { headers: { authorization: `Bearer ${env().SLACK_BOT_TOKEN}` }, signal: AbortSignal.timeout(30_000) });
  if (!res.ok) throw new Error(`download failed (${res.status})`);
  // Slack answers a missing files:read scope with its sign-in page, not an error status.
  if ((res.headers.get("content-type") ?? "").includes("text/html")) throw new Error("Slack sent a web page instead of the file (the app needs the files:read scope)");
  return new Uint8Array(await res.arrayBuffer());
}

/**
 * Reads new resume files from the workspace's Slack channels into the inbox, attaching the
 * ones that match one candidate. Returns the candidates whose resume changed (to rebuild).
 */
export async function syncSlackResumes(workspaceId: string, opts: { admin?: Admin; deadline?: number; now?: Date } = {}) {
  const admin = opts.admin ?? createAdminClient();
  const now = opts.now ?? new Date();
  const result = { files: 0, attached: 0, waiting: 0, candidates: [] as string[], error: undefined as string | undefined };
  if (!env().SLACK_BOT_TOKEN) return { ...result, error: "SLACK_BOT_TOKEN is not set" };
  const { data: settings } = await admin.from("workspace_settings").select("mpc_resume_channels, mpc_slack_synced_at").eq("workspace_id", workspaceId).single();
  const channels = (settings?.mpc_resume_channels as string[] | null) ?? [];
  if (!channels.length) return result;
  const last = settings?.mpc_slack_synced_at as string | null;
  const oldest = (last ? Date.parse(last) - 3_600_000 : now.getTime() - MPC_SLACK_LOOKBACK_DAYS * 86_400_000) / 1000;

  const known = new Set<string>();
  const candidates = await loadCandidates(admin, workspaceId);
  const errors: string[] = [];
  let complete = true;

  for (const channel of channels) {
    let cursor = "";
    for (let page = 0; page < 10; page++) {
      if (opts.deadline && Date.now() > opts.deadline) {
        complete = false;
        break;
      }
      const r = await slackApi<{ messages?: SlackMessage[]; response_metadata?: { next_cursor?: string } }>("conversations.history", {
        channel,
        oldest: oldest.toFixed(6),
        limit: "200",
        ...(cursor ? { cursor } : {}),
      });
      if (!r.ok) {
        errors.push(`${channel}: ${r.error}`);
        complete = false;
        break;
      }
      // Files already read (in the inbox, attached or dismissed) are never read again.
      const pageFiles = (r.messages ?? []).flatMap((m) => (m.files ?? []).map((f) => f.id));
      if (pageFiles.length) {
        const { data: seen } = await admin.from("mpc_resume_inbox").select("slack_file_id").eq("workspace_id", workspaceId).in("slack_file_id", pageFiles);
        for (const row of seen ?? []) known.add(row.slack_file_id as string);
      }
      for (const m of r.messages ?? []) {
        for (const f of m.files ?? []) {
          const filename = f.name || f.title || "resume";
          if (known.has(f.id) || !isResumeFile(filename) || !f.url_private_download || (f.size ?? 0) > RESUME_MAX_BYTES) continue;
          known.add(f.id);
          result.files++;
          let text: string;
          try {
            text = await extractResumeText(await downloadSlackFile(f), filename);
          } catch (e) {
            logger.warn("mpc.slack_resume_unreadable", { workspaceId, file: f.id, error: (e as Error).message });
            if (/files:read/.test((e as Error).message)) errors.push((e as Error).message);
            continue;
          }
          const emails = [...new Set([...emailsIn(text), ...emailsIn(m.text ?? "")])];
          const postedAt = new Date(Number(m.ts) * 1000).toISOString();
          const match = matchResume(candidates, { emails, filename, messageText: m.text, resumeText: text });
          const { data: row } = await admin
            .from("mpc_resume_inbox")
            .upsert(
              {
                workspace_id: workspaceId,
                slack_file_id: f.id,
                slack_channel: channel,
                slack_ts: m.ts,
                slack_permalink: f.permalink ?? null,
                posted_by: m.user ?? null,
                message_text: (m.text ?? "").slice(0, 2000) || null,
                filename,
                resume_text: text,
                emails,
                status: "unmatched",
                posted_at: postedAt,
              },
              { onConflict: "workspace_id,slack_file_id", ignoreDuplicates: true },
            )
            .select("id")
            .maybeSingle();
          if (match && row?.id) {
            await attachInboxResume({ workspaceId, inboxId: row.id as string, candidateId: match, admin });
            result.attached++;
            if (!result.candidates.includes(match)) result.candidates.push(match);
          } else result.waiting++;
        }
      }
      cursor = r.response_metadata?.next_cursor ?? "";
      if (!cursor) break;
    }
  }
  result.error = errors.length ? errors.join("; ") : undefined;
  await admin
    .from("workspace_settings")
    .update(complete ? { mpc_slack_synced_at: now.toISOString(), mpc_slack_error: result.error ?? null } : { mpc_slack_error: result.error ?? null })
    .eq("workspace_id", workspaceId);
  return result;
}
