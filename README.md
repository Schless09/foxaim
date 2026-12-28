# Recruitcha GTM

A multi-tenant LinkedIn outreach platform (an Aimfox / HeyReach alternative) built on
**Next.js 16 (App Router) + Supabase + Unipile API v2**.

- Multiple companies and workspaces per user, with five roles enforced by Postgres RLS
- LinkedIn accounts connected with Unipile Hosted Auth (no passwords stored, ever)
- Campaigns that only use the sender accounts you explicitly select, with round-robin or manual assignment
- Aimfox-style spintax (`{SPIN}Hi|Hey{ENDSPIN}`) plus `{{variables}}`, with live and variation previews
- Sequences: connection request, message after acceptance, follow-ups, profile visit, InMail, and **email** from your
  own mailbox (Google, Microsoft or IMAP via Unipile), e.g. the moment a prospect accepts your invitation
- A single transactional **safety gate** that every outbound action passes through
- **Unibox**: three-column unified inbox with real-time updates and first-class **new connection** events
- Test mode (simulated sends), emergency stop, audit logs, in-app notifications

---

## Quick start

Development runs against a **local Supabase** in Docker; production uses the hosted project.
The two never share data.

Prerequisites: Node 24 LTS (or 22.12+) and Docker Desktop (or OrbStack) installed and running.

```bash
npm install
```

```bash
npm run db:start     # local Supabase in Docker; applies supabase/migrations/* on first run
```

```bash
npm run db:env       # writes the local URL and keys into .env.local (FOXAIM_SUPABASE_*)
```

```bash
npm run dev          # http://localhost:3000
```

Local tools while `db:start` is running:

- **Studio** at http://127.0.0.1:54323 to browse tables and auth users
- **Mailpit** at http://127.0.0.1:54324 to open sign-up confirmations, magic links and password resets
  (local Supabase never sends real email)

Day-to-day commands:

| Command | What it does |
|---|---|
| `npm run db:reset` | Wipes the local database and re-applies every migration |
| `npm run db:new <name>` | Creates a new migration file in `supabase/migrations/` |
| `npm run db:stop` | Stops the local containers (data is kept until `db:reset`) |

If `next dev` is ever pointed at a hosted project, the server logs a warning on first use.

### Dev vs prod

| | Development | Production |
|---|---|---|
| Database | Local Supabase (`npm run db:start`) | Hosted project `hkkofkslnulzzuurpoml` |
| `FOXAIM_SUPABASE_*` | `.env.local`, written by `npm run db:env` | Vercel project environment variables |
| Email | Mailpit (local inbox) | Supabase SMTP settings |

Schema changes go **local first, then prod**:

1. `npm run db:new add_something`, write the SQL, then `npm run db:reset` to test it locally.
2. Commit the migration with the code that needs it.
3. Before (or as) that code deploys, apply it to production. One-time setup: `npx supabase login`, then
   `npm run db:link:prod`. After that, each time: `npm run db:push:prod` (it shows the pending
   migrations and asks before applying).

> **First push only:** run `npx supabase migration list --linked`. If the *Remote* column is empty
> but the hosted database already has the tables (schema applied by hand, e.g. in the SQL editor),
> mark the existing migrations as applied so they are not run twice:
> `npx supabase migration repair --linked --status applied 20261201000001 20261201000002 20261201000003 20261201000004 20261201000005 20261201000006 20261201000007 20261201000008 20261201000009 20261201000010 20261201000011`
> (list only migrations that are really applied). Migrations applied by pasting SQL in the editor, such as
> `supabase/manual/apply_20261201000008_to_011.sql`, record themselves only when the CLI's history table already
> exists; otherwise repair them as above before the first `db:push:prod`.

With `UNIPILE_MODE=mock` (the default), Hosted Auth, profile lookups and sends are served by an
in-memory mock, so you can click through the whole product without a Unipile key. New workspaces also
start in **test mode**, which simulates every LinkedIn action even when Unipile is live.

### Going live

1. Set `UNIPILE_MODE=live`, `FOXAIM_UNIPILE_API_KEY`, `APP_SECRET`, `CRON_SECRET`, and `FOXAIM_APP_URL`. `FOXAIM_APP_URL` is the public URL (e.g. `https://gtm.recruitcha.com`); OAuth discovery for MCP clients, invites and email links are built from it. On Vercel it falls back to the project's production domain when unset.
2. Register the application-wide webhook once (platform operator, not per tenant):
   ```bash
   FOXAIM_UNIPILE_API_KEY=... FOXAIM_APP_URL=https://your.app npm run unipile:webhook
   ```
   Store the printed secret as `UNIPILE_WEBHOOK_SECRET`. In live mode, unsigned webhooks are rejected.
   The endpoint must include the `email.new` and `email.new.bounce` events (email replies and bounces). If you
   registered it before email support, add those two events to the existing endpoint in the Unipile dashboard.
