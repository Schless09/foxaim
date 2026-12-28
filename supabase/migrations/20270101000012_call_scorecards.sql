-- Post-call scorecards: one row per Fathom recording offered to the recruiter in Slack. They pick
-- the client, add their thoughts, then review the drafted write-up and approve it (lib/scorecards).
create table public.call_scorecards (
  id uuid primary key default gen_random_uuid(),
  fathom_recording_id bigint not null unique,
  title text not null default '',
  occurred_at timestamptz not null,
  duration_seconds int,
  recorder_name text,
  share_url text not null,
  candidate_name text,
  candidate_email text,
  -- offered: waiting for a client. writing: the draft is being written. posting: approved, on its way.
  status text not null default 'offered' check (status in ('offered', 'skipped', 'writing', 'draft', 'posting', 'posted', 'failed')),
  client text,
  role text,
  verdict text,
  -- 1 to 4, for clients whose ATS scorecard asks for an overall rating.
  rating smallint check (rating between 1 and 4),
  thoughts text,
  linkedin_url text,
  body text,
  -- Bumped on every change to the draft, so a stale button never posts text nobody read.
  version int not null default 0,
  error text,
  ats_candidate_id text,
  ats_url text,
  -- How the candidate was found in the ATS (email, linkedin, name), and the source it lists.
  ats_match text,
  ats_source text,
  -- The note (Ashby) or scorecard (Dover) the write-up was saved to.
  ats_note_id text,
  ats_note_url text,
  ats_error text,
  -- The recruiter's card: a DM from the bot, then the draft in the bios channel.
  slack_channel text,
  slack_ts text,
  posted_channel text,
  posted_ts text,
  posted_at timestamptz,
  last_reminded_at timestamptz,
  status_changed_at timestamptz not null default now(),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create index call_scorecards_open_idx on public.call_scorecards (status, status_changed_at) where status in ('offered', 'writing', 'draft', 'posting');
create trigger call_scorecards_updated_at before update on public.call_scorecards
  for each row execute function public.set_updated_at();

-- Holds candid notes on candidates: server only, no access from the browser.
alter table public.call_scorecards enable row level security;
revoke all on public.call_scorecards from anon, authenticated;
grant all on public.call_scorecards to service_role;
