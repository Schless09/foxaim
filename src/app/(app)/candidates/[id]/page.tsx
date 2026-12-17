import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { format } from "date-fns";
import { AlertTriangle, ArrowLeft } from "lucide-react";
import { requirePageContext } from "@/lib/auth/context";
import { hasRole } from "@/lib/db/types";
import { mpcEnabled } from "@/lib/mpc/gate";
import {
  experienceSummary,
  formatExperienceDates,
  formatMpcMoney,
  MPC_LEVEL_LABELS,
  MPC_SCOPE_LABELS,
  MPC_STAGE_LABELS,
  MPC_WORK_MODEL_LABELS,
  openMpcQuestions,
  readStoredMpcCandidateProfile,
  type MpcCandidateProfile,
  type MpcFact,
} from "@/lib/mpc/candidateProfile";
import type { MpcDealbreakerFlag } from "@/lib/mpc/dealbreakers";
import { PageBody, PageHeader, Section } from "@/components/shell/page";
import { Badge } from "@/components/ui/badge";
import { candidateMatches, MPC_SEARCH_OPTIONS, type MpcCandidateMatches } from "@/lib/mpc/searches";
import { readJudgments } from "@/lib/mpc/judge";
import { readHiringManagers } from "@/lib/mpc/hiringManagers";
import { mpcJudgeProfileHash } from "@/lib/mpc/matchJudge";
import { createAdminClient } from "@/lib/supabase/admin";
import { mpcNoSearchNote } from "@/lib/mpc/sharedSearchKey";
import { AtlasImport, CandidateActions, ResumeEditor, RunMatching } from "./candidate-actions";

export const metadata: Metadata = { title: "MPC'able Candidate" };
export const maxDuration = 120;

function FactRow({ label, fact, show }: { label: string; fact: MpcFact<unknown>; show?: (v: unknown) => string }) {
  const empty = fact.state === "unknown" || fact.value == null || (Array.isArray(fact.value) && fact.value.length === 0);
  const text = empty ? "Unknown" : show ? show(fact.value) : Array.isArray(fact.value) ? fact.value.join(", ") : String(fact.value);
  return (
    <div className="grid grid-cols-[10rem_1fr] gap-3 py-1.5 text-sm">
      <div className="text-muted-foreground">{label}</div>
      <div className="min-w-0">
        <span className={empty ? "text-muted-foreground" : ""}>{text}</span>
        {!empty && fact.state === "inferred" && <Badge variant="outline" className="ml-2 align-middle text-[10px]">inferred</Badge>}
        {!empty && fact.evidence && <div className="truncate text-xs text-muted-foreground" title={fact.evidence}>“{fact.evidence}”</div>}
      </div>
    </div>
  );
}

const labels = (map: Record<string, string>) => (v: unknown) => (Array.isArray(v) ? v : [v]).map((x) => map[String(x)] ?? String(x)).join(", ");
const yesNo = (v: unknown) => (v ? "Yes" : "No");