3. Deploy to Vercel. `vercel.json` schedules `/api/cron/engine` every minute and `/api/cron/sync` hourly.
   Per-minute crons need a Vercel Pro plan. Otherwise, call those endpoints from any scheduler (for
   example Supabase `pg_cron` + `pg_net`) with `Authorization: Bearer $CRON_SECRET`.
4. In each workspace, an admin turns off **Test mode** in Settings.

In Supabase Auth, enable email confirmations and add `https://your.app/auth/callback` to the redirect URLs.

---

## Architecture (modular monolith)

```
src/
  app/(auth)        login, signup, password reset (rate limited server actions)
  app/(app)         dashboard, campaigns, prospects, unibox, accounts, templates, workspaces, settings
  app/api/webhooks  Unipile webhook receiver (HMAC verified, persisted, ack < 5s)
  app/api/accounts  Hosted Auth redirect callback
  app/api/cron      engine tick (1 min) + periodic sync (hourly)
  lib/auth          session + workspace context, role checks (server-side)
  lib/unipile       typed v2 client, error classification, mock, webhook signatures
  lib/engine        safety gate, scheduler, executor, reconciler, worker tick
  lib/sync          webhooks, inbox, connections, accounts, periodic reconciliation
  lib/spintax       Aimfox-style spintax parser (pure, tested)
  lib/personalization, lib/prospects, lib/campaigns   pure domain logic (tested)
supabase/migrations  schema, RLS, engine SQL functions
```

### Tenant isolation

- Every workspace-owned table has `workspace_id`, and child rows use **composite foreign keys**
  `(workspace_id, x_id)`, so a row can never reference another tenant's data, even through a bug.
- RLS is enabled on every table. Reads need membership; writes need a role:
  viewer < member < manager < admin < owner. Company owners and admins inherit access to all of the
  company's workspaces.
- Server actions re-verify membership (`requireWorkspace`). The active-workspace cookie is only a
  preference, checked against real memberships.
- The service-role client is used only after authorization, or in workers and webhooks that derive the
  tenant from database rows. It is never imported by client components (an architecture test enforces this).
- Admins can't grant roles above their own (RLS `with check`).

### Sending engine (separate from campaigns)

```
scheduler ──creates──▶ sending_jobs ──▶ executor ──▶ engine_claim_job() ──▶ Unipile
 (campaigns)           (idempotency key,             (SQL: locks job + account row,
                        message stored)               checks limits/hours/pacing/health)
```

- **`engine_claim_job`** (Postgres) is the global safety gate. In one transaction it locks the job
  (`SKIP LOCKED`) and the LinkedIn account row, then checks emergency stop, account health and pause,
  working hours in the account's timezone, randomized pacing with cooldowns, and per-action plus total
  daily ceilings across **all** campaigns that share the account. Only then does it consume quota.
  Concurrency tests prove ceilings hold under parallel claims.
- **Contact cooldown:** one person is never worked by two sender accounts at once. Before a campaign
  job sends, the gate checks whether a different account in the workspace contacted the same person
  (invite, message, InMail, manual reply, or a message sent from the LinkedIn app) within the
  workspace's cooldown (default and maximum 45 days; 0 turns it off). If so, the job is cancelled and
  the prospect is skipped with the reason. The check runs under a per-prospect lock, so concurrent
  claims can't both pass. Same-account follow-ups, profile visits, manual replies and
  relationship-owner requests are exempt. Adding prospects warns about people another account
  contacted recently, and the scheduler assigns them to that same account when it's a sender.
- **Atlas sync:** with Atlas connected (Settings, Atlas: API key plus the Atlas user to attribute
  records to), the first reply from someone a campaign reached queues them for Atlas. The engine tick
  finds them by LinkedIn URL or creates them (a candidate for recruiting campaigns, a contact for
  business development ones), adds the conversation as a note, and optionally adds them to a list.
  Failures retry with backoff (6 attempts). The key is encrypted with a key derived from
  `APP_SECRET`, so changing `APP_SECRET` means reconnecting Atlas. In `UNIPILE_MODE=mock` no Atlas
  calls are made.
