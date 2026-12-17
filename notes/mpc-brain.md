# MpcBrain (MPC'able Candidates)

MpcBrain takes a candidate to market: it learns what they want from their calls and resume,
finds companies that fit, finds the hiring managers there, and drafts the pitch. It runs next to
RecruiterBrain, not inside it. When it reaches out to a hiring manager, that outreach goes through
a GTM campaign so RecruiterBrain's safeguards (cooldowns, suppression, rules) still apply.

It is ported from the MPC module of RecruitchaGTMSaaS (`portal/lib/mpc`, design notes in
`portal/docs/mpc-matching-model.md`), which will be retired once everything lives here.

Only workspaces with `workspace_settings.mpc_enabled` see it. Today that is Recruitcha.

## Intake: Fathom interviews

1. Every hour (`/api/cron/sync`) and from the **Sync from Fathom** button, `syncFathomInterviews`
   pulls Fathom calls with at least one outside invitee, with transcripts. The first sync looks
   back 90 days, and later syncs overlap the last one by a day. The cursor
   (`workspace_settings.mpc_fathom_synced_at`) only moves once every page has been read.
2. Each call becomes a row in `mpc_interviews`. The interviewee is the outside invitee who
   spoke the most.
3. The **MPC'able Candidates** page asks of each call: is this person MPC'able?
   - **Yes**: finds the candidate by email or creates one, files the transcript as an
     `mpc_context_items` row, links the interview, and builds the profile.
   - **No**: remembered, so the call never asks again. Undo puts it back in the queue.

## Resumes

- **Upload** on the candidate page: PDF (`unpdf`), Word `.docx` (`mammoth`) or text. The text
  is saved and the profile rebuilds straight away (`/api/mpc/resume`). Pasting text also works.
- **Slack**: list the channels on the candidates page (`workspace_settings.mpc_resume_channels`).
  Every hour, and on Sync, `syncSlackResumes` reads new PDF and Word files posted there.
  - Files are matched by `matchResume`, which is strict on purpose: an email in the resume or
    message that is a candidate's email, else a candidate's full name (two words or more) in the
    file name, the message or the top of the resume. Exactly one match is attached and the
    profile rebuilt. Anything else waits in **Resumes from Slack** with a "Whose resume?" picker.
  - A resume posted before the call was marked MPC'able is claimed when the candidate is made.
  - Each file is read once (`mpc_resume_inbox`, unique by Slack file ID).
  - The Slack app needs `channels:history`, `groups:history`, `channels:read`, `groups:read` and
    `files:read`, and has to be invited to private channels.

## Atlas

`src/lib/mpc/atlas-import.ts` imports a candidate's Atlas record with the workspace's Atlas
connection. It runs on every "Yes, MPC'able" and from **Import from Atlas** on the candidate page.

- **Finding them**: the saved `atlas_person_id`, else their email(s) or LinkedIn URL (Atlas has no
  name search), else an email or LinkedIn URL the recruiter types. Two candidates can't share one
  Atlas person.
- **Calls**: up to 10 calls with the candidate (client and internal calls are skipped). Each call
  is filed with its AI summary and manual note before the transcript. An Atlas call within
  20 minutes of a Fathom call is the same call, so Fathom's copy is kept.
- **Notes**: Atlas notes are filed as one item.
- **Resume**: their newest Atlas resume file. A resume the recruiter uploaded is kept. With no
  file, their Atlas work history stands in.
- A piece that fails (one transcript, the resume download) is reported, not fatal.
- The key needs People, Files and Meetings access; Notes is optional.

The profile build reads notes and summaries first, then transcripts newest first, because it
only reads the first 20,000 characters.

## Profile

`src/lib/mpc/profile-build.ts` runs Gemini in two parallel parts, background and wants, using
the MPC prompts. Every fact is known, inferred or unknown, with a quote as evidence.

- Models: Flash, not Flash Lite, because Lite dropped no-gos and salary floors in MPC testing.
  Override with `FOXAIM_MPC_PROFILE_MODEL`.
- An answer that is cut off is retried once.
- A rebuild keeps facts the recruiter confirmed by hand (`mergeBuiltMpcCandidateProfile`).

**Dealbreaker guard** (`src/lib/mpc/dealbreakers.ts`): plain rules read the transcript for
pay, work model, visa and "won't" lines. Where the profile has nothing for that field, the line
becomes a "to confirm" item on the candidate page. The guard never writes a fact.

## Matching (step 2)

Code: `src/lib/mpc/searches.ts` (server), with the pure parts ported from the old app
(`sharedSearchKey`, `sharedSearchPlan`, `matchFilter`, `matchScore`, `jobTerms`, `companySize`,
`companyStage`, `sharedSearchMatches` and friends).