function Profile({ p }: { p: MpcCandidateProfile }) {
  return (
    <>
      <Section title="Who they are">
        <div className="px-5 py-3">
          {p.headline && <p className="pb-2 text-sm">{p.headline}</p>}
          <FactRow label="Specialism" fact={p.specialism} />
          <FactRow label="Level" fact={p.level} show={labels(MPC_LEVEL_LABELS)} />
          <FactRow label="Scope" fact={p.scope} show={labels(MPC_SCOPE_LABELS)} />
          <FactRow label="Years" fact={p.years_experience} />
          <FactRow label="Location" fact={p.location} />
        </div>
      </Section>
      <Section title="What they want">
        <div className="px-5 py-3">
          <FactRow label="Roles" fact={p.wants.roles} />
          <FactRow label="Industries" fact={p.wants.industries} />
          <FactRow label="Avoid" fact={p.wants.industries_avoid} />
          <FactRow label="Stages" fact={p.wants.stages} show={labels(MPC_STAGE_LABELS)} />
          <FactRow label="Company size" fact={p.wants.company_sizes} />
          <FactRow label="Work model" fact={p.wants.work_model} show={labels(MPC_WORK_MODEL_LABELS)} />
          <FactRow label="Locations" fact={p.wants.locations} />
          <FactRow label="Relocate" fact={p.wants.relocate} show={yesNo} />
          <FactRow label="Salary floor" fact={p.logistics.salary_floor} show={(v) => formatMpcMoney(v as never)} />
          <FactRow label="Salary target" fact={p.logistics.salary_target} show={(v) => formatMpcMoney(v as never)} />
          <FactRow label="Notice" fact={p.logistics.notice} />
          <FactRow label="Needs sponsorship" fact={p.logistics.needs_sponsorship} show={yesNo} />
          <FactRow label="Other processes" fact={p.logistics.other_processes} />
        </div>
      </Section>
      {(p.no_gos.length > 0 || p.move.push.length > 0 || p.move.pull.length > 0) && (
        <Section title="Why they'd move">
          <div className="space-y-3 px-5 py-3 text-sm">
            {[["No-gos", p.no_gos], ["Leaving because", p.move.push], ["Drawn to", p.move.pull]].map(([label, list]) =>
              (list as MpcCandidateProfile["no_gos"]).length ? (
                <div key={label as string}>
                  <div className="text-xs font-medium text-muted-foreground">{label as string}</div>
                  <ul className="mt-1 list-disc space-y-0.5 pl-5">
                    {(list as MpcCandidateProfile["no_gos"]).map((r, i) => (
                      <li key={i} title={r.evidence}>{r.text}</li>
                    ))}
                  </ul>
                </div>
              ) : null,
            )}
          </div>
        </Section>
      )}
      {p.experience.length > 0 && (
        <Section title="Experience">
          <ul className="divide-y">
            {p.experience.map((e, i) => (
              <li key={i} className="px-5 py-2.5 text-sm">
                <div className="font-medium">{e.title} <span className="font-normal text-muted-foreground">at {e.company}</span></div>
                <div className="text-xs text-muted-foreground">{[formatExperienceDates(e), experienceSummary(e)].filter(Boolean).join(" · ")}</div>
              </li>
            ))}
          </ul>
        </Section>
      )}
      {p.skills.length > 0 && (
        <Section title="Skills">
          <div className="flex flex-wrap gap-1.5 px-5 py-3">
            {p.skills.map((s) => (
              <Badge key={s.name} variant={s.depth === "core" ? "default" : "secondary"} title={s.evidence}>{s.name}</Badge>
            ))}
          </div>
        </Section>
      )}
    </>
  );
}

