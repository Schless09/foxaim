-- Atlas: once someone is in Atlas, every later reply (theirs or ours) is
-- added to them as its own note, the way Dover logs replies. This table
-- claims each message before its note is written, so a message is never
-- noted twice. Members can see it; only server code writes it.

create table if not exists public.atlas_reply_logs (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  conversation_id uuid not null,
  event_key text not null,
  status text not null default 'pending' check (status in ('pending', 'logged', 'skipped', 'failed')),
  atlas_person_id text,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (conversation_id, event_key),
  foreign key (workspace_id, conversation_id) references public.conversations (workspace_id, id) on delete cascade
);
drop trigger if exists atlas_reply_logs_updated_at on public.atlas_reply_logs;
create trigger atlas_reply_logs_updated_at before update on public.atlas_reply_logs
  for each row execute function public.set_updated_at();
alter table public.atlas_reply_logs enable row level security;
drop policy if exists atlas_reply_logs_select on public.atlas_reply_logs;
create policy atlas_reply_logs_select on public.atlas_reply_logs for select to authenticated
  using (workspace_id in (select public.workspace_ids_with_role('viewer'::public.workspace_role)));
revoke all on public.atlas_reply_logs from anon, authenticated;
grant select on public.atlas_reply_logs to authenticated;
grant all on public.atlas_reply_logs to service_role;
