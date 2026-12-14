import type { Metadata } from "next";
import { assessmentFromRow } from "@/lib/campaigns/recruiter-brain-assessment";
import type { CompanyBrief } from "@/lib/intel/company-brief";
import { Sparkles } from "lucide-react";
import { requirePageContext } from "@/lib/auth/context";
import { hasRole } from "@/lib/db/types";
import { EmptyState, PageBody, PageHeader } from "@/components/shell/page";
import { DraftCard, type DraftView } from "@/components/drafts/draft-card";
import { HeldBack, type HeldView } from "@/components/drafts/held-back";
import { PlayResults } from "@/components/drafts/play-results";
import { loadInsights, type Insights, type Play } from "@/lib/intel/insights";
import { STEP_LABEL } from "@/lib/campaigns/sequence";
import { TRACK_LABEL, type StepTrack } from "@/lib/campaigns/triggers";
import { drafterMode } from "@/lib/ai/drafter";
import { DraftsRefresher } from "./refresher";

export const metadata: Metadata = { title: "Drafts" };

/** The lead's LinkedIn profile, only as an http(s) link. */
function profileUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  const u = /^https?:\/\//i.test(url) ? url : `https://${url.replace(/^\/+/, "")}`;
  try {
    return ["http:", "https:"].includes(new URL(u).protocol) ? u : null;
  } catch {
    return null;
  }
}

/** Leads RecruiterBrain held back (wait / skip) in the last 30 days, newest first. */
async function loadHeld(supabase: Awaited<ReturnType<typeof requirePageContext>>["supabase"], workspaceId: string) {
  const { data } = await supabase
    .from("outreach_decisions")
    .select("id, play, reason, revisit_at, created_at, step_id, assessment, prospects(first_name, last_name, company, job_title, linkedin_url), campaigns(id, name)")
    .eq("workspace_id", workspaceId)
    .in("status", ["waiting", "skipped"])
    .gt("created_at", new Date(Date.now() - 30 * 86400_000).toISOString())
    .order("created_at", { ascending: false })
    .limit(50);
  return data ?? [];
}

