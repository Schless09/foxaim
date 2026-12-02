-- Team-wide 1st-degree connection lookup.
--
-- linkedin_relations used to hold only what incremental reconciliation saw (the
-- newest ~100 connections per account). To answer "is anyone on the team already
-- connected to this lead?" when leads are added, each account's full connection
-- list is now imported once (resumable, a few pages per cron run) and kept
-- current by the existing incremental sync.

alter table public.linkedin_accounts
  add column relations_backfill_cursor text,
  add column relations_backfilled_at timestamptz;

-- Public identifiers are matched case-insensitively against prospects
-- (prospects.public_identifier is stored lowercased); store them the same way.
update public.linkedin_relations
  set public_identifier = lower(public_identifier)
  where public_identifier is not null and public_identifier <> lower(public_identifier);

create index linkedin_relations_ws_provider_idx on public.linkedin_relations (workspace_id, provider_id);
create index linkedin_relations_ws_public_idx on public.linkedin_relations (workspace_id, public_identifier)
  where public_identifier is not null;

-- Primary ("alpha") sender: when several teammates are connected to a lead,
-- this account sends whenever it is one of them and can send.
alter table public.workspace_settings
  add column primary_sender_account_id uuid,
  add constraint workspace_settings_primary_sender_fk
    foreign key (workspace_id, primary_sender_account_id)
    references public.linkedin_accounts (workspace_id, id) on delete set null (primary_sender_account_id);