- Manual Unibox replies use the same gate. They skip hours and pacing but respect health, emergency
  stop, and the message ceiling.
- Each job has an idempotency key (`cp:<enrollment>:step:<step>`) and stores the **template and the
  generated message before sending**. Retries, revivals after pauses, and reconciliation always reuse
  that stored text.
- Outcomes are classified. A timeout, network drop or 5xx is **unknown** and is never resent blindly:
  the reconciler asks LinkedIn (profile invitation status, or chat messages) whether it happened first.
  Stuck `executing` jobs also become unknown.
- Errors are handled by type:
  - Auth errors mark the account `disconnected`, cancel its jobs, and notify managers.
  - `provider/too_many_requests` or `cannot_resend_yet` pause the account.
  - `api/too_many_requests` honors `Retry-After`.
  - Repeated failures go to a dead letter.
- Every attempt is appended to `sending_logs`: account, prospect, campaign, final text and result.
- Only `lib/engine/executor.ts` may call mutating Unipile methods, LinkedIn or email (enforced by a test).

### New connection detection

Unipile v2 provides `relation.new`, but documents a delay of **up to 6 hours** for LinkedIn. Recruitcha GTM
combines three supported signals, all funnelled into one idempotent `recordNewConnection()`, which is
deduplicated by `(account, person)`:

1. The `relation.new` webhook.
2. When an invitation **with a note** is accepted, LinkedIn opens a chat containing only that note.
   A `message.new` event with our exact note, sent to that person by that account, confirms acceptance.
3. Reconciliation a few times a day: new relations are diffed against known relations (the first run only
   bootstraps), and the profile `network_distance` is checked for invitations pending over 12 hours.

Each acceptance creates a `connection_event`, a NEW CONNECTION timeline entry in the Unibox (visible
even with no messages), a notification naming the receiving account and the campaign, and advances the
prospect's sequence. The next step is still scheduled through the safety gate.

### Campaign triggers

Every prospect follows their own thread through a campaign. They start on the main sequence, and four events,
configured per campaign in the builder's Sequence step, can switch them onto other steps:

| Trigger | Options | Example |
|---|---|---|
| Invitation accepted | continue the sequence (default), or run the “When they accept” steps | Email them the moment they connect |
| Not accepted after N days | end (default), or run the “If not accepted” steps | Reach them by email instead |
| Reply on LinkedIn | stop (default), keep going, or run follow-up steps | Send a calendar link by email |
| Reply by email | stop (default), keep going, or run follow-up steps | Send a LinkedIn message |

Each trigger's steps are a full sequence (LinkedIn or email actions, delays counted from the event). Switching
cancels the pending steps being left, a reply while reply follow-ups are running stops everything, and a late
acceptance after the “not accepted” path still starts the “accept” steps. All transitions go through
`lib/campaigns/transitions.ts`, and the decision rules are pure functions in `lib/campaigns/triggers.ts`. Campaigns
with trigger steps stay open for 14 days after the last prospect finishes so late events still fire.

### AI reply classification

Every prospect reply, on LinkedIn or by email, is read once by an LLM (`lib/ai/reply-classifier.ts`) and labelled
`interested`, `question`, `not_now`, `referral`, `not_interested`, `out_of_office`, `unsubscribe` or `other`, with a
one-line summary, a follow-up date when they give one, and the referred person's details. Gemini is the default
provider because it's the cheapest for this simple task: `gemini-2.5-flash-lite` ($0.10 / $0.40 per million tokens,
a small fraction of a cent per reply), then `gemini-3.5-flash-lite` if the key can't use 2.5 (Google only serves 2.5
Flash-Lite to keys with earlier 2.5 use). If Gemini fails and `ANTHROPIC_API_KEY` is set, Claude (`claude-opus-5-5`,
low effort, server-side refusal fallbacks) classifies the reply instead. Both use a JSON schema for the answer and the
result is validated again with zod; the reply is passed as delimited data, so a message can only ever pick a label. Email replies are classified from the full plain-text body, fetched from Unipile at
that moment and never stored; quoted history is stripped first.

In the campaign builder, **Route replies by what they say** decides what each intent does: use the LinkedIn / email
reply rule, stop, keep going, or run that intent's own steps (“Not now” steps start on the date they mention).
Fixed rules:

