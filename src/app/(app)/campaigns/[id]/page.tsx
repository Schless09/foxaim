import Link from "next/link";
import { notFound } from "next/navigation";
import { formatDistanceToNowStrict } from "date-fns";
import { Clock, Pencil } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { requirePageContext } from "@/lib/auth/context";
import { hasRole, type Campaign, type CampaignStep, type LinkedInAccount } from "@/lib/db/types";
import { Button } from "@/components/ui/button";
import { AudienceBadge, CampaignStatusBadge } from "@/components/status";
import { PageBody, Section } from "@/components/shell/page";
import { Pill } from "@/components/status";
import { STEP_LABEL } from "@/lib/campaigns/sequence";
import { PersonAvatar } from "@/components/person-avatar";
import { INTENT_LABEL, INTENT_TONE, isTrackActive, REPLY_INTENTS, type ReplyIntent } from "@/lib/campaigns/intents";
import { STEP_TRACKS, stepsForTrack, TRACK_LABEL, triggersOf, type StepTrack } from "@/lib/campaigns/triggers";
import { describeSenderRule } from "@/lib/campaigns/step-senders";
import { CampaignControls } from "./controls";
import { SendersPanel } from "./senders-panel";
import { CampaignProspects, type Invite } from "./prospects";
import { loadHandoffTargets } from "@/lib/handoffs/targets";
import { FirstDegreeBanner } from "./first-degree-banner";
import { createAdminClient } from "@/lib/supabase/admin";
import { findRecentContacts } from "@/lib/campaigns/recent-contact";
import { describeContactors, summarizeRecentContacts } from "@/lib/campaigns/recent-contact-summary";
import { describeTeammates, findTeamConnections, summarizeTeamConnections } from "@/lib/campaigns/team-connections";
import { countVerdicts, findPriorOutreach } from "@/lib/campaigns/prior-outreach";
import { prospectDisplayName } from "@/lib/prospects/display-name";
import { FirstDegreeReview, type FirstDegreeRow } from "./first-degree-review";
import { PROSPECT_STAGES, type ProspectStage } from "./stages";

