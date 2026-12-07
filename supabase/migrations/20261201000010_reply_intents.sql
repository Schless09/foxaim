-- =============================================================================
-- Reply classification (AI) and intent routing.
--
-- Every prospect reply (LinkedIn or email) is classified once into an intent
-- (interested, question, not_now, referral, not_interested, out_of_office,
-- unsubscribe, other). Campaigns route intents in reply_routes:
--   {"interested": "branch", "not_now": "branch", "out_of_office": "snooze", ...}
-- Missing keys use the channel's reply trigger (on_linkedin_reply / on_email_reply).
-- An unsubscribe always stops every campaign and marks the prospect do-not-contact.
-- =============================================================================

create table public.reply_classifications (
  id uuid primary key default gen_random_uuid(),
  workspace_id uuid not null references public.workspaces (id) on delete cascade,
  prospect_id uuid,
  conversation_id uuid,
  channel text not null check (channel in ('linkedin', 'email')),
  source_ref text,                     -- Unipile message or email id (dedupe)
  intent text not null check (intent in ('interested', 'question', 'not_now', 'referral', 'not_interested', 'out_of_office', 'unsubscribe', 'other')),
  confidence numeric(3, 2) check (confidence between 0 and 1),
  summary text,
  follow_up_on date,                   -- not_now / out_of_office: the date they mention
  referral jsonb,                      -- {name, email, linkedin_url, title}
  model text not null,                 -- model that produced it ("mock" in dev)
  routed jsonb not null default '[]'::jsonb,  -- [{campaign_prospect_id, action}]
  created_at timestamptz not null default now(),
  foreign key (workspace_id, prospect_id) references public.prospects (workspace_id, id) on delete cascade,
  foreign key (workspace_id, conversation_id) references public.conversations (workspace_id, id) on delete set null (conversation_id)
);
-- NULL source refs never collide (NULLs are distinct), so this also works as an upsert target.
create unique index reply_classifications_source_uniq on public.reply_classifications (workspace_id, channel, source_ref);
create index reply_classifications_prospect_idx on public.reply_classifications (prospect_id, created_at desc);

alter table public.reply_classifications enable row level security;
create policy reply_classifications_select on public.reply_classifications for select to authenticated
  using (public.has_workspace_role(workspace_id, 'viewer'));
revoke all on public.reply_classifications from anon;
grant select on public.reply_classifications to authenticated;
grant all on public.reply_classifications to service_role;

alter table public.campaigns
  add column reply_routes jsonb not null default '{}'::jsonb check (jsonb_typeof(reply_routes) = 'object');

-- Intent follow-up steps are tracks too.
alter table public.campaign_steps drop constraint if exists campaign_steps_track_check;
alter table public.campaign_steps add constraint campaign_steps_track_check check (track in (
  'main', 'accepted', 'not_accepted', 'linkedin_reply', 'email_reply',
  'intent_interested', 'intent_question', 'intent_not_now', 'intent_referral', 'intent_not_interested'));
alter table public.campaign_prospects drop constraint if exists campaign_prospects_track_check;
alter table public.campaign_prospects add constraint campaign_prospects_track_check check (track in (
  'main', 'accepted', 'not_accepted', 'linkedin_reply', 'email_reply',
  'intent_interested', 'intent_question', 'intent_not_now', 'intent_referral', 'intent_not_interested'));

alter table public.campaign_prospects add column reply_intent text;
alter table public.conversations add column last_reply_intent text;

-- Do not contact: set by an unsubscribe reply (or manually). The engine never sends to these prospects.
alter table public.prospects
  add column do_not_contact boolean not null default false,
  add column do_not_contact_at timestamptz,
  add column do_not_contact_reason text;

alter table public.inbox_events drop constraint if exists inbox_events_kind_check;
alter table public.inbox_events add constraint inbox_events_kind_check
  check (kind in ('new_connection', 'invitation_sent', 'campaign_assigned', 'note', 'email_sent', 'email_received', 'email_bounced', 'reply_classified'));