export default async function CandidatePage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const { supabase, workspace } = await requirePageContext();
  if (!(await mpcEnabled(workspace.id))) notFound();
  const { data: c } = await supabase.from("mpc_candidates").select("*").eq("workspace_id", workspace.id).eq("id", id).maybeSingle();
  if (!c) notFound();
  const { data: items } = await supabase
    .from("mpc_context_items")
    .select("id, kind, source, title, occurred_at, content_text")
    .eq("candidate_id", id)
    .order("occurred_at", { ascending: false, nullsFirst: false });
  const profile = readStoredMpcCandidateProfile(c.profile);
  const flags = (Array.isArray(c.profile_flags) ? c.profile_flags : []) as MpcDealbreakerFlag[];
  const questions = openMpcQuestions(profile);
  const canEdit = hasRole(workspace.role, "member");
  // Matching reads go through the service role: the company stage cache isn't workspace data.
  const admin = createAdminClient();
  const judgments = profile ? await readJudgments(admin, id, mpcJudgeProfileHash(profile)) : undefined;
  const loaded = await candidateMatches({ workspaceId: workspace.id, candidateId: id, profile, judgments, admin }).catch((e: Error) => e);
  const matching = loaded instanceof Error ? loaded : await withHiringManagers(admin, workspace.id, loaded);

  return (
    <PageBody className="max-w-4xl space-y-6">
      <Link href="/candidates" className="inline-flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground">
        <ArrowLeft className="size-3" /> MPC&apos;able Candidates
      </Link>
      <PageHeader
        title={c.full_name as string}
        description={[[c.title, c.company_name].filter(Boolean).join(" at "), c.primary_email].filter(Boolean).join(" · ") || undefined}
        actions={canEdit ? <CandidateActions candidateId={id} status={c.status as string} /> : null}
      />

      {c.profile_error && (
        <div className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-sm text-destructive">
          <AlertTriangle className="mt-0.5 size-4 shrink-0" /> The last profile build failed: {c.profile_error as string}
        </div>
      )}

      {(flags.length > 0 || questions.length > 0) && (
        <Section title="To confirm with them" description="Dealbreakers the call hinted at but the profile doesn't have, then gaps matching needs.">
          <ul className="divide-y text-sm">
            {flags.map((f, i) => (
              <li key={`f${i}`} className="px-5 py-2.5">
                <div className="flex items-center gap-2"><AlertTriangle className="size-3.5 text-amber-600" /> {f.message}</div>
                <div className="mt-0.5 pl-5 text-xs text-muted-foreground">“{f.quote}”</div>
              </li>
            ))}
            {questions.map((q) => (
              <li key={q.id} className="px-5 py-2 text-muted-foreground">{q.label}</li>
            ))}
          </ul>
        </Section>
      )}

      {profile ? (
        <Profile p={profile} />
      ) : (
        <Section title="Profile">
          <p className="px-5 py-4 text-sm text-muted-foreground">No profile yet. Add a resume or a call, then rebuild.</p>
        </Section>
      )}

      <Matches
        result={matching}
        canEdit={canEdit}
        candidateId={id}
        note={profile ? mpcNoSearchNote(profile, (c.title as string | null) ?? "", MPC_SEARCH_OPTIONS) : "Matching starts once the profile is built."}
      />

      <Section title="Atlas" description="Resume, calls and notes from their Atlas record.">
        <AtlasImport candidateId={id} linked={Boolean(c.atlas_person_id)} hasEmail={Boolean(c.primary_email)} canEdit={canEdit} />
      </Section>

      <Section title="Resume" description="Upload a PDF or Word file (the profile rebuilds), or paste the text. Resumes posted in the resume channels are attached automatically.">
        <ResumeEditor candidateId={id} initial={(c.resume_text as string | null) ?? ""} canEdit={canEdit} filename={(c.resume_filename as string | null) ?? null} />
      </Section>

      <Section title="Calls and notes">
        {items?.length ? (
          <ul className="divide-y">
            {items.map((it) => (
              <li key={it.id} className="px-5 py-2.5 text-sm">
                <details>
                  <summary className="cursor-pointer">
                    <span className="font-medium">{it.title || it.kind}</span>{" "}
                    <span className="text-xs text-muted-foreground">
                      {it.source} {it.kind}{it.occurred_at ? ` · ${format(new Date(it.occurred_at as string), "MMM d, yyyy")}` : ""}
                    </span>
                  </summary>
                  <div className="mt-2 max-h-96 overflow-auto whitespace-pre-wrap rounded-md bg-muted/50 p-3 text-xs">{it.content_text as string}</div>
                </details>
              </li>
            ))}
          </ul>
        ) : (
          <p className="px-5 py-4 text-sm text-muted-foreground">Nothing on file.</p>
        )}
      </Section>

      {c.profile_built_at && (
        <p className="text-xs text-muted-foreground">
          Profile built {format(new Date(c.profile_built_at as string), "MMM d, yyyy h:mm a")}{c.profile_model ? ` with ${c.profile_model}` : ""}.
        </p>
      )}
    </PageBody>
  );
}

