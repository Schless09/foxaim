import "server-only";
/**
 * Relationship memory: facts about a person, kept on the company-wide person
 * (person_facts), learned from what they write in any workspace or added by a
 * teammate. RecruiterBrain reads every active fact; a workspace's people see
 * only the facts learned in their workspace. See notes/recruiter-brain.md.
 */
import { createAdminClient } from "@/lib/supabase/admin";
import { logger } from "@/lib/logger";
import { stripQuotedReply } from "@/lib/ai/reply-text";
import { extractFacts } from "@/lib/ai/memory-extractor";
import type { FactKind } from "./fact-kinds";

const DAY = 86400_000;
/** How long a fact is trusted when the model gave no date, by kind (null: until replaced). */
const DEFAULT_DAYS: Record<FactKind, number | null> = { job_search: 180, timing: 365, preference: 730, constraint: 365, career_goal: 730, relationship: null, other: 365 };
const INFERRED_MAX_DAYS = 180;
/** Facts RecruiterBrain reads (newest first). */
const READ_LIMIT = 30;
/** Older replies memory reads per backfill run (each is a model call). */
const BACKFILL_PER_RUN = 40;

export type PersonFact = {
  id: string;
  kind: FactKind;
  statement: string;
  certainty: "confirmed" | "inferred";
  source: "reply" | "person";
  quote: string | null;
  workspace_id: string | null;
  observed_at: string;
  expires_at: string | null;
};

const FACT_COLUMNS = "id, kind, statement, certainty, source, quote, workspace_id, observed_at, expires_at";

async function personOf(prospectId: string): Promise<{ personId: string; companyId: string } | null> {
  const admin = createAdminClient();
  const { data: p } = await admin.from("prospects").select("person_id").eq("id", prospectId).maybeSingle();
  if (!p?.person_id) return null;
  const { data: pe } = await admin.from("people").select("company_id").eq("id", p.person_id).maybeSingle();
  return pe ? { personId: p.person_id as string, companyId: pe.company_id as string } : null;
}

/** Active, unexpired facts about the person behind this prospect, newest first. */
export async function activeFacts(prospectId: string, opts: { workspaceId?: string; now?: Date } = {}): Promise<PersonFact[]> {
  const who = await personOf(prospectId);
  if (!who) return [];
  let q = createAdminClient().from("person_facts").select(FACT_COLUMNS).eq("person_id", who.personId).eq("status", "active");
  if (opts.workspaceId) q = q.eq("workspace_id", opts.workspaceId);
  const { data } = await q.order("observed_at", { ascending: false }).limit(READ_LIMIT);
  const now = (opts.now ?? new Date()).toISOString();
  return ((data ?? []) as PersonFact[]).filter((f) => !f.expires_at || f.expires_at > now);
}

/**
 * Memory as RecruiterBrain reads it. Facts learned in another workspace are
 * marked: RecruiterBrain may use them to judge, never reveal them.
 */
export function renderMemory(facts: PersonFact[], workspaceId: string): string | null {
  if (!facts.length) return null;
  return facts
    .map((f) => {
      const where = f.workspace_id && f.workspace_id !== workspaceId ? ", learned elsewhere" : "";
      const how = f.certainty === "confirmed" ? (f.source === "person" ? "noted by the team" : "they said") : "inferred";
      const quote = f.quote ? ` ("${f.quote}")` : "";
      return `- [${f.kind}, ${how}, ${f.observed_at.slice(0, 10)}${where}] ${f.statement}${quote}`;
    })
    .join("\n");
}

/** Memory for a RecruiterBrain call (best effort: never blocks a decision). */
export async function memoryFor(prospectId: string, workspaceId: string, now = new Date()): Promise<string | null> {
  try {
    return renderMemory(await activeFacts(prospectId, { now }), workspaceId);
  } catch (e) {
    logger.warn("memory.read_failed", { prospect: prospectId, error: e instanceof Error ? e.message : String(e) });
    return null;
  }
}

function expiry(kind: FactKind, certainty: "confirmed" | "inferred", expiresOn: string | null, observed: Date): string | null {
  if (expiresOn) return new Date(`${expiresOn}T23:59:59Z`).toISOString();
  const days = certainty === "inferred" ? Math.min(DEFAULT_DAYS[kind] ?? INFERRED_MAX_DAYS, INFERRED_MAX_DAYS) : DEFAULT_DAYS[kind];
  return days == null ? null : new Date(observed.getTime() + days * DAY).toISOString();
}

/**
 * Reads one reply into memory. Returns how many facts were learned, or null
 * when memory couldn't read it now (the backfill tries again later).
 */
