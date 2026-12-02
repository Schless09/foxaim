-- =============================================================================
-- AI-drafted messages (OpenAI).
--
-- Two sources:
--   step   a campaign step with ai_mode = 'review': the AI writes the message from
--          the step's instructions and the conversation so far, and a pending
--          draft always waits for a person's approval (nothing AI-written is sent
--          without review).
--   reply  a prospect replied (interested / question): a suggested answer waits
--          in the Unibox and on the Drafts page.
-- Approved drafts become ordinary sending_jobs, so the safety gate, limits and
-- audit trail apply exactly as for any other message.
-- =============================================================================

alter table public.campaign_steps
  add column ai_mode text check (ai_mode = 'review');

create table public.ai_drafts (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  source text not null check (source in ('step', 'reply')),
  channel text not null check (channel in ('linkedin', 'email')),
  action public.job_action not null,                 -- message | inmail | email | manual_message
  account_id uuid not null,                          -- LinkedIn sender (relationship owner)
  email_account_id uuid,
  conversation_id uuid,
  prospect_id uuid not null,
  campaign_id uuid,
  campaign_prospect_id uuid,
  step_id uuid,
  reply_classification_id uuid references public.reply_classifications (id) on delete set null,
  subject text,
  body text not null check (char_length(body) <= 8000),
  ai_subject text,                                   -- as generated, kept for audit when edited
  ai_body text not null,
  review_reason text,                                -- why the AI asked for a human (auto mode)
  model text not null,
  status text not null default 'pending' check (status in ('pending', 'approved', 'sent', 'discarded', 'superseded', 'failed')),
  job_id uuid references public.sending_jobs (id) on delete set null,
  decided_by uuid references auth.users (id) on delete set null,
  decided_at timestamptz,
  error text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (workspace_id, id),
  foreign key (workspace_id, account_id) references public.linkedin_accounts (workspace_id, id) on delete cascade,
  foreign key (workspace_id, email_account_id) references public.email_accounts (workspace_id, id) on delete set null (email_account_id),
  foreign key (workspace_id, conversation_id) references public.conversations (workspace_id, id) on delete set null (conversation_id),
  foreign key (workspace_id, prospect_id) references public.prospects (workspace_id, id) on delete cascade,
  foreign key (workspace_id, campaign_id) references public.campaigns (workspace_id, id) on delete cascade,
  foreign key (workspace_id, campaign_prospect_id) references public.campaign_prospects (workspace_id, id) on delete cascade
);
-- One live draft per campaign step per prospect; one per replied conversation.
create unique index ai_drafts_step_pending_uniq on public.ai_drafts (campaign_prospect_id, step_id) where status = 'pending' and source = 'step';
create unique index ai_drafts_reply_pending_uniq on public.ai_drafts (conversation_id) where status = 'pending' and source = 'reply';
create index ai_drafts_ws_pending_idx on public.ai_drafts (workspace_id, created_at desc) where status = 'pending';
create index ai_drafts_conv_idx on public.ai_drafts (conversation_id, created_at desc);
create trigger ai_drafts_updated_at before update on public.ai_drafts
  for each row execute function public.set_updated_at();

-- Read for workspace members; every change goes through server actions (role-checked) or the engine.
alter table public.ai_drafts enable row level security;
create policy ai_drafts_select on public.ai_drafts for select to authenticated
  using (public.has_workspace_role(workspace_id, 'viewer'));
revoke all on public.ai_drafts from anon;
grant select on public.ai_drafts to authenticated;
grant all on public.ai_drafts to service_role;

do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    alter publication supabase_realtime add table public.ai_drafts;
  end if;
end $$;

-- Context the AI writes from (besides the step instructions and the conversation):
--   workspace knowledge: company, offer, FAQs, links, tone. Shared by every draft in the workspace.
--   campaign context: what this campaign is about, e.g. the role being recruited
--   for (a pasted job description), the angle and the call to action.
alter table public.workspace_settings
  add column ai_knowledge text not null default '' check (char_length(ai_knowledge) <= 20000),
  add column ai_knowledge_updated_at timestamptz,
  add column ai_knowledge_updated_by uuid references auth.users (id) on delete set null;
alter table public.campaigns
  add column ai_brief text not null default '' check (char_length(ai_brief) <= 20000);