export default async function DraftsPage() {
  const { supabase, workspace } = await requirePageContext();
  // ai_drafts.step_id has no foreign key to campaign_steps, so PostgREST cannot embed it:
  // load the steps in a second query instead (embedding it made the whole query fail).
  const { data, error } = await supabase
    .from("ai_drafts")
    .select("*, prospects(first_name, last_name, company, job_title, linkedin_url), campaigns(id, name)")
    .eq("workspace_id", workspace.id)
    .eq("status", "pending")
    .order("created_at", { ascending: true })
    .limit(200);
  if (error) throw new Error(`Could not load drafts: ${error.message}`);
  const stepIds = [...new Set((data ?? []).map((r) => r.step_id).filter((id): id is string => !!id))];
  const { data: steps } = stepIds.length
    ? await supabase.from("campaign_steps").select("id, action, track").in("id", stepIds)
    : { data: [] as { id: string; action: keyof typeof STEP_LABEL; track: StepTrack }[] };
  const stepById = new Map((steps ?? []).map((s) => [s.id, s as { id: string; action: keyof typeof STEP_LABEL; track: StepTrack }]));

  // Conversation context, so a reviewer can judge the draft against what was said.
  // Step drafts may have no conversation_id: find the chat by prospect + sending account.
  const rows = data ?? [];
  const accountIds = [...new Set(rows.map((r) => r.account_id as string))];
  const missingConv = rows.filter((r) => !r.conversation_id);
  const [{ data: accs }, { data: convs }] = await Promise.all([
    accountIds.length ? supabase.from("linkedin_accounts").select("id, display_name").in("id", accountIds) : Promise.resolve({ data: [] as { id: string; display_name: string | null }[] }),
    missingConv.length
      ? supabase.from("conversations").select("id, prospect_id, account_id").eq("workspace_id", workspace.id).in("prospect_id", [...new Set(missingConv.map((r) => r.prospect_id as string))])
      : Promise.resolve({ data: [] as { id: string; prospect_id: string | null; account_id: string }[] }),
  ]);
  const accountName = new Map((accs ?? []).map((a) => [a.id as string, (a.display_name as string | null) ?? "Account"]));
  const convFor = (r: (typeof rows)[number]): string | null =>
    (r.conversation_id as string | null) ?? (convs ?? []).find((c) => c.prospect_id === r.prospect_id && c.account_id === r.account_id)?.id ?? null;
  const convIds = [...new Set(rows.map(convFor).filter((id): id is string => !!id))];
  const CONTEXT = 12;
  const { data: msgs } = convIds.length
    ? await supabase.from("messages").select("conversation_id, direction, body, sent_at").in("conversation_id", convIds).order("sent_at", { ascending: false }).limit(Math.min(3000, convIds.length * 40))
    : { data: [] as { conversation_id: string; direction: "inbound" | "outbound"; body: string; sent_at: string }[] };
  const thread = new Map<string, { direction: "inbound" | "outbound"; body: string; sent_at: string }[]>();
  for (const m of msgs ?? []) {
    const list = thread.get(m.conversation_id as string) ?? [];
    if (list.length < CONTEXT) list.push({ direction: m.direction as "inbound" | "outbound", body: m.body as string, sent_at: m.sent_at as string });
    thread.set(m.conversation_id as string, list);
  }
  // "RecruiterBrain picks the play" drafts: the reason behind each play.
  const decisionIds = [...new Set(rows.map((r) => r.decision_id as string | null).filter((id): id is string => !!id))];
  const { data: decisions } = decisionIds.length
    ? await supabase.from("outreach_decisions").select("id, reason, company, assessment").in("id", decisionIds)
    : { data: [] as { id: string; reason: string | null; company: CompanyBrief | null }[] };
  const reasonOf = new Map((decisions ?? []).map((x) => [x.id as string, (x.reason as string | null) ?? null]));
  // RecruiterBrain reply drafts: the reason and the company brief from their plan.
  const planIds = [...new Set(rows.map((r) => r.reply_plan_id as string | null).filter((id): id is string => !!id))];
  const { data: plans } = planIds.length
    ? await supabase.from("reply_plans").select("id, reason, company, assessment").in("id", planIds)
    : { data: [] as { id: string; reason: string | null; company: CompanyBrief | null }[] };
  const planReason = new Map((plans ?? []).map((x) => [x.id as string, (x.reason as string | null) ?? null]));
  const planCompany = new Map((plans ?? []).map((x) => [x.id as string, (x.company as CompanyBrief | null) ?? null]));
  const companyOf = new Map((decisions ?? []).map((x) => [x.id as string, (x.company as CompanyBrief | null) ?? null]));
  const assessmentOf = new Map([...(decisions ?? []), ...(plans ?? [])].map((x) => [x.id as string, assessmentFromRow((x as { assessment?: unknown }).assessment)]));

  const heldRows = await loadHeld(supabase, workspace.id);
  // Held leads on a hand-off step: "Pitch anyway" means handing them off.
  const heldStepIds = [...new Set(heldRows.map((h) => h.step_id as string | null).filter((id): id is string => !!id && !stepById.has(id)))];
  const { data: heldSteps } = heldStepIds.length ? await supabase.from("campaign_steps").select("id, action").in("id", heldStepIds) : { data: [] as { id: string; action: string }[] };
  const handoffStep = new Set([...(steps ?? []), ...(heldSteps ?? [])].filter((s) => s.action === "handoff").map((s) => s.id as string));
  const held: HeldView[] = heldRows.map((h) => {
    const p = h.prospects as unknown as { first_name: string | null; last_name: string | null; company: string | null; job_title: string | null; linkedin_url: string | null } | null;
    return {
      id: h.id as string, play: h.play as "wait" | "skip" | "suppress", reason: (h.reason as string | null) ?? null, revisitAt: (h.revisit_at as string | null) ?? null, createdAt: h.created_at as string,
      prospectName: [p?.first_name, p?.last_name].filter(Boolean).join(" ") || "Prospect",
      prospectUrl: profileUrl(p?.linkedin_url),
      prospectLine: [p?.job_title, p?.company].filter(Boolean).join(" at ") || null,
      campaign: h.campaigns as unknown as { id: string; name: string } | null,
      handoff: handoffStep.has(h.step_id as string),
      assessment: assessmentFromRow(h.assessment),
    };
  });
  let insights: Insights | null = null;
  try {
    insights = await loadInsights(supabase, workspace.id);
  } catch {
    insights = null; // results are a nice-to-have on this page
  }

  const canReview = hasRole(workspace.role, "member");
  const drafts: DraftView[] = rows.map((r) => {
    const p = r.prospects as unknown as { first_name: string | null; last_name: string | null; company: string | null; job_title: string | null; linkedin_url: string | null } | null;
    const step = r.step_id ? stepById.get(r.step_id) ?? null : null;
    const conv = convFor(r);
    return {
      id: r.id, source: r.source, channel: r.channel, action: r.action, subject: r.subject, body: r.body, ai_body: r.ai_body, review_reason: r.review_reason, model: r.model,
      created_at: r.created_at, error: r.error, conversationId: conv,
      senderName: accountName.get(r.account_id) ?? null,
      context: conv ? [...(thread.get(conv) ?? [])].reverse() : [],
      prospectName: [p?.first_name, p?.last_name].filter(Boolean).join(" ") || "Prospect",
      prospectUrl: profileUrl(p?.linkedin_url),
      prospectLine: [p?.job_title, p?.company].filter(Boolean).join(" at ") || null,
      campaign: r.campaigns as unknown as { id: string; name: string } | null,
      stepLabel: step ? `${step.track && step.track !== "main" ? `${TRACK_LABEL[step.track]}: ` : ""}${STEP_LABEL[step.action]}` : r.source === "reply" ? (r.reply_plan_id ? "RecruiterBrain reply" : "Reply suggestion") : null,
      play: (r.play as Play | null) ?? null,
      playReason: r.decision_id ? reasonOf.get(r.decision_id as string) ?? null : r.reply_plan_id ? planReason.get(r.reply_plan_id as string) ?? null : null,
      handoff: step?.action === "handoff",
      company: r.decision_id ? companyOf.get(r.decision_id as string) ?? null : r.reply_plan_id ? planCompany.get(r.reply_plan_id as string) ?? null : null,
      assessment: assessmentOf.get((r.decision_id ?? r.reply_plan_id) as string) ?? null,
    };
  });
  const mode = drafterMode();

  return (
    <PageBody>
      <DraftsRefresher workspaceId={workspace.id} />
      <PageHeader
        title="Drafts"
        description="Messages written by AI, waiting for a person. Edit anything before approving. Approved messages go through the same limits and safety checks as every other send."
      />
      {mode === "off" && <p className="mb-4 rounded-lg border border-warning/40 bg-warning/10 px-3 py-2 text-sm">AI drafting is off on this deployment: set OPENAI_API_KEY to enable it.</p>}
      {drafts.length === 0 ? (
        <EmptyState
          icon={Sparkles}
          title="Nothing to review"
          description="Turn on “Written by AI” for a campaign step, or wait for a LinkedIn reply: RecruiterBrain's suggested messages show up here."
        />
      ) : (
        <div className="space-y-4">
          {!canReview && <p className="text-sm text-muted-foreground">You have read-only access to this workspace.</p>}
          {drafts.map((d) => (canReview ? <DraftCard key={`${d.id}:${d.ai_body}`} draft={d} /> : <pre key={d.id} className="rounded-xl border p-4 text-sm whitespace-pre-wrap">{d.body}</pre>))}
        </div>
      )}
      {held.length > 0 && (
        <section className="mt-8 space-y-2">
          <h2 className="text-sm font-medium">Held back by RecruiterBrain</h2>
          <p className="text-xs text-muted-foreground">Leads RecruiterBrain chose not to message for now. Waiting leads come back on their date, or sooner if they change jobs or hit a work anniversary.</p>
          <HeldBack items={held} canReview={canReview} />
        </section>
      )}
      {insights && insights.totalSent > 0 && (
        <section className="mt-8">
          <PlayResults insights={insights} />
        </section>
      )}
    </PageBody>
  );
}
