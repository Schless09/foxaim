# Handoff: team network and company matching

Written 2026-12-03 for the next session. Read this first, then AGENTS.md.

## Goal

FoxAim should know everyone the team is connected to on LinkedIn, at a scale of
hundreds of thousands of people, and let users filter that network by title,
company, company size, industry, funding stage and location. Company data comes
from a separate Supabase database ("Wilbur"). Matching must not depend on
per-person LinkedIn profile reads (about 100 per account per day).

## What's live on main (deployed)

1. **1st-connection detection** when leads are added (UI, CSV import, REST, MCP):
   `src/lib/campaigns/team-connections.ts`, `src/lib/campaigns/warm-split.ts`.
   `first_degree: keep | split | skip` on `add_prospects_to_campaign`.
   "split" moves never-contacted warm leads into a draft message-only campaign,
   each assigned to the teammate who knows them.
2. **Primary sender** (`workspace_settings.primary_sender_account_id`): wins
   whenever it is connected to the lead and can send. Set on the Accounts page.
   Used by `pickConnectedSender` and `roundRobinAssign`.
3. **Connection import** (`backfillRelations` in `src/lib/sync/connections.ts`,
   run from the hourly cron in `src/lib/sync/periodic.ts`): resumable, paced to
   Unipile guidance (random skip, else 1 to 3 pages of 50; ~1,450 a day per
   account). New connections are saved by `recordNewConnection`.
4. **Network page** `/network` and the `find_connections` operation
   (`GET /api/v1/network`, MCP tool): `src/lib/network.ts`, table `network_people` (was the `team_network` view).
   Message button opens or starts a Unibox conversation (`src/app/(app)/network/actions.ts`).

## Profile positions (branch claude/optimistic-goldberg-4yk5bw, 2026-12-03)

- `resolveTarget` (executor) now asks for `with_sections=linkedin_experience` on the
  profile read it already makes before an invitation or visit, and saves the
  current position to `profile_positions` (`src/lib/companies/experience.ts`,
  `profile-positions.ts`). Best effort: a failed save never blocks the send.
- `network_apply_matches` prefers a profile position over the parsed headline and
  matches by the company's LinkedIn page (slug or numeric id) first: confidence
  `high`, method `linkedin`. `network_people.company_source` = `headline` | `profile`.
- `normalize_company_name` drops trailing generic words (Technologies, Group, Labs,
  HQ, Holdings, International, Global, Solutions, Systems) unless fewer than 3
  characters would be left. The migration recomputes `market_companies.name_norm`
  and re-queues everyone with a company.
- NOT verified on a live account: the `with_sections` parameter and the experience
  field shapes. If Unipile rejects the parameter (400/422) the executor re-reads
  without it and stops asking for the rest of that process (log:
  `executor.experience_section_rejected`). After deploy, check `profile_positions` gets rows.
- Production schema: run `supabase/manual/check_production_schema.sql` (read only).
  Paste scripts live in `supabase/manual/apply_*.sql`.

## Production database state

- Migrations `20261202000001_team_connections` and `20261203000001_team_network`
  are applied. Production has NO `supabase_migrations.schema_migrations` table
  (found 2026-12-04 when a paste script failed on it), so nothing is recorded
  there. Paste scripts must only insert into it if it exists (see the
  20261204 script). Before ever using `supabase db push`, create that table
  and record every applied migration, or the CLI will re-run them all.
- They were applied by the user pasting SQL into the Supabase SQL Editor. The
  Supabase MCP connector in these sessions only sees the "healthleap"
  organization, not FoxAim. The user has no Supabase CLI login set up.
- So for schema changes: write the migration file, make it idempotent
  (`if not exists`, `drop ... if exists`), test it locally (below), then give
  the user a paste-ready script wrapped in `begin; ... commit;` that also
  inserts the `schema_migrations` row and ends with a `select` of checks that
  should all return true. Merge code only after they confirm the checks, since
  the code depends on the schema.
- The 20261203 migration reset `relations_backfilled_at` so every account
  re-imports once to fill in names, headlines, location and industry.

## Unipile v2 facts (from developer.unipile.com/v2.0, checked 2026-12-03)

- Relations list `GET /v2/{acc}/users/me/relations` (cursor paging): each item
  has `created_at` and `user` with `public_identifier`, `display_name`,
  `first_name`, `last_name`, `profile_url`, `public_picture_url`, `description`
  (we treat it as the headline) and `specifics.location`, `specifics.industry`
  ("industry of the user's current company"). No current company or title field.
  Max page size undocumented ("depends on the provider"); we use 50.
- Full profile `GET /v2/{acc}/users/{id}?variant=linkedin_classic&with_sections=linkedin_experience`
  returns `specifics.experience[]` with `company {name, id, public_identifier,
  profile_url, industries, headcount_range}`, `job_title`, `started_on`,
  `ended_on`, `location`. ~100 per account per day, 1 per second.
- Company `GET /v2/{acc}/linkedin/company/{company_id}`: industry, `insights.headcount`,
  locations (HQ), website, `establishment_year`, `funding.crunchbase.last_round`.
- Limits: 100 calls per account per route per day, 10 per minute. Avoid regular
  or fixed-time polling of relations. Over the limit, Unipile returns 429 before
  calling LinkedIn.
- NOT verified against a live account: that `description` is the headline and
  that location/industry actually arrive on relations. Check real rows in
  `linkedin_relations` once the re-import has run.

## Built 2026-12-04 (merged in PR #2, migration applied)

