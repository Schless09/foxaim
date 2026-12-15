import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { formatDistanceToNowStrict } from "date-fns";
import { UserRoundSearch } from "lucide-react";
import { requirePageContext } from "@/lib/auth/context";
import { hasRole } from "@/lib/db/types";
import { mpcEnabled } from "@/lib/mpc/gate";
import { EmptyState, PageBody, PageHeader, Section } from "@/components/shell/page";
import { Badge } from "@/components/ui/badge";
import { InterviewQueue, PassedList, SyncButton, type InterviewView } from "./interview-queue";
import { ResumeChannels, ResumeInbox } from "./resume-inbox";

export const metadata: Metadata = { title: "MPC'able Candidates" };
// "Yes, MPC'able" builds the profile in the same request (two Gemini calls).
export const maxDuration = 120;

const STATUS_LABEL: Record<string, string> = { active: "Active", off_market: "Off market", placed: "Placed", withdrawn: "Withdrawn", archived: "Archived" };

export default async function CandidatesPage() {
  const { supabase, workspace } = await requirePageContext();
  if (!(await mpcEnabled(workspace.id))) notFound();
  const canDecide = hasRole(workspace.role, "member");
  const cols = "id, title, occurred_at, duration_seconds, recorded_by_name, interviewee_name, interviewee_email, share_url, summary_text, decision, decided_at";
  const [{ data: pending }, { data: passed }, { data: candidates }, { data: inbox }, { data: settings }] = await Promise.all([
    supabase.from("mpc_interviews").select(cols).eq("workspace_id", workspace.id).eq("decision", "pending").order("occurred_at", { ascending: false }).limit(200),
    supabase.from("mpc_interviews").select(cols).eq("workspace_id", workspace.id).eq("decision", "not_mpc").order("decided_at", { ascending: false }).limit(50),
    supabase
      .from("mpc_candidates")
      .select("id, full_name, title, company_name, location_text, status, profile_built_at, profile_error, profile_flags, updated_at")
      .eq("workspace_id", workspace.id)
      .neq("status", "archived")
      .order("updated_at", { ascending: false })
      .limit(300),
    supabase
      .from("mpc_resume_inbox")
      .select("id, filename, posted_at, message_text, slack_permalink, resume_text")
      .eq("workspace_id", workspace.id)
      .eq("status", "unmatched")
      .order("posted_at", { ascending: false })
      .limit(100),
    supabase.from("workspace_settings").select("mpc_resume_channels, mpc_slack_error").eq("workspace_id", workspace.id).single(),
  ]);
  const view = (r: Record<string, unknown>): InterviewView => ({
    id: r.id as string,
    title: (r.title as string) || "Untitled call",
    occurredAt: r.occurred_at as string,
    durationSeconds: r.duration_seconds as number | null,
    recordedBy: r.recorded_by_name as string | null,
    name: (r.interviewee_name as string | null) ?? (r.interviewee_email as string | null) ?? "Unknown",
    email: r.interviewee_email as string | null,
    shareUrl: r.share_url as string | null,
    summary: r.summary_text as string | null,
  });

  return (
    <PageBody className="max-w-5xl space-y-6">
      <PageHeader
        title="MPC'able Candidates"
        description="Every Fathom call with someone outside the team shows up here. Say whether they're MPC'able: yes builds their candidate profile, no hides the call. Resumes come from Slack or a PDF upload on the candidate."
        actions={canDecide ? <SyncButton /> : null}
      />

      <Section title={`Interviews to review${pending?.length ? ` (${pending.length})` : ""}`} description="Is this person MPC'able?">
        {pending?.length ? (
          <InterviewQueue items={pending.map(view)} canDecide={canDecide} />
        ) : (
          <EmptyState className="m-5" icon={UserRoundSearch} title="Nothing to review" description="New Fathom calls are pulled in every hour, or press Sync." />
        )}
      </Section>

      <Section title={`Candidates${candidates?.length ? ` (${candidates.length})` : ""}`}>
        {candidates?.length ? (
          <ul className="divide-y">
            {candidates.map((c) => {
              const flags = Array.isArray(c.profile_flags) ? c.profile_flags.length : 0;
              return (
                <li key={c.id}>
                  <Link href={`/candidates/${c.id}`} className="flex items-center gap-3 px-5 py-3 hover:bg-muted/50">
                    <div className="min-w-0 flex-1">
                      <div className="truncate text-sm font-medium">{c.full_name}</div>
                      <div className="truncate text-xs text-muted-foreground">
                        {[c.title, c.company_name].filter(Boolean).join(" at ") || "No title yet"}
                        {c.location_text ? ` · ${c.location_text}` : ""}
                      </div>
                    </div>
                    {c.profile_error ? <Badge variant="destructive">Profile failed</Badge> : !c.profile_built_at ? <Badge variant="secondary">No profile</Badge> : null}
                    {flags > 0 && <Badge variant="outline">{flags} to confirm</Badge>}
                    <Badge variant={c.status === "active" ? "default" : "secondary"}>{STATUS_LABEL[c.status as string] ?? c.status}</Badge>
                    <span className="hidden w-20 text-right text-xs text-muted-foreground sm:block">{formatDistanceToNowStrict(new Date(c.updated_at as string))}</span>
                  </Link>
                </li>
              );
            })}
          </ul>
        ) : (
          <EmptyState className="m-5" title="No candidates yet" description="Say yes to an interview above to make someone a candidate." />
        )}
      </Section>

      {inbox?.length ? (
        <Section title={`Resumes from Slack (${inbox.length})`} description="Files we couldn't match to exactly one candidate.">
          <ResumeInbox
            canEdit={canDecide}
            candidates={(candidates ?? []).map((c) => ({ id: c.id as string, name: c.full_name as string }))}
            items={inbox.map((r) => ({
              id: r.id as string,
              filename: r.filename as string,
              postedAt: r.posted_at as string,
              messageText: r.message_text as string | null,
              permalink: r.slack_permalink as string | null,
              preview: String(r.resume_text ?? "").slice(0, 160).replace(/\s+/g, " "),
            }))}
          />
        </Section>
      ) : null}

      <Section title="Resume channels" description="Slack channels where resumes get posted.">
        <ResumeChannels
          canEdit={canDecide}
          initial={((settings?.mpc_resume_channels as string[] | null) ?? []).join(", ")}
          error={(settings?.mpc_slack_error as string | null) ?? null}
        />
      </Section>

      {passed?.length ? (
        <Section title="Not MPC'able" description="Calls you passed on. Undo puts one back in the queue.">
          <PassedList items={passed.map(view)} canDecide={canDecide} />
        </Section>
      ) : null}
    </PageBody>
  );
}
