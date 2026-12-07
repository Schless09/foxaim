import type { Metadata } from "next";
import { Sparkles } from "lucide-react";
import { requirePageContext } from "@/lib/auth/context";
import { hasRole } from "@/lib/db/types";
import { EmptyState, PageBody, PageHeader } from "@/components/shell/page";
import { DraftCard, type DraftView } from "@/components/drafts/draft-card";
import { STEP_LABEL } from "@/lib/campaigns/sequence";
import { TRACK_LABEL, type StepTrack } from "@/lib/campaigns/triggers";
import { drafterMode } from "@/lib/ai/drafter";
import { DraftsRefresher } from "./refresher";

export const metadata: Metadata = { title: "Drafts" };

export default async function DraftsPage() {
  const { supabase, workspace } = await requirePageContext();
  // ai_drafts.step_id has no foreign key to campaign_steps, so PostgREST cannot embed it:
  // load the steps in a second query instead (embedding it made the whole query fail).
  const { data, error } = await supabase
    .from("ai_drafts")
    .select("*, prospects(first_name, last_name, company, job_title), campaigns(id, name)")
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
  const canReview = hasRole(workspace.role, "member");
  const drafts: DraftView[] = rows.map((r) => {
    const p = r.prospects as unknown as { first_name: string | null; last_name: string | null; company: string | null; job_title: string | null } | null;
    const step = r.step_id ? stepById.get(r.step_id) ?? null : null;
    const conv = convFor(r);
    return {
      id: r.id, source: r.source, channel: r.channel, action: r.action, subject: r.subject, body: r.body, ai_body: r.ai_body, review_reason: r.review_reason, model: r.model,
      created_at: r.created_at, error: r.error, conversationId: conv,
      senderName: accountName.get(r.account_id) ?? null,
      context: conv ? [...(thread.get(conv) ?? [])].reverse() : [],
      prospectName: [p?.first_name, p?.last_name].filter(Boolean).join(" ") || "Prospect",
      prospectLine: [p?.job_title, p?.company].filter(Boolean).join(" at ") || null,
      campaign: r.campaigns as unknown as { id: string; name: string } | null,
      stepLabel: step ? `${step.track && step.track !== "main" ? `${TRACK_LABEL[step.track]}: ` : ""}${STEP_LABEL[step.action]}` : r.source === "reply" ? "Reply suggestion" : null,
    };
  });
  const mode = drafterMode();

  return (
    <PageBody className="max-w-4xl">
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
          description="Turn on “Written by AI” for a campaign step, or wait for an interested reply: suggested messages show up here."
        />
      ) : (
        <div className="space-y-4">
          {!canReview && <p className="text-sm text-muted-foreground">You have read-only access to this workspace.</p>}
          {drafts.map((d) => (canReview ? <DraftCard key={`${d.id}:${d.ai_body}`} draft={d} /> : <pre key={d.id} className="rounded-xl border p-4 text-sm whitespace-pre-wrap">{d.body}</pre>))}
        </div>
      )}
    </PageBody>
  );
}
