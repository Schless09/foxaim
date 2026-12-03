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
   (`GET /api/v1/network`, MCP tool): `src/lib/network.ts`, view `team_network`.
   Message button opens or starts a Unibox conversation (`src/app/(app)/network/actions.ts`).

## Production database state

- Migrations `20261202000001_team_connections` and `20261203000001_team_network`
  are applied. CORRECTION (2026-12-03): production has NO
  `supabase_migrations.schema_migrations` table, so nothing is recorded there.
  Paste scripts must not require it (record only if it exists).
- They were applied by the user pasting SQL into the Supabase SQL Editor. The
  Supabase MCP connector in these sessions only sees the "healthleap"
  organization, not FoxAim. The user has no Supabase CLI login set up.
- So for schema changes: write the migration file, make it idempotent
  (`if not exists`, `drop ... if exists`), test it locally (below), then give
  the user a paste-ready script wrapped in `begin; ... commit;` that starts with
  guards (FoxAim tables present, no clashing objects), records the migration only
  if `schema_migrations` exists, and ends with a `select` of checks that should all
  return true. Test it on a prod-shaped database WITHOUT `schema_migrations`. Merge code only after they confirm the checks, since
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

## Next task: scalable network + company matching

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

### Progress (2026-12-03)

- Wilbur inspected. Source table: `jobo_companies` (~215k rows; canonical rows have
  `canonical_company_id is null`, ~169k). Keys: `linkedin_url` (92%, mostly
  `/company/<slug>`), `domain` (98%), `name`. Filters: `company_size` (mixed formats),
  `funding_stage_norm` (23%, already normalized), `industries`, `headquarters_location`,
  `country_code`, `is_agency`. Wilbur PostgREST has aggregates disabled.
  `network_talent_candidates` comes from Aimfox (being retired): ignore.
- Decision: copy `jobo_companies` into FoxAim on a schedule.
- Migration `20261204000001_network_people` written and tested (not yet applied in
  production): `company_directory` (the copy; `public.companies` is already the tenant
  table), `company_sync_state`, stored `network_people` kept current by statement-level
  triggers, trigram indexes, `network_company_name_key`, `network_size_band`,
  `linkedin_company_key`, `match_network_companies(ws, limit)`, `network_match_stats(ws)`.
  `team_network` is now a thin view over `network_people` (same columns), so the
  current code keeps working. Paste-ready script: `notes/prod-sql/20261204000001_network_people.sql`.
- Next: Wilbur -> `company_directory` sync job, headline parser (TS, writes
  `current_title`/`current_company`/`past_companies`/`headline_parsed_at`), call
  `match_network_companies` from the cron, then filters in `src/lib/network.ts`,
  the page and `find_connections` (+ docs).
- Idea: strip generic words ("technologies", "group", "labs", "hq") in
  `network_company_name_key`; "Datadog Technologies" vs "Datadog" only scores 0.38.

### First step: inspect Wilbur (done)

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

Note: production already has a `public.normalize_company_name(p text)` that is not in
this repo (created elsewhere). Don't replace or drop it; ours is `network_company_name_key`.
The paste-ready script starts with a guard that aborts if any object it creates already exists.