export async function learnFromReply(r: {
  workspaceId: string; prospectId: string; conversationId: string | null; classificationId: string | null;
  text: string; at: string; channel: "linkedin" | "email"; lastOutbound?: string | null;
}): Promise<number | null> {
  const admin = createAdminClient();
  const who = await personOf(r.prospectId);
  const markRead = async () => {
    if (r.classificationId) await admin.from("reply_classifications").update({ memory_at: new Date().toISOString() }).eq("id", r.classificationId);
  };
  const reply = stripQuotedReply(r.text).trim();
  if (!who || !reply) {
    await markRead();
    return 0;
  }
  const { data: prospect } = await admin.from("prospects").select("first_name, last_name").eq("id", r.prospectId).maybeSingle();
  const known = await activeFacts(r.prospectId, { now: new Date(r.at) });
  const out = await extractFacts({
    reply,
    channel: r.channel,
    lastOutbound: r.lastOutbound ?? null,
    name: [prospect?.first_name, prospect?.last_name].filter(Boolean).join(" ") || null,
    known: known.map((k) => ({ id: k.id, kind: k.kind, statement: k.statement, observed: k.observed_at.slice(0, 10) })),
    today: r.at.slice(0, 10),
  });
  if (!out) return null;
  const observed = new Date(r.at);
  let firstId: string | null = null;
  for (const f of out.facts) {
    const { data, error } = await admin
      .from("person_facts")
      .insert({
        person_id: who.personId, company_id: who.companyId, kind: f.kind, statement: f.statement, certainty: f.certainty, source: "reply", quote: f.quote,
        workspace_id: r.workspaceId, prospect_id: r.prospectId, conversation_id: r.conversationId, reply_classification_id: r.classificationId,
        observed_at: observed.toISOString(), expires_at: expiry(f.kind, f.certainty, f.expiresOn, observed),
      })
      .select("id")
      .single();
    if (error) logger.warn("memory.insert_failed", { prospect: r.prospectId, error: error.message });
    else firstId ??= (data as { id: string }).id;
  }
  if (out.retire.length) {
    await admin.from("person_facts").update({ status: "superseded", superseded_by: firstId }).in("id", out.retire).eq("person_id", who.personId).eq("status", "active");
  }
  await markRead();
  if (out.facts.length) logger.info("memory.learned", { prospect: r.prospectId, facts: out.facts.length, retired: out.retire.length });
  return out.facts.length;
}

/** Replies memory hasn't read yet (from before it existed, or when the model was down), oldest first. */
export async function runMemoryBackfill(opts: { deadline?: number; limit?: number } = {}): Promise<{ read: number; facts: number; failed: number }> {
  const admin = createAdminClient();
  const deadline = opts.deadline ?? Date.now() + 60_000;
  const { data } = await admin
    .from("reply_classifications")
    .select("id, workspace_id, prospect_id, conversation_id, channel, source_ref, summary, created_at")
    .is("memory_at", null)
    .not("prospect_id", "is", null)
    .order("created_at", { ascending: true })
    .limit(opts.limit ?? BACKFILL_PER_RUN);
  const out = { read: 0, facts: 0, failed: 0 };
  for (const rc of data ?? []) {
    if (Date.now() > deadline) break;
    let text: string | null = null;
    if (rc.conversation_id && rc.source_ref) {
      const { data: m } = await admin.from("messages").select("body").eq("conversation_id", rc.conversation_id).eq("unipile_message_id", rc.source_ref).maybeSingle();
      text = (m?.body as string | null) ?? null;
    }
    // No stored text (an email reply): the classifier's summary is the best record of it.
    text ??= rc.summary ? `(Summary of their reply) ${rc.summary}` : null;
    const n = await learnFromReply({
      workspaceId: rc.workspace_id as string, prospectId: rc.prospect_id as string, conversationId: (rc.conversation_id as string | null) ?? null, classificationId: rc.id as string,
      text: text ?? "", at: rc.created_at as string, channel: rc.channel === "email" ? "email" : "linkedin",
    }).catch((e) => {
      logger.warn("memory.backfill_failed", { classification: rc.id, error: (e as Error).message });
      return null;
    });
    if (n == null) {
      out.failed++;
      if (out.failed >= 3) break; // the model is down: try again next run
      continue;
    }
    out.read++;
    out.facts += n;
  }
  if (out.read || out.failed) logger.info("memory.backfill", out);
  return out;
}

/** A teammate writes down something they learned (in a call, by email...). */
export async function addFact(args: { workspaceId: string; prospectId: string; kind: FactKind; statement: string; userId: string; expiresOn?: string | null }): Promise<string> {
  const who = await personOf(args.prospectId);
  if (!who) throw new Error("This prospect has no LinkedIn profile to remember things about");
  const observed = new Date();
  const { data, error } = await createAdminClient()
    .from("person_facts")
    .insert({
      person_id: who.personId, company_id: who.companyId, kind: args.kind, statement: args.statement.trim().slice(0, 300), certainty: "confirmed", source: "person",
      workspace_id: args.workspaceId, prospect_id: args.prospectId, created_by: args.userId, observed_at: observed.toISOString(),
      expires_at: expiry(args.kind, "confirmed", args.expiresOn ?? null, observed),
    })
    .select("id")
    .single();
  if (error) throw new Error(error.message);
  return (data as { id: string }).id;
}

/** A teammate removes a wrong fact. Only facts learned in their workspace. */
export async function retractFact(args: { workspaceId: string; factId: string; userId: string }): Promise<boolean> {
  const { data } = await createAdminClient()
    .from("person_facts")
    .update({ status: "retracted", retracted_by: args.userId })
    .eq("id", args.factId)
    .eq("workspace_id", args.workspaceId)
    .eq("status", "active")
    .select("id");
  return !!data?.length;
}
