-- RecruiterBrain on replies.
--
-- When a prospect replies on LinkedIn, RecruiterBrain reads everything known
-- about them and makes two decisions, stored as one reply_plans row:
--   1. respond now: a draft to answer them (pitch, check_in, referral_ask) or
--      no reply ('none'). The draft waits for a person like every AI draft.
--   2. a future action: what to do later if the conversation goes quiet
--      (next_play) and when (next_at), with a reason a recruiter can check.
--
-- A scheduled future action fires from the daily signals job: RecruiterBrain
-- looks at the conversation again and writes the follow-up draft (or plans
-- another date). A new reply from them cancels the plan before a new one is made.

create table if not exists public.reply_plans (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  conversation_id uuid not null,
  prospect_id uuid not null,
  account_id uuid,
  campaign_id uuid,
  reply_classification_id uuid references public.reply_classifications (id) on delete set null,
  -- What made RecruiterBrain decide: their reply, or an earlier plan's future action coming due.
  trigger text not null check (trigger in ('reply', 'follow_up')),
  -- Respond now.
  now_play text not null check (now_play in ('pitch', 'check_in', 'referral_ask', 'none')),
  reason text,
  draft_id uuid references public.ai_drafts (id) on delete set null,
  -- The future action.
  next_play text check (next_play in ('pitch', 'check_in', 'referral_ask')),
  next_at timestamptz,
  next_reason text,
  -- scheduled: the future action is waiting for its date. done: nothing more planned.
  -- fired: the date came and RecruiterBrain looked again. cancelled: they replied again,
  -- or a person cleared it. replaced: a person picked another play for the reply.
  status text not null default 'done' check (status in ('scheduled', 'done', 'fired', 'cancelled', 'replaced')),
  cancelled_by text,                                -- new_reply | person
  fired_at timestamptz,
  forced boolean not null default false,            -- a person chose the play
  company jsonb,
  model text,
  created_at timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, conversation_id) references public.conversations (workspace_id, id) on delete cascade,
  foreign key (workspace_id, prospect_id) references public.prospects (workspace_id, id) on delete cascade,
  check ((next_play is null) = (next_at is null))
);
create index if not exists reply_plans_conversation_idx on public.reply_plans (conversation_id, created_at desc);
create index if not exists reply_plans_due_idx on public.reply_plans (next_at) where status = 'scheduled';

alter table public.reply_plans enable row level security;
drop policy if exists reply_plans_select on public.reply_plans;
create policy reply_plans_select on public.reply_plans for select to authenticated
  using (public.has_workspace_role(workspace_id, 'viewer'));
revoke all on public.reply_plans from anon;
revoke insert, update, delete on public.reply_plans from authenticated;
grant select on public.reply_plans to authenticated;
grant all on public.reply_plans to service_role;

alter table public.ai_drafts add column if not exists reply_plan_id uuid references public.reply_plans (id) on delete set null;

-- Timeline: RecruiterBrain's decision on a reply, shown under the reply's label.
alter table public.inbox_events drop constraint if exists inbox_events_kind_check;
alter table public.inbox_events add constraint inbox_events_kind_check
  check (kind in ('new_connection', 'invitation_sent', 'campaign_assigned', 'note', 'email_sent', 'email_received', 'email_bounced', 'reply_classified', 'meeting_booked', 'recruiter_brain'));