- **Unsubscribe** always stops every campaign for that prospect and marks them **do not contact**; the scheduler and
  executor never send to them again (manual Unibox replies stay possible).
- **Out of office** pauses pending steps until their return date (or a week) and doesn't count as a reply.
- A human reply while reply follow-ups are running stops them.
- If the classifier is off or fails, the LinkedIn / email reply rule applies, as before.

Labels show in the Unibox (list and timeline), on the campaign page, and in `reply_classifications`. Interested,
question and referral replies notify the workspace. A referral with a LinkedIn URL becomes a prospect (source
`referral`, not enrolled anywhere) and a note on the referrer.

Configuration: `GEMINI_API_KEY` (default provider) and/or `ANTHROPIC_API_KEY` enable it.
`FOXAIM_REPLY_CLASSIFIER=gemini|claude|mock|off` overrides the choice and `FOXAIM_CLASSIFIER_MODEL` the primary
model (a comma-separated list for Gemini). Without a key it's off, except in `UNIPILE_MODE=mock`, where a keyword
stand-in (model `mock`) labels replies for local development.

### AI-drafted messages

OpenAI (`lib/ai/drafter.ts`, default model `gpt-6.1-terra`, low reasoning effort, structured output) writes messages
in two places:

- **Campaign steps.** Any message, InMail or email step can be **Written by AI**. Its text becomes instructions
  ("thank them, mention X, offer a call"). **Every draft waits on the Drafts page for a person**: there is no
  automatic sending of AI-written messages. Drafts the AI is unsure about (missing facts, pricing, negative tone) or
  where code finds a problem (a placeholder left in, an email without a subject) carry a warning.
- **Replies.** When a LinkedIn reply is classified *interested* or *question*, a suggested answer appears above the
  Unibox composer and on the Drafts page (unless the campaign already started its own follow-up steps). "Draft with
  AI" in the composer writes one on demand.

What the AI knows, per draft: the step instructions, the workspace's **AI knowledge** (Settings: company, offer,
booking link, pricing policy, FAQs, tone, never-do list), the campaign's **campaign context** (builder, Details step,
up to 20,000 characters, e.g. the role being recruited for or a pasted job description; it wins over the workspace
knowledge where they disagree), the
prospect's profile, the last 20 messages across LinkedIn and email, and the latest reply's label. It is told to use only
those facts; the prospect's messages are passed as data, not instructions.

House rules enforced in code as well as in the prompt: **no em dashes or en dashes** (replaced deterministically),
no placeholders, a subject on every email. Approving a draft creates an ordinary sending job (step drafts go out with the
next engine tick, reply drafts immediately), so limits, working hours, the emergency stop, do-not-contact and the audit
log all apply. Discarding a step draft skips that step for the prospect. When the prospect replies or changes path,
pending drafts for them are superseded. Edits are kept next to the original AI text (`ai_drafts.ai_body`) for audit.

Configuration: `OPENAI_API_KEY` (`FOXAIM_DRAFTER=openai|mock|off`, `FOXAIM_DRAFT_MODEL`). Without a key, AI steps pause
their prospects with a clear reason; in `UNIPILE_MODE=mock` a fixed placeholder text stands in for local development.
At most 10 drafts are generated per engine tick.

### RecruiterBrain: it picks the play (`lib/intel`, `lib/ai/recruiter-brain.ts`)

A message, InMail or email step can be set to **RecruiterBrain picks the play** (`campaign_steps.ai_mode = 'smart'`). Before
writing, RecruiterBrain decides what to do with this person right now, with a one-sentence reason a person can check:

| Play | What happens |
| --- | --- |
| `pitch` | A draft that presents the campaign's offer (the role). |
| `check_in` | A warm draft with no ask, e.g. they started a new job 3 months ago. |
| `referral_ask` | A draft asking who they'd recommend, e.g. from a team they just left. |
| `wait` | No message. The lead stays on this step until a revisit date the AI sets (14 to 540 days), or sooner on a timing signal. |
| `skip` | No message. The lead ends in this campaign (`skipped`, reason in `last_error`). |

Every message still waits on the Drafts page. Reviewers see the play and reason, can switch the play (the draft is
rewritten for it), and can "check in anyway" / "pitch anyway" on leads RecruiterBrain held back.

