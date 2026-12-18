# Layoff tracker

Tracks tech layoffs, the Bay Area flagged, to feed outbound sourcing for tech startup roles and RecruiterBrain timing.
Its own module (`src/lib/layoffs/`), not part of RecruiterBrain: it collects company-level events on a schedule, and
RecruiterBrain only reads them as a signal.

## Sources

| Source | What it gives | Gaps |
| --- | --- | --- |
| California EDD WARN report (`edd.ts`) | Official notices: site address and county, headcount, notice and effective dates, NAICS industry. An XLSX of the current fiscal year (July to June), updated Tuesdays and Thursdays. | Sites with 75+ employees only; remote staff and small startups mostly missing. Filer names are legal entities ("Formagrid Inc. dba Airtable"), cleaned in `normalize.ts`. |
| Layoffs.fyi (`layoffs-fyi.ts`) | Crowdsourced tech layoffs from news, startups included: date, count, % of staff, source link; industry, country and a short description from the company page. | No documented API: we read the JSON its own pages load (`layoffs-fyi.onrender.com`), which can change without notice. No location field: Bay Area comes from the description or the matched company's HQ. Counts are often missing. Ask the maintainer before relying on it commercially. |

Notice: WARN notices usually come about 60 days before the effective date, so people are often still employed and
looking. Neither source names people: a layoff says a company cut jobs, never who.

## Flow

1. `/api/cron/layoffs` (daily 03:41 UTC, before signals) runs `runLayoffIngest` (`ingest.ts`): WARN report, this
   year's layoffs.fyi events (last year too in January), the layoffs.fyi company list (a WARN filer it tracks counts as
   tech, besides NAICS 51), up to 60 layoffs.fyi company pages for new events, then `match_layoff_events()` (SQL) which
   matches events to `market_companies` by normalized name (an ambiguous name only when exactly one candidate is
   headquartered in the Bay Area) and marks layoffs.fyi events Bay Area from the company's HQ. Each source fails on its
   own.
2. `layoff_events` (one row per source event; WARN has one per site) is public reference data: every signed-in user can
   read it, only the service role writes.
3. Consumers:
   - **Layoffs page** (`/layoffs`): events grouped by company (`group.ts`) with how many people the team knows there.
   - **Network filter**: `company_layoffs_since` on `findConnections` (Network page "Bay Area layoffs" filter, `GET
     /network`, MCP `find_connections`): people whose matched company had a tech layoff. Only matched people
     (`network_people.matched_company_id`).
   - **RecruiterBrain**: step 4 of the daily signals run (`wakes.ts`): a tech layoff at a waiting lead's current
     employer (by `companyKey`), announced after it started waiting and within 60 days, adds a `layoff` signal and wakes
     them. The context line tells RecruiterBrain the layoff is public but never to say or imply they were affected.

## Not yet

- People search outside the team network (e.g. Crustdata by past employer and location) to source people at affected
  companies the team doesn't know.
- Other states' WARN data (Big Local News `warn-scraper`) for Bay Area companies filing elsewhere.
- The WARN XLSX only covers the current fiscal year; older years are PDFs and are not loaded.