function Matches({ result, canEdit, candidateId, note }: { result: MpcCandidateMatches | Error; canEdit: boolean; candidateId: string; note: string }) {
  const action = canEdit ? <RunMatching candidateId={candidateId} /> : null;
  if (result instanceof Error) {
    return (
      <Section title="Matches" actions={action}>
        <p className="px-5 py-4 text-sm text-destructive">Couldn&apos;t load matches: {result.message}</p>
      </Section>
    );
  }
  const qualified = result.matches.filter((m) => !m.disqualified_reasons?.length);
  const disqualified = result.matches.filter((m) => m.disqualified_reasons?.length);
  const ran = result.searches.filter((s) => s.last_run_at);
  const failed = result.searches.filter((s) => s.last_run_status === "error");
  const searchLine = result.searches
    .map((s) => `${s.role_kind === "title" ? s.role_title : s.role_family.replace(/_/g, " ")} (${s.role_track}) · ${s.market_kind === "remote" ? "Remote" : s.metro_label}`)
    .join("; ");
  return (
    <Section
      title="Matches"
      description={
        result.searches.length
          ? `Roles open 21 to 50 days on company job boards (Wilbur), when the hiring manager feels the pressure, scored on their profile. Searches: ${searchLine}.`
          : note || "No searches yet."
      }
      actions={action}
    >
      {failed.length > 0 && <p className="px-5 pt-3 text-xs text-destructive">Last read failed: {failed[0].last_run_error}</p>}
      {result.searches.length > 0 && !ran.length ? (
        <p className="px-5 py-4 text-sm text-muted-foreground">Searches are set up and run in the next sweep, or now with Find matches now.</p>
      ) : qualified.length ? (
        <ul className="divide-y">
          {qualified.slice(0, 50).map((m) => (
            <MatchRow key={m.key} m={m} />
          ))}
        </ul>
      ) : result.searches.length ? (
        <p className="px-5 py-4 text-sm text-muted-foreground">No qualified roles among {result.jobs} open 21 to 50 days.</p>
      ) : null}
      {result.newer > 0 && ran.length > 0 && (
        <p className="border-t px-5 py-2.5 text-xs text-muted-foreground">
          {result.newer} newer role{result.newer === 1 ? "" : "s"} (under 21 days) will be matched once they&apos;ve been open 3 weeks.
        </p>
      )}
      {disqualified.length > 0 && (
        <details className="border-t px-5 py-2.5 text-sm">
          <summary className="cursor-pointer text-muted-foreground">Disqualified ({disqualified.length})</summary>
          <ul className="mt-2 space-y-1.5">
            {disqualified.slice(0, 50).map((m) => (
              <li key={m.key} className="text-xs">
                <span className="font-medium">{m.company_name}</span> · {m.role_title}{" "}
                <span className="text-muted-foreground">({(m.disqualified_reasons ?? []).join("; ")})</span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </Section>
  );
}

/** Fills each match's hiring managers from the saved picks for its company and desk. */
async function withHiringManagers(admin: ReturnType<typeof createAdminClient>, workspaceId: string, result: MpcCandidateMatches): Promise<MpcCandidateMatches> {
  const domains = result.matches.map((m) => (m.hm_key ?? "").split("|")[0]).filter(Boolean);
  if (!domains.length) return result;
  const saved = await readHiringManagers(admin, workspaceId, domains);
  return {
    ...result,
    matches: result.matches.map((m) => {
      const record = m.hm_key ? saved.get(m.hm_key) : undefined;
      if (!record) return m;
      return {
        ...m,
        hiring_managers: record.people.map((p) => ({ id: p.slug, full_name: p.full_name, title: p.title, linkedin_profile_url: p.linkedin_url, avatar_url: "", email: p.email, phone: p.phone, contact_lookup: false })),
      };
    }),
  };
}

function MatchRow({ m }: { m: MpcCandidateMatches["matches"][number] }) {
  return (
    <li className="px-5 py-2.5 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{m.company_name}</span>
        {m.company_stage && <Badge variant="outline">{m.company_stage}</Badge>}
        {m.fit_score != null && <Badge variant={m.fit_label === "Strong match" ? "default" : "secondary"}>{m.fit_score} · {m.fit_label}</Badge>}
        {m.judged && <Badge variant="outline">AI reviewed</Badge>}
      </div>
      <div className="mt-0.5">
        {m.job_url ? (
          <a href={m.job_url} target="_blank" rel="noreferrer" className="underline-offset-2 hover:underline">{m.role_title}</a>
        ) : (
          m.role_title
        )}
        <span className="text-xs text-muted-foreground">
          {m.job_location ? ` · ${m.job_location}` : ""}
          {m.date_posted ? ` · posted ${format(new Date(m.date_posted), "MMM d")}` : ""}
        </span>
      </div>
      {(m.why.lifts.length > 0 || m.why.risks.length > 0 || m.why.open.length > 0) && (
        <div className="mt-1 space-y-0.5 text-xs">
          {m.why.lifts.length > 0 && <div className="text-emerald-700 dark:text-emerald-400">+ {m.why.lifts.slice(0, 3).join(" · ")}</div>}
          {m.why.risks.length > 0 && <div className="text-amber-700 dark:text-amber-400">− {m.why.risks.slice(0, 3).join(" · ")}</div>}
          {m.why.open.length > 0 && <div className="text-muted-foreground">? {m.why.open.slice(0, 3).join(" · ")}</div>}
        </div>
      )}
      {m.hiring_managers.length > 0 && (
        <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-xs">
          <span className="text-muted-foreground">Hiring managers:</span>
          {m.hiring_managers.map((hm) => (
            <span key={hm.id}>
              {hm.linkedin_profile_url ? (
                <a href={hm.linkedin_profile_url} target="_blank" rel="noreferrer" className="font-medium underline-offset-2 hover:underline">{hm.full_name}</a>
              ) : (
                <span className="font-medium">{hm.full_name}</span>
              )}
              {hm.title ? <span className="text-muted-foreground">, {hm.title}</span> : null}
              {hm.email ? <span className="text-muted-foreground"> · {hm.email}</span> : null}
              {hm.phone ? <span className="text-muted-foreground"> · {hm.phone}</span> : null}
            </span>
          ))}
        </div>
      )}
    </li>
  );
}