- Migration `20261204000001_network_people` (paste-ready, tested twice against a
  production-shaped DB: `notes/paste-20261204000001-network-people.sql`):
  `market_companies` (copy of Wilbur companies; the name `companies` is the
  tenant table), `market_company_sync_state`, `network_people` (stored, one row
  per workspace + person, maintained by statement-level triggers on
  linkedin_relations, prospects, campaign_prospects, conversations), pg_trgm
  indexes, `match_company`, `network_apply_matches`,
  `market_companies_finalize_sync`, `network_match_stats`. Applied in
  production and merged (PR #2). The old `team_network` view is dropped by
  `20261205000001_drop_team_network` (paste script in `notes/`).
- `src/lib/companies/`: `headline.ts` (parser), `normalize.ts` (size bands,
  funding stages, row mapping), `sync.ts` (Wilbur copy, resumable, daily),
  `match.ts` (parse + match queue). Cron `/api/cron/companies` every 10 min.
- Env on Vercel: `WILBUR_SUPABASE_URL`, `WILBUR_SUPABASE_SECRET_KEY` (optional;
  without them headlines are still parsed but nothing gets company data).
- `network.ts`, the Network page and `find_connections` read `network_people`
  and add `title`, `company`, `company_size[]`, `funding_stage[]`,
  `company_industry`, `min_match_confidence`.

Measured on real data (Wilbur `network_talent_candidates`, 6,074 people whose
true employer is known from full profiles; all 215k jobo + 1,780 funding
companies copied locally in 65 s):
- Parser: "at"/"@" right 88% (misses are mostly stale headlines). "X | Y",
  "Y - X" and "Title, Company" were wrong about half the time or more, so they
  are not used.
- 42% of people get a company match (81% of those whose headline names one).
  High confidence 94% correct, medium 73%, low 39%. 0.6 ms per person.
- Wilbur's own matching used the company LinkedIn URL from full profiles and
  matched 95%; that is the way to raise coverage (item 6 below).

## Next task: scalable network + company matching (original plan)

Agreed with the user (not yet built):

1. **Stored people table** instead of the `team_network` view (which groups and
   runs EXISTS subqueries per request; too slow at 100k+ people). One row per
   (workspace, provider_id) with person fields, `account_ids`, teammate count,
   prospect/campaign/conversation flags, and the company match. Keep it updated
   from the sync (relations upserts) and from prospect/conversation changes, or
   refresh incrementally. Keep RLS (`has_workspace_role(workspace_id, 'viewer')`).
   Update `src/lib/network.ts`, the page and `find_connections` to read it.
2. **Search indexes**: `pg_trgm` GIN indexes on name, headline, location,
   industry (and parsed title/company) so contains-searches stay fast.
3. **Headline parsing** (pure function, unit tested): extract current title and
   company from patterns like "X at Y", "X @ Y", "X | Y", "Y - X",
   "Founder, Y"; treat "ex-Google" / "Prev: Meta" as past companies; leave
   headlines without a company unmatched instead of guessing.
4. **Matching to Wilbur companies**: normalize names on both sides (lowercase,
   strip punctuation and Inc/LLC/Ltd/GmbH/The). Exact normalized match first,
   then trigram similarity. Break ties with industry and location. Store a
   confidence (high/medium/low) and make it filterable. Report the match rate
   per account so gaps are visible.
5. **Filters**: company size, funding stage, company industry, match confidence,
   on the page and in `find_connections` (document in docs/api.md and docs/mcp.md;
   the coverage test enforces that).
6. Spend profile reads only where they pay off: leads at send time (the executor
   already reads their profile in `resolveTarget`; adding
   `with_sections=linkedin_experience` there costs no extra call), plus an
   optional slow trickle or on-demand "Get full profile".

### First step: inspect Wilbur

Env vars (load at session start): `WILBUR_SUPABASE_URL`,
`WILBUR_SUPABASE_SECRET_KEY`, `WILBUR_SUPABASE_PUBLISHABLE_KEY`. Never print
values. Read-only: list tables and columns (e.g. the PostgREST OpenAPI at
`$WILBUR_SUPABASE_URL/rest/v1/` with the key in `apikey`/`Authorization`
headers), then sample a few company rows. Find which identifiers exist
(LinkedIn company URL or id, website domain, name) and the funding/size/industry
fields. Do not write to Wilbur.

### Open decisions for the user

- **Where matching runs:** query Wilbur live from FoxAim (needs Wilbur
  credentials in Vercel too) or copy the needed company fields into FoxAim's
  database on a schedule (simpler queries and filters, one more sync job).
  Copying is likely better for filtering 100k+ people.
- The user was told the Wilbur key may be a full-access secret key; suggest a
  read-only key or role.

## Local testing

```bash
npm ci
npx vitest run tests/unit
npm run typecheck
npx eslint src tests
```

Database tests need a local Postgres 16 on port 54329:

```bash
mkdir -p /var/tmp/pgtest && chown postgres /var/tmp/pgtest
su postgres -c "/usr/lib/postgresql/16/bin/initdb -D /var/tmp/pgtest/data -A trust -U postgres"
su postgres -c "/usr/lib/postgresql/16/bin/pg_ctl -D /var/tmp/pgtest/data -o '-p 54329 -k /tmp' -l /var/tmp/pgtest/log start"
npm run test:db
```

To test a paste-ready script against production's shape: create a database,
apply `supabase/tests/supabase_shim.sql` and every migration except the new one,
create `supabase_migrations.schema_migrations (version text primary key,
statements text[], name text)`, then run the script twice.

## Also not done yet

- Importing chat history from before an account was connected to FoxAim (needs
  a Unipile way to find past chats by person; unverified).
- The new screens (Network page, add-to-campaign dialog, campaign banner,
  primary sender menu) have not been checked in a browser.
- `splitFirstDegree` is app-only; it's marked `later: true` for when a
  `campaigns:write` scope exists.