export default async function CampaignPage({ params, searchParams }: PageProps<"/campaigns/[id]">) {
  const { id } = await params;
  const sp = await searchParams;
  const tab = sp.tab === "prospects" ? "prospects" : sp.tab === "first-degree" ? "first-degree" : "overview";
  const stage: ProspectStage = tab === "prospects" && PROSPECT_STAGES.includes(sp.stage as ProspectStage) ? (sp.stage as ProspectStage) : "all";
  const intent = tab === "prospects" && typeof sp.intent === "string" && (REPLY_INTENTS as readonly string[]).includes(sp.intent) ? (sp.intent as ReplyIntent) : null;
  const { supabase, workspace } = await requirePageContext();
  const { data: c } = await supabase.from("campaigns").select("*").eq("id", id).eq("workspace_id", workspace.id).is("deleted_at", null).maybeSingle();
  if (!c) notFound();
  const campaign = c as Campaign;

  const [{ data: steps }, { data: senders }, { data: cps }, { data: logs }, { data: ownerRows }, { data: inviteJobs }] = await Promise.all([
    supabase.from("campaign_steps").select("*").eq("campaign_id", id).order("position"),
    supabase.from("campaign_senders").select("account_id, is_paused, linkedin_accounts(*)").eq("campaign_id", id),
    supabase.from("campaign_prospects").select("id, status, connection_status, assigned_account_id, current_step, track, reply_intent, last_error, replied_at, connected_at, prospects(id, first_name, last_name, public_identifier, company, job_title, avatar_url, linkedin_url_normalized)").eq("campaign_id", id).order("created_at").limit(5000),
    supabase.from("sending_logs").select("id, account_id, action, outcome, message, created_at, detail, prospects(first_name, last_name)").eq("campaign_id", id).order("created_at", { ascending: false }).limit(40),
    supabase.from("campaign_owners").select("linkedin_accounts(id, display_name, avatar_url)").eq("campaign_id", id).order("created_at"),
    // The connection request each prospect got (or is about to get), with the note as sent.
    supabase.from("sending_jobs").select("campaign_prospect_id, status, rendered_message, completed_at, scheduled_at").eq("campaign_id", id).eq("workspace_id", workspace.id).eq("action", "connection_request").neq("status", "cancelled").order("created_at").limit(5000),
  ]);
  const invites = new Map<string, Invite>();
  for (const j of inviteJobs ?? []) {
    if (!j.campaign_prospect_id) continue;
    invites.set(j.campaign_prospect_id as string, { status: j.status as string, note: (j.rendered_message as string | null) ?? null, at: (j.completed_at as string | null) ?? (j.scheduled_at as string) });
  }
  const owners = (ownerRows ?? []).map((o) => o.linkedin_accounts as unknown as { id: string; display_name: string | null; avatar_url: string | null });

  const rows = (cps ?? []) as unknown as {
    id: string; status: string; connection_status: string; assigned_account_id: string | null; current_step: number; track: string; reply_intent: string | null; replied_at: string | null; last_error: string | null;
    prospects: { id: string; first_name: string | null; last_name: string | null; public_identifier: string | null; company: string | null; job_title: string | null; avatar_url: string | null; linkedin_url_normalized: string };
  }[];
  const allSteps = (steps ?? []) as CampaignStep[];
  const triggers = triggersOf(campaign);
  const senderNames = new Map((senders ?? []).map((x) => [x.account_id as string, (x.linkedin_accounts as unknown as { display_name: string | null } | null)?.display_name ?? "Account"]));
  const senderName = (accountId: string) => senderNames.get(accountId) ?? "a former sender";
  const triggerNote = (t: StepTrack): string =>
    t === "accepted" ? "Starts when they accept the invitation"
    : t === "not_accepted" ? `Starts if they haven't accepted after ${triggers.invite_timeout_days} days`
    : t === "linkedin_reply" ? "Starts when they reply on LinkedIn"
    : t === "email_reply" ? "Starts when they reply by email"
    : `Starts when a reply is classified as “${INTENT_LABEL[t.slice("intent_".length) as ReplyIntent]}”`;
  const count = (f: (r: (typeof rows)[number]) => boolean) => rows.filter(f).length;
  const total = rows.length;
  const invited = count((r) => r.connection_status === "pending" || r.connection_status === "connected");
  const connected = count((r) => r.connection_status === "connected");
  // A reply counts whatever the trigger did with it (stop, keep going, follow-ups).
  const replied = count((r) => Boolean(r.replied_at));
  const intentCounts = REPLY_INTENTS.map((i) => [i, count((r) => r.reply_intent === i)] as const).filter(([, n]) => n > 0);
  const pct = (n: number, d: number) => (d ? `${Math.round((n / d) * 100)}%` : "—");

  const senderViews = (senders ?? []).map((s) => {
    const a = s.linkedin_accounts as unknown as LinkedInAccount;
    const mine = rows.filter((r) => r.assigned_account_id === s.account_id);
    return {
      account: a,
      isPaused: s.is_paused as boolean,
      assigned: mine.length,
      invited: mine.filter((r) => r.connection_status !== "unknown" && r.connection_status !== "not_connected").length,
      connected: mine.filter((r) => r.connection_status === "connected").length,
      replied: mine.filter((r) => Boolean(r.replied_at)).length,
      sent: (logs ?? []).filter((l) => l.account_id === s.account_id && (l.outcome === "success" || l.outcome === "simulated")).length,
    };
  });
  const canManage = hasRole(workspace.role, "manager");
  const canEditSequence = canManage && !["completed", "archived"].includes(campaign.status as string);

  // Never-contacted prospects a teammate is already connected to (only matters
  // when this campaign would send them a connection request), with whatever
  // outreach the team has already sent them, here or in other campaigns.
  let firstDegree: { count: number; teammates: string; stillSyncing: string[]; contactedThisRole: number; movableIds: string[] } | null = null;
  let review: FirstDegreeRow[] = [];
  const teamNames: Record<string, string> = {};
  const sendsInvites = ((steps ?? []) as CampaignStep[]).some((s) => s.action === "connection_request");
  if (sendsInvites && !["completed", "archived"].includes(campaign.status)) {
    const { data: fresh } = await supabase
      .from("campaign_prospects")
      .select("id, prospect_id, prospects(provider_id, public_identifier)")
      .eq("campaign_id", id)
      .eq("current_step", 0)
      .is("invited_at", null)
      .in("status", ["unassigned", "pending"])
      .limit(2000);
    if (fresh?.length) {
      const refs = fresh.map((r) => ({ cpId: r.id as string, prospectId: r.prospect_id as string, p: r.prospects as unknown as { provider_id: string | null; public_identifier: string | null } | null }));
      const tc = await findTeamConnections(
        createAdminClient(),
        workspace.id,
        refs.map((r) => ({ key: r.prospectId, providerId: r.p?.provider_id, publicIdentifier: r.p?.public_identifier })),
      );
      const s = summarizeTeamConnections(tc, senderViews.map((v) => v.account.id));
      for (const a of tc.accounts.values()) teamNames[a.accountId] = a.name;
      if (s.count > 0) {
        const matched = refs.filter((r) => tc.matches.has(r.prospectId));
        const outreach = await findPriorOutreach(supabase, {
          workspaceId: workspace.id,
          campaign: { id, name: campaign.name },
          stepBodies: allSteps.filter((st) => ["connection_request", "message", "inmail", "email"].includes(st.action)).map((st) => st.body),
          prospects: matched.map((r) => ({ id: r.prospectId, providerIds: [r.p?.provider_id, tc.people.get(r.prospectId)?.providerId] })),
        });
        const byProspect = new Map(rows.map((r) => [r.prospects.id, r.prospects]));
        review = matched.map((r) => {
          const p = byProspect.get(r.prospectId);
          const person = tc.people.get(r.prospectId);
          const teammates = tc.matches.get(r.prospectId)!
            .map((aid) => ({ id: aid, usable: !!tc.accounts.get(aid)?.usable, primary: aid === tc.primaryAccountId }))
            .sort((a, b) => Number(b.primary) - Number(a.primary) || Number(b.usable) - Number(a.usable));
          return {
            cpId: r.cpId,
            prospectId: r.prospectId,
            name: prospectDisplayName(p ?? { public_identifier: r.p?.public_identifier }, person?.name),
            headline: [p?.job_title, p?.company].filter(Boolean).join(" · ") || person?.headline || null,
            avatarUrl: p?.avatar_url || person?.avatarUrl || null,
            linkedinUrl: p?.linkedin_url_normalized ?? (r.p?.public_identifier ? `https://www.linkedin.com/in/${r.p.public_identifier}` : "#"),
            providerId: person?.providerId ?? r.p?.provider_id ?? null,
            teammates,
            outreach: outreach.get(r.prospectId)!,
          };
        });
        const v = countVerdicts(review.map((x) => x.outreach));
        firstDegree = {
          count: s.count,
          teammates: describeTeammates(s),
          stillSyncing: s.still_syncing.map((a) => a.name),
          contactedThisRole: v.this_role,
          movableIds: review.filter((x) => x.outreach.verdict !== "this_role").map((x) => x.prospectId),
        };
      }
    }
  }
  const tabs = firstDegree ? (["overview", "prospects", "first-degree"] as const) : (["overview", "prospects"] as const);
  const TAB_LABEL = { overview: "Overview", prospects: "Prospects", "first-degree": `1st connections${firstDegree ? ` · ${firstDegree.count}` : ""}` } as const;

  // Not-yet-contacted prospects another account reached within the contact
  // cooldown: the send-time check will skip them unless they go to that account.
  let recentlyContacted: string | null = null;
  if (!["completed", "archived"].includes(campaign.status)) {
    const fresh = rows.filter((r) => r.current_step === 0 && (r.status === "unassigned" || r.status === "pending")).slice(0, 2000);
    if (fresh.length) {
      const recent = await findRecentContacts(createAdminClient(), workspace.id, fresh.map((r) => r.prospects.id));
      const senderIds = (senders ?? []).map((s) => s.account_id as string);
      const blocked = new Map(
        fresh
          .filter((r) => {
            const m = recent.matches.get(r.prospects.id);
            return m && (r.assigned_account_id ? r.assigned_account_id !== m.accountId : !senderIds.includes(m.accountId));
          })
          .map((r) => [r.prospects.id, recent.matches.get(r.prospects.id)!]),
      );
      if (blocked.size) {
        const s = summarizeRecentContacts(recent.days, blocked, []);
        recentlyContacted = `${s.count === 1 ? "1 prospect was" : `${s.count.toLocaleString()} prospects were`} contacted in the last ${s.days} days by another of your accounts (${describeContactors(s)}). So nobody hears from two of your accounts, this campaign will skip them when it's their turn.`;
      }
    }
  }

  return (
    <PageBody>
      <div className="flex flex-wrap items-start justify-between gap-4 pb-6">
        <div className="min-w-0 space-y-1">
          <div className="flex items-center gap-2"><h1 className="truncate text-xl font-semibold tracking-tight">{campaign.name}</h1><CampaignStatusBadge status={campaign.status} />{campaign.audience || !canManage || ["completed", "archived"].includes(campaign.status) ? <AudienceBadge audience={campaign.audience} /> : <Link href={`/campaigns/${id}/edit?step=1`} className="hover:opacity-80"><AudienceBadge audience={null} /></Link>}</div>
          <p className="text-sm text-muted-foreground">
            {campaign.description ?? "No description"}{campaign.launched_at ? ` · launched ${formatDistanceToNowStrict(new Date(campaign.launched_at), { addSuffix: true })}` : ""}
          </p>
        </div>
        {canManage && (
          <div className="flex gap-2">
            {!["completed", "archived"].includes(campaign.status) && <Button variant="outline" asChild><Link href={`/campaigns/${id}/edit`}><Pencil /> Edit</Link></Button>}
            <CampaignControls id={id} status={campaign.status} />
          </div>
        )}
      </div>

      {firstDegree && tab !== "first-degree" && <FirstDegreeBanner campaignId={id} canManage={canManage} {...firstDegree} />}
      {recentlyContacted && (
        <Alert className="mb-6">
          <Clock />
          <AlertTitle>Some prospects were contacted recently by another account</AlertTitle>
          <AlertDescription>{recentlyContacted}</AlertDescription>
        </Alert>
      )}

      <div className="mb-6 grid grid-cols-2 gap-3 md:grid-cols-6">
        {([
          ["all", "Prospects", total, ""],
          ["invited", "Invited", invited, pct(invited, total)],
          ["connected", "Connected", connected, pct(connected, invited)],
          ["replied", "Replied", replied, pct(replied, total)],
          ["handed_off", "Handed off", count((r) => r.status === "handed_off"), ""],
          ["awaiting", "Awaiting acceptance", count((r) => r.status === "waiting_connection"), ""],
        ] as const).map(([key, l, v, sub]) => {
          const active = tab === "prospects" && !intent && stage === key;
          return (
            <Link
              key={key}
              href={`/campaigns/${id}?tab=prospects${key === "all" ? "" : `&stage=${key}`}`}
              aria-current={active ? "true" : undefined}
              className={`rounded-xl border bg-card p-4 transition-colors hover:border-foreground/30 hover:bg-accent/40 ${active ? "border-foreground ring-1 ring-foreground" : ""}`}
            >
              <p className="text-xs text-muted-foreground">{l}</p>
              <p className="mt-1 text-2xl font-semibold tabular-nums">{v.toLocaleString()}<span className="ml-1.5 text-xs font-normal text-muted-foreground">{sub}</span></p>
            </Link>
          );
        })}
      </div>
      {intentCounts.length > 0 && (
        <div className="-mt-3 mb-6 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
          <span>Replies by intent:</span>
          {intentCounts.map(([i, n]) => (
            <Link key={i} href={`/campaigns/${id}?tab=prospects&intent=${i}`} className={`rounded-full ${intent === i ? "ring-1 ring-foreground" : "hover:opacity-80"}`}>
              <Pill tone={INTENT_TONE[i]}>{INTENT_LABEL[i]} · {n}</Pill>
            </Link>
          ))}
        </div>
      )}

      <div className="mb-4 flex gap-1 border-b">
        {tabs.map((t) => (
          <Link key={t} href={`/campaigns/${id}${t === "overview" ? "" : `?tab=${t}`}`} className={`-mb-px border-b-2 px-3 py-2 text-sm font-medium ${tab === t ? "border-foreground" : "border-transparent text-muted-foreground hover:text-foreground"}`}>{TAB_LABEL[t]}</Link>
        ))}
      </div>

      {tab === "overview" ? (
        <div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_340px]">
          <div className="space-y-6">
            <SendersPanel campaignId={id} senders={senderViews} canManage={canManage} />
            <Section title="Recent activity">
              {(logs ?? []).length === 0 ? <p className="px-5 py-8 text-center text-sm text-muted-foreground">No actions yet.</p> : (
                <ul className="divide-y">
                  {(logs ?? []).map((l) => {
                    const p = l.prospects as unknown as { first_name: string | null; last_name: string | null } | null;
                    const acc = senderViews.find((s) => s.account.id === l.account_id)?.account;
                    return (
                      <li key={l.id} className="flex gap-3 px-5 py-2.5 text-sm">
                        <span className={`mt-1.5 size-1.5 shrink-0 rounded-full ${l.outcome === "failure" ? "bg-destructive" : l.outcome === "unknown" ? "bg-warning" : "bg-success"}`} />
                        <div className="min-w-0 flex-1">
                          <p><span className="font-medium">{STEP_LABEL[l.action as keyof typeof STEP_LABEL] ?? l.action}</span> to {[p?.first_name, p?.last_name].filter(Boolean).join(" ") || "prospect"} <span className="text-muted-foreground">via {l.action === "email" ? "email" : acc?.display_name ?? "account"} · {l.outcome}</span></p>
                          {l.message && <p className="truncate text-xs text-muted-foreground">{l.message}</p>}
                          {l.outcome === "failure" && <p className="truncate text-xs text-destructive">{String((l.detail as { error?: string })?.error ?? "")}</p>}
                        </div>
                        <span className="shrink-0 text-xs text-muted-foreground">{formatDistanceToNowStrict(new Date(l.created_at), { addSuffix: true })}</span>
                      </li>
                    );
                  })}
                </ul>
              )}
            </Section>
          </div>
          <div className="space-y-6">
            <Section title="Relationship owners">
              {owners.length === 0 ? (
                <p className="px-5 py-4 text-sm text-muted-foreground">None. Add owners in the campaign&apos;s Senders step to ask them to connect from the Unibox.</p>
              ) : (
                <ul className="divide-y">
                  {owners.map((o) => (
                    <li key={o.id} className="flex items-center gap-2 px-5 py-2.5 text-sm"><PersonAvatar name={o.display_name} src={o.avatar_url} className="size-6" />{o.display_name ?? "Account"}</li>
                  ))}
                </ul>
              )}
            </Section>
            {STEP_TRACKS.filter((t) => t === "main" || (isTrackActive(triggers, t) && stepsForTrack(allSteps, t).length > 0)).map((t) => (
              <Section key={t} title={TRACK_LABEL[t]} description={t === "main" ? undefined : triggerNote(t)}>
                <ol className="divide-y">
                  {stepsForTrack(allSteps, t).map((s, i) => (
                    <li key={s.id}>
                      <StepLink href={canEditSequence ? `/campaigns/${id}/edit?step=4` : null}>
                      <p className="text-sm font-medium">{i + 1}. {STEP_LABEL[s.action]}</p>
                      <p className="text-xs text-muted-foreground">
                        {i === 0 && t === "main" ? "Immediately" : `${Math.floor(s.delay_minutes / 1440)}d ${Math.floor((s.delay_minutes % 1440) / 60)}h later`} · {rows.filter((r) => (r.track ?? "main") === t && r.current_step === i && ["pending", "in_progress", "waiting_connection"].includes(r.status)).length} at this step
                      </p>
                      {describeSenderRule(s, senderName) && <p className="mt-1 text-xs font-medium text-brand">{describeSenderRule(s, senderName)}</p>}
                      {s.action === "email" && s.subject && <p className="mt-1 truncate text-xs">Subject: {s.subject}</p>}
                      {s.body && <p className="mt-1 line-clamp-2 font-mono text-[11px] text-muted-foreground">{s.body}</p>}
                      </StepLink>
                    </li>
                  ))}
                </ol>
              </Section>
            ))}
          </div>
        </div>
      ) : tab === "first-degree" ? (
        <FirstDegreeReview
          campaignId={id}
          rows={review}
          accounts={teamNames}
          canManage={canManage}
          canMessage={hasRole(workspace.role, "member")}
          stillSyncing={firstDegree?.stillSyncing ?? []}
        />
      ) : (
        <CampaignProspects
          key={`${stage}:${intent ?? ""}`}
          campaignId={id}
          stage={stage}
          intent={intent ? { value: intent, label: INTENT_LABEL[intent] } : null}
          rows={rows.map((r) => ({ id: r.id, status: r.status, connection: r.connection_status, replied: Boolean(r.replied_at), intent: r.reply_intent, assigned: r.assigned_account_id, step: r.current_step, error: r.last_error, invite: invites.get(r.id) ?? null, prospect: r.prospects }))}
          senders={senderViews.map((s) => ({ id: s.account.id, name: s.account.display_name ?? "Account" }))}
          canManage={canManage}
          moveTargets={canManage ? await loadHandoffTargets(workspace.company_id, id) : []}
        />
      )}
    </PageBody>
  );
}

/** A sequence step in the overview panel: links to the builder's Sequence step when the campaign is editable. */
function StepLink({ href, children }: { href: string | null; children: React.ReactNode }) {
  if (!href) return <div className="px-5 py-3">{children}</div>;
  return <Link href={href} title="Edit sequence" className="block px-5 py-3 transition-colors hover:bg-muted/50">{children}</Link>;
}