1. **Full profile context.** Every profile read the engine already makes (invitation, visit, message; no extra
   LinkedIn request) is saved whole in `prospect_profiles`: the raw JSON plus the work history normalized with dates
   (`positions`). Before a RecruiterBrain step, a missing or stale (60+ days) profile is read again: Unipile first, within the
   sender's daily action limit (`engine_consume_profile_reads`), then HarvestAPI (`HARVEST_API_KEY`, optional). The
   context the AI gets (`lib/intel/context.ts`): current role and how long they've been in it, earlier roles, how long
   they usually stay, recent moves, the team's past outreach to them, teammates already connected, past replies,
   earlier plays and recent signals. Plain "Written by AI" steps and reply suggestions get the same context from what
   is on record, without a new read.
2. **Decisions.** Each play is a row in `outreach_decisions` with the segment it was made for (time in role,
   seniority), linked to its draft.
3. **Learning.** `outreach_play_outcomes` (view) joins each message play to its send and the first reply within 30
   days. Reply and positive-reply rates per play, overall and per segment (5+ sends), plus up to 3 messages that got a
   positive reply, go into the prompt as `<what_has_worked>` and show on the Drafts page.
4. **Timing signals** (`prospect_signals`, `/api/cron/signals` daily). A new current employer between two profile
   reads is a `job_change`; a work anniversary within 14 days is a `work_anniversary`. Either wakes a waiting lead now
   (the step is due again, and RecruiterBrain decides again with the signal in its context). The daily pass also re-reads the
   profiles of waiting leads every 45 days (up to 25 per run) to spot job changes.

5. **Company briefs** (`company_briefs`, `lib/intel/company.ts`). Before a smart decision the AI gets a brief on the
   person's current employer: funding stage, last round (type, amount, date) and months since, total raised, size and
   headcount trend, and public news from the last 90 days (funding, layoffs, acquisitions, leadership, launches) with
   sources. `market_companies` is read first (exact LinkedIn page, else a unique name match); a web search fills the
   rest: Gemini with Google Search grounding when `GEMINI_API_KEY` is set (`FOXAIM_RESEARCH_GEMINI_MODEL`), else or on
   failure OpenAI Responses `web_search` (`FOXAIM_RESEARCH_MODEL`, default the draft model). Briefs are shared
   across workspaces and kept 30 days; the engine researches at most one company per tick and defers the lead two
   minutes rather than deciding without it. The prompt's company rules: a startup that last raised 18+ months ago or is
   shrinking makes a pitch more welcome; a raise in the last 6 months makes people less likely to move; layoffs, an
   acquisition or a leadership change are a good time to pitch, tactfully. Each decision keeps the brief it saw
   (`outreach_decisions.company`, shown on the Drafts and Hand-offs cards), and its segment records how long ago the
   company raised. The daily signals pass refreshes waiting leads' company briefs (up to 15 searches) and wakes a lead
   when notable news is dated after the AI decided to wait (`company_news` signal). The search also returns the
   company's website domain, which matches it in `market_companies` when the LinkedIn id or name doesn't (or picks the
   wrong same-name company).
   - **Open roles** (`lib/intel/open-roles.ts`): the active postings at that domain in Wilbur's job feed
     (`handy_jobs`): count, how many in the last 30 days, by area, newest titles. Many postings read as momentum,
     postings for the person's own job as possible backfilling; none on record is unknown (coverage is partial).
   - **Shared back to Wilbur** (`lib/companies/wilbur-share.ts`, off with `FOXAIM_WILBUR_SHARE=off`): each web
     research updates the matching `jobo_companies` rows (by domain) with Wilbur's own precedence (fill empty fields; a
     later stage or a larger total wins; a newer last round replaces an older one), tagged
     `funding_event:foxaim_research`, and a round announced in the last 60 days goes into `funding_events` (source
     `foxaim_research`, unresolved) for Wilbur's resolver. Older rounds never go into that feed. When Wilbur polls no job
     board for the domain, the board or careers page the search found (else `https://<domain>/careers`) goes into
     Wilbur's `ats_board_leads`; its handy-jobs cron resolves it with Wilbur's resolvers and registers the board.
6. **Referral asks.** Someone under about 12 months into a new role who came from a relevant team gets a referral ask
   about their former company rather than a plain check-in, as does someone who isn't a fit but works with the right
   people.

**RecruiterBrain on replies.** When someone replies on LinkedIn, RecruiterBrain makes two decisions: how to respond
now (a draft for review, or no reply) and a future action with a date (check in, ask for referrals or pitch, if the
conversation goes quiet). Stored in `reply_plans`; due follow-ups fire from the daily signals cron. See
[notes/recruiter-brain.md](notes/recruiter-brain.md) for the full picture.

