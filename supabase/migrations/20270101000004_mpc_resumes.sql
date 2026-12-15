-- MpcBrain resumes: uploaded by hand (PDF, Word, text) or picked up from Slack channels.
-- A Slack file that can't be matched to one candidate waits in the inbox for the recruiter.

alter table public.mpc_candidates drop constraint if exists mpc_candidates_source_check;
alter table public.mpc_candidates add constraint mpc_candidates_source_check check (source in ('fathom', 'atlas', 'manual', 'import', 'slack'));
alter table public.mpc_context_items drop constraint if exists mpc_context_items_source_check;
alter table public.mpc_context_items add constraint mpc_context_items_source_check check (source in ('fathom', 'atlas', 'manual', 'import', 'slack'));

-- Slack channels (IDs) to read resumes from, and how far the reader has got.
alter table public.workspace_settings add column if not exists mpc_resume_channels text[] not null default '{}';
alter table public.workspace_settings add column if not exists mpc_slack_synced_at timestamptz;
alter table public.workspace_settings add column if not exists mpc_slack_error text;

create table public.mpc_resume_inbox (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  source text not null default 'slack' check (source in ('slack')),
  slack_file_id text not null,
  slack_channel text not null,
  slack_ts text not null,
  slack_permalink text,
  posted_by text,
  message_text text,
  filename text not null,
  resume_text text not null,
  emails text[] not null default '{}',
  status text not null default 'unmatched' check (status in ('unmatched', 'attached', 'dismissed')),
  candidate_id uuid,
  posted_at timestamptz not null,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, slack_file_id),
  foreign key (workspace_id, candidate_id) references public.mpc_candidates (workspace_id, id) on delete set null (candidate_id)
);
create index mpc_resume_inbox_ws_unmatched_idx on public.mpc_resume_inbox (workspace_id, posted_at desc) where status = 'unmatched';
create trigger mpc_resume_inbox_updated_at before update on public.mpc_resume_inbox
  for each row execute function public.set_updated_at();

alter table public.mpc_resume_inbox enable row level security;
create policy mpc_resume_inbox_select on public.mpc_resume_inbox for select to authenticated
  using (public.has_workspace_role(workspace_id, 'viewer'));
revoke all on public.mpc_resume_inbox from anon;
grant select on public.mpc_resume_inbox to authenticated;
grant all on public.mpc_resume_inbox to service_role;