1. **Shared searches.** After each profile build, the candidate is pointed at the workspace's
   searches for their wanted role family x track x market (`mpc_shared_searches`, linked by
   `mpc_candidate_searches`). Two candidates who want backend roles in SF share one search. A
   wider search covers a narrower one. A search no looking candidate needs pauses. When the
   call names no place (neither where they want to work nor where they live), the search
   defaults to SF (`MPC_SEARCH_OPTIONS` in `searches.ts`).
2. **Reading jobs.** A search reads Wilbur `handy_jobs` (company job boards) only: active, last
   50 days, the role family and track, 500 rows a page, up to 8 pages. A metro uses its preset
   circle (lat/lng box, then a circle check); a metro with no preset fails with a clear error.
   Staffing firms are dropped (`src/lib/mpc/agency.ts`). Pay, visa flags and work model come from
   the posting text; size and stage from `jobo_companies` and `funding_events`. Stages are cached
   in `mpc_company_stages` for 90 days, rechecked weekly for a newer round.
3. **When.** The hourly cron runs any search not read in 20 hours, oldest first, until its time
   budget runs out. New searches wait for that sweep, or the recruiter clicks **Find matches now**
   on the candidate page. Reads are free: no credits.
4. **Matches.** The candidate page ranks the live jobs for that candidate: dealbreakers drop
   (Disqualified, with the reason), the rest get a 0 to 100 rule score with what lifted it, what
   lowered it and what is still unknown. No AI yet; the judge is step 3.

### Target window: roles open 21 to 50 days

Searches read the last 50 days and store every live role, but only roles open 21 to 50 days
are matched and judged: by three weeks the hiring manager is feeling the pressure. Younger
roles wait and show on the candidate page as "N newer roles". Age comes from the posting date,
or Wilbur's first-seen date when there is none. Constants: `MPC_SEARCH_LOOKBACK_DAYS` and
`MPC_TARGET_MIN_AGE_DAYS` in `sharedSearchPlan.ts`.

## AI judge (step 3)

Code: `src/lib/mpc/judge.ts`, prompt and scoring in `matchJudge.ts` (ported).

- Gemini Flash reads the top 30 jobs of each candidate's rule ranking (8 jobs a call) against
  their resume and calls, and rates specialism, skills, setting and motivation as strong,
  partial, weak or unknown. Each rating needs a quote; code checks the quote is really in the
  job or candidate text and drops the rating if not. It also notes red flags, a plain mismatch,
  and whether the company is in an industry they want.
- The candidate's name is replaced with "The candidate" before the model sees anything. Salary,
  notice and visa stay with the rules.
- Verdicts are saved in `mpc_match_judgments` per profile version, so each job is read once
  until the profile changes. They change the score and show as "AI reviewed" with the reasons.
- Runs hourly after the searches, and right after **Find matches now**.
- Spend: each call's token cost is saved; a workspace stops at `FOXAIM_MPC_JUDGE_DAILY_USD`
  (default $2) per UTC day and continues the next day. Models: `FOXAIM_MPC_JUDGE_MODEL` overrides.

Left out on purpose for now: live job-board reads for postings with no description, zip-code
geocoding, and searches for places with no metro preset.

## Roadmap

1. [x] Foundation: Fathom intake, candidates, Gemini profile, dealbreaker guard.
   - Resumes: PDF and Word upload, and Slack resume channels.
   - Atlas import: resume, calls and notes.
2. [x] Matching on Wilbur `handy_jobs`: shared searches, filters, rule scores, company facts, funding, daily sweep.
3. [x] AI judge (Gemini) on the top 30, quotes as evidence, daily cap.
4. [ ] Hiring managers: Wilbur cache, then saved cache, then Crustdata, then Harvest. About 3 per company and desk, linked to `people`.
5. [ ] Act: pitch drafts, submitted, not a fit, freshness. HM outreach via a GTM campaign under RecruiterBrain.
6. [ ] Fathom to Atlas: write parsed calls and resumes into the candidate's Atlas record.
7. [ ] People moving, with a smart budget: shared Crustdata watches, new HMs, openings from leavers, recent raises. Includes a spend page that warns at 80%.
8. [ ] Opportunities board, slate pitch, point the connector tools at foxaim, retire SaaS MPC.

## Env

- `GEMINI_API_KEY` (set).
- `RECRUITCHA_FATHOM_API_KEY` (or `FATHOM_API_KEY`) for intake.
- `SLACK_BOT_TOKEN` (set) for resume channels.
- `CRUSTDATA_API_KEY` (needed from step 4).
- `HARVEST_API_KEY` (set).
- `WILBUR_SUPABASE_URL` and `WILBUR_SUPABASE_SECRET_KEY` (set; also used by the company sync) for matching.