**RecruiterBrain checks first on a hand-off step.** A hand-off step can turn on **RecruiterBrain checks first** (`ai_mode = 'smart'`, with
optional guidance in `campaign_steps.ai_instructions`). This is where the split happens: instead of queueing every
quiet acceptor for the hand-off, RecruiterBrain picks the play first. `pitch` queues the hand-off as before (the decision is
`handed_off` and linked from `handoffs.decision_id`, so the Hand-offs page and notification show why). `check_in` and
`referral_ask` become a LinkedIn message draft from the same sender on the Drafts page; once it is sent, the lead moves
past the step without being handed off. `wait` and `skip` work as on any RecruiterBrain step, and "Hand off anyway" or
"Hand off instead" on the Drafts page queue the hand-off with no AI call. Leads who replied or are marked do not
contact are skipped exactly as without the check. Without `OPENAI_API_KEY` the step hands off as if the check were off.

**Relationship owner.** An AI-checked hand-off step can also name an internal campaign that owns the relationship
(`campaign_steps.owner_campaign_id`, e.g. the founders' own campaign that connects from their accounts first, with
"saw you connected with {{sdr_name}}"). Pitches still go to the step's target (the client's campaign); `check_in`,
`referral_ask` and `wait` are queued as a hand-off to the owner campaign instead of a draft or a wait at the SDR seat
(the decision is `routed`, linked from the hand-off). The SDR writes nothing. Once approved, the lead joins the owner
campaign like any FoxAim hand-off; when a RecruiterBrain step there runs, RecruiterBrain gets a "Handed to you" line with the SDR, the
source campaign and the earlier play, reason and wait date, and honours that wait unless something changed.

### Email steps

Mailboxes are connected on the **Accounts** page with the same Unipile Hosted Auth flow as LinkedIn
(`providers: ["google", "outlook", "imap"]`); Recruitcha GTM never sees the password. In the campaign builder, pick the
**Email sender** on the Senders step, then add **Email** steps (subject + body, both with spintax and `{{variables}}`).

- **Send on acceptance.** Either set the “Invitation accepted” trigger to run steps and put the email there, or place
  the email after the connection request in the main sequence (it waits for acceptance, like a LinkedIn message). With
  a wait of 0 it is scheduled as soon as any of the acceptance signals above fires, and sent inside the campaign's
  sending window.
- **Recipient.** The prospect's `email` (CSV import or API). If it's empty, Recruitcha GTM asks LinkedIn once, in live mode, for
  the address a 1st-degree connection chose to share (best effort) and saves it. Prospects without an address skip the
  email step and continue the sequence; they are never dropped from the campaign.
- **Own safety gate.** Email jobs live in `sending_jobs` but are claimed by `engine_claim_email_job`, which locks the
  mailbox and enforces its own daily ceiling, randomized pacing, health and the emergency stop. Emails never consume
  LinkedIn quotas, and mailbox errors (expired auth, throttling) pause the mailbox, not the LinkedIn account.
- **Never resent blindly.** A timeout or 5xx on send is an unknown outcome. There is no reliable way to look the email up,
  so it is not retried: after a few checks it is marked dead, managers are notified, and the sequence moves on.
- **Replies and bounces.** `email.new` from a prospect's address to the campaign mailbox is an email reply: the
  campaign's “Reply by email” trigger decides what happens, and it shows **EMAIL REPLY** in their Unibox conversation. `email.new.bounce`
  is matched to the sent job and shown as **EMAIL BOUNCED**. Email bodies are not stored.
- Removing a mailbox, or clearing a campaign's email sender, puts prospects waiting for an email on hold; choosing a
  mailbox again resumes them with the same stored subject and body.

---

### Email replies from Instantly, Slack alerts and ATS logging

Instantly campaigns keep sending from Instantly; their replies land in the Unibox
as email threads next to LinkedIn chats.

- **Webhooks, not polling.** `reply_received` and `lead_meeting_booked` webhooks on
  each Instantly key post to `/api/webhooks/instantly` with
  `Authorization: Bearer $INSTANTLY_WEBHOOK_SECRET`. The receiver stores the event
  (deduplicated by email id), answers, then processes it; the engine cron retries
  anything unfinished and an hourly reconcile catches missed deliveries.
  Register or list them with `npm run instantly:webhooks [list|register]`.
  Backfill older replies with `GET /api/cron/instantly-backfill?since=<ISO>` (cron secret).
