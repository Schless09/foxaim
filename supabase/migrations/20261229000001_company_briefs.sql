-- Company briefs: what the AI knows about a prospect's current employer before
-- it picks a play. Funding (stage, last round and when, total raised), size and
-- public news from the last 90 days, with sources. Built from market_companies
-- when it has the company, plus a web search for what it lacks and for news.
-- Shared by every workspace (public facts about companies), kept 30 days.
--
-- outreach_decisions.company: the brief the decision was made with (a copy, so
-- reviewers see exactly what the AI saw).
-- prospect_signals kind 'company_news': fresh news (a raise, layoffs, an
-- acquisition, leadership change) at a waiting lead's company wakes them.

create table if not exists public.company_briefs (
  company_key text primary key,                 -- lib/intel/positions employerKey: LinkedIn company id or slug, else the name
  name text not null,
  linkedin_url text,
  via text not null default 'web' check (via in ('market', 'web', 'market+web')),
  brief jsonb not null default '{}'::jsonb,      -- lib/intel/company CompanyBrief
  researched_at timestamptz not null default now(),
  error text
);

alter table public.company_briefs enable row level security;
drop policy if exists company_briefs_select on public.company_briefs;
create policy company_briefs_select on public.company_briefs for select to authenticated using (true);
grant select on public.company_briefs to authenticated;
grant all on public.company_briefs to service_role;

alter table public.outreach_decisions
  add column if not exists company jsonb;

alter table public.prospect_signals drop constraint if exists prospect_signals_kind_check;
alter table public.prospect_signals
  add constraint prospect_signals_kind_check
  check (kind in ('job_change', 'work_anniversary', 'company_news'));
