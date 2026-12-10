-- RecruiterBrain step 4: relationship memory.
-- See notes/recruiter-brain.md ("Relationship memory").
--
-- Facts about one person, kept on the company-wide person (people), so what
-- someone told Andy in Recruitcha is known when a client workspace's campaign
-- reaches them, and the other way round. Each fact says:
--   certainty  confirmed (they said it) or inferred (read between the lines)
--   source     reply (learned from something they wrote), person (a teammate added it)
--   observed   when it was true; expires_at when it stops being worth trusting
-- A newer fact that contradicts an older one supersedes it; a teammate can
-- retract a wrong one. Service role only, like people: the app reads facts in
-- server code and shows a workspace only the facts learned in it.

create table if not exists public.person_facts (
  id uuid primary key default gen_random_uuid(),
  person_id uuid not null references public.people (id) on delete cascade,
  company_id uuid not null references public.companies (id) on delete cascade,
  kind text not null check (kind in ('job_search', 'timing', 'preference', 'constraint', 'career_goal', 'relationship', 'other')),
  statement text not null check (length(statement) between 1 and 300),
  certainty text not null check (certainty in ('confirmed', 'inferred')),
  source text not null check (source in ('reply', 'person')),
  quote text check (quote is null or length(quote) <= 300),
  workspace_id uuid references public.workspaces (id) on delete set null,
  prospect_id uuid references public.prospects (id) on delete set null,
  conversation_id uuid references public.conversations (id) on delete set null,
  reply_classification_id uuid references public.reply_classifications (id) on delete set null,
  created_by uuid references auth.users (id) on delete set null,
  observed_at timestamptz not null default now(),
  expires_at timestamptz,
  status text not null default 'active' check (status in ('active', 'superseded', 'retracted')),
  superseded_by uuid references public.person_facts (id) on delete set null,
  retracted_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index if not exists person_facts_person_idx on public.person_facts (person_id, observed_at desc) where status = 'active';
create index if not exists person_facts_workspace_idx on public.person_facts (workspace_id);

drop trigger if exists person_facts_updated_at on public.person_facts;
create trigger person_facts_updated_at before update on public.person_facts
  for each row execute function public.set_updated_at();

alter table public.person_facts enable row level security;
revoke all on public.person_facts from anon, authenticated;
grant all on public.person_facts to service_role;

-- Which replies memory has read (new ones inline, older ones by the daily backfill).
alter table public.reply_classifications add column if not exists memory_at timestamptz;
create index if not exists reply_classifications_memory_idx on public.reply_classifications (created_at) where memory_at is null;