- **Routing.** Instantly keys are environment variables named `INSTANTLY*_API_KEY`.
  Platform operators (`FOXAIM_OPERATOR_EMAILS`) route mailboxes to a workspace in
  Settings → Instantly mailboxes: specific mailboxes first, else the key's
  "every other mailbox" route.
- **Replying.** The thread view sends through Instantly from the thread's mailbox,
  with the mailbox signature and the workspace's CC list. Test mode simulates it;
  the emergency stop blocks it.
- **Reply tools.** Templates marked "Quick reply" show above every composer and in
  Slack (the campaign's default first); "Soft reject" uses the workspace's soft
  reject template, else a built-in one. Draft with AI needs campaign AI context or
  workspace AI knowledge. `{{job_link}}` comes from the campaign's reply settings
  (Unibox side panel). Each first reply on an Instantly campaign creates an
  editable campaign record (audience, AI context, default reply, job link).
- **Slack.** Every new reply except unsubscribes and out-of-office posts to the
  workspace's channel (Settings → Replies), with quick replies, soft reject, Draft
  with AI, Edit (a modal), Send and Acknowledge. Only workspace members (matched by
  Slack email) can use them. The message updates in place when the reply is drafted,
  sent or acknowledged from Slack or the app. The Slack app's interactivity URL is
  `/api/webhooks/slack`.
- **Ashby.** With an `*ASHBY_API_KEY` chosen in Settings → Replies, every inbound
  reply and every answer (LinkedIn and email) becomes a note on the Ashby candidate,
  created when missing.
- **Dover.** An admin connects Dover in Settings → Replies (OAuth to Dover's MCP
  server; tokens stored encrypted, refreshed automatically). When someone replies
  interested, they're found in Dover by email (or by name, confirmed by LinkedIn)
  or added to the job in their campaign's job link (`jobs.dover.com/<company>/<job id>`)
  in its "Responded" stage, as Sourced. The first note carries the conversation so
  far; every later reply and answer becomes its own note. People who never reply
  interested stay out of Dover unless someone clicks "Add to Dover" in the Unibox.

### Post-call scorecards

After a screening call, the recruiter gets a Slack DM from the bot, picks the client and adds
their thoughts. Only then is a write-up drafted, in #candidate-bios, to edit and approve. Code:
`src/lib/scorecards`.

- **Trigger.** Fathom's webhook posts to `/api/webhooks/fathom` when a call has finished
  processing. The hourly sync registers that webhook once, with the Fathom key FoxAim already
  has, and keeps its signing secret encrypted (`fathom_webhook`). It also offers calls from the
  last 6 hours that the webhook missed. Calls with nobody from outside are ignored.
- **Form.** A button per client opens a form: candidate, role (typed in for Recruitcha), verdict, thoughts, LinkedIn,
  and an overall rating for Procense. N/A is for calls that aren't for any client: no form, no
  bio, and the card can still be used if that was a mistake.
- **Writing.** Claude (`ANTHROPIC_API_KEY`) writes the sections from the transcript and the
  thoughts; code adds the title line, links to moments of the call, and mentions. It takes
  about a minute, after Slack has its answer.
- **Review.** The draft is posted in #candidate-bios by the bot, which must be in the channel.
  Edit changes the text, Redo reopens the form, Approve asks to confirm. Only the recruiter in
  `SCORECARD_SLACK_USER_ID` can use the buttons, but anyone in the channel can read the drafts of
  every client. The recruiter gets a DM about unapproved drafts every 3 hours on weekdays, 7am to
  7pm Central.
- **Approve.** The write-up goes to the role's client channel, if it has one, as the recruiter when
  `SCORECARD_SLACK_USER_TOKEN` is set (else as the bot, which must be in the channel), then
  to the client's ATS. Someone who isn't in the ATS is never created: the card says so and
  offers a retry.
  - Ashby (Healthleap): a note on the candidate.
  - Dover (Procense): the recruiter screen scorecard on that role's job, through the Procense
    workspace's Dover connection. It's saved as a draft, because submitting notifies the hiring
    team and can move the candidate on. A scorecard that already has notes is left alone.
  - Atlas (Recruitcha, every other candidate): a note, through the Recruitcha workspace's Atlas
    connection. Atlas finds people by email or LinkedIn only. There's no client channel, so the
    approved write-up stays in #candidate-bios.
- **Clients** (roles, verdicts, people, channels, ATS) live in `src/lib/scorecards/clients.ts`:
  Healthleap, Procense and Recruitcha.
- **Switching it on.** Run the migrations and set the variables above. The next hourly sync
  registers the Fathom webhook. To register it by hand instead, run
  `npm run fathom:webhook register` and set `FATHOM_WEBHOOK_SECRET` first. The bot needs `chat:write`
  and the app's interactivity URL is `/api/webhooks/slack`, as for the Unibox alerts.

## Unipile v2 integration notes and limitations

All endpoints were checked against https://developer.unipile.com/v2.0 (Dec 2026).

| Feature | Endpoint used |
| --- | --- |
| Hosted Auth (new / reconnect) | `POST /v2/auth/link` (`providers` or `account_id`, `redirect_uri`, `state`) |
| Account status | `GET /v2/accounts/{id}`, webhooks `account.status.*`, `account.add/reconnect/remove/locked` |
| Resolve profile | `GET /v2/{acc}/users/{public_identifier}?variant=linkedin_classic` |
| Invitation | `POST /v2/{acc}/users/me/relation-requests` `{user_id, message}` |
| Profile visit | profile `notify_visit_token` → `POST /v2/{acc}/users/visit-profile?token=` |
| New chat / InMail | `POST /v2/{acc}/chats/send` `{text, users_ids, specifics.linkedin.classic.inmail}` |
| Reply | `POST /v2/{acc}/chats/{chat}/messages/send` |
| Relations | `GET /v2/{acc}/users/me/relations` (cursor) |
| Send email | `POST /v2/{acc}/emails/send` `{to, subject, plain_text, html}` |
| Mailbox address | `GET /v2/{acc}/email-senders` (primary sender; falls back to the account `name`) |
| Webhooks | `POST /v2/webhooks/endpoints/`, verified with `unipile-signature` (HMAC-SHA256 of `t.body`) |

Known limitations:

- **v2 doesn't cache LinkedIn data.** Every read goes to LinkedIn through Unipile's limiter (about 100
  reads per route per day by default). Recruitcha GTM relies on webhooks and keeps reconciliation sparse.
- **Account deletion:** no delete-account endpoint was found in the v2 docs. Removing an account in
  Recruitcha GTM stops all activity and detaches it from the workspace; delete it in the Unipile dashboard if needed.
- **Read receipts toward LinkedIn:** marking a conversation read in Recruitcha GTM is local, because the v2
  read-status endpoint wasn't verified.
- `GET /v2/{acc}/chats/{chat_id}` is only used as a best-effort fallback to find the other participant
  of a chat started outside Recruitcha GTM.
- The exact error type for LinkedIn's weekly invitation limit (documented as 422 `cannot_resend_yet`)
  is matched on both type and detail.
- Limits in Recruitcha GTM are conservative application safeguards, **not** LinkedIn-approved thresholds.
- LinkedIn contact emails: the `contact_info` field on profiles is read defensively. Unipile documents it in guides,
  not in the v2 reference, so if it isn't returned, prospects simply need an email from your import.
- Email open/click tracking (`tracking_options`) is not enabled yet.

---

## Public API

See [docs/api.md](docs/api.md) for the `/api/v1` reference (API keys, campaigns, adding prospects) and [docs/mcp.md](docs/mcp.md) for connecting Claude, Cursor and Codex via MCP. These files are also published as public pages at `/docs`, `/docs/api` and `/docs/mcp` (rendered at build time, so editing the Markdown updates the site on the next deploy).

The API surface is defined once in `src/lib/api/operations.ts`: each operation becomes a REST endpoint, an MCP tool and an entry in the OpenAPI spec at `/api/v1/openapi.json`. A test makes every new server action either exposed there or listed as internal-only; see "Public API and MCP" in `AGENTS.md`.

## Testing

```bash
npm test                 # unit tests (spintax, personalization, CSV, assignment, Unipile client, signatures, architecture)
```

```bash
npm run test:db          # Postgres integration: RLS isolation, role escalation, safety gate concurrency, dedupe
```

`test:db` needs a Postgres instance (`TEST_DATABASE_URL`, default `postgres://postgres@localhost:54329/postgres`).
It creates a throwaway database, applies a small Supabase shim (`supabase/tests/supabase_shim.sql`) and
all migrations, then runs as real `authenticated` users with RLS.

```bash
npm run lint
```

```bash
npm run typecheck
```

```bash
npm run build
```
