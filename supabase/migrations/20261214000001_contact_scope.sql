-- =============================================================================
-- What a LinkedIn account records about the people it talks to.
--
-- 'all' (default): every connection and conversation the account has.
-- 'campaign_and_list': only people the account reached through a campaign
-- (a campaign prospect assigned to it) or on its own part of the workspace's
-- imported network list. Anyone else the person behind the account connects
-- with or messages personally is never stored: no connection event,
-- conversation, message, team-network entry or notification.
--
-- workspace_settings.default_contact_scope is applied to accounts connected
-- from now on, so new teammates start restricted where the workspace wants it.
-- =============================================================================

alter table public.linkedin_accounts
  add column if not exists contact_scope text not null default 'all'
  check (contact_scope in ('all', 'campaign_and_list'));

alter table public.workspace_settings
  add column if not exists default_contact_scope text not null default 'all'
  check (default_contact_scope in ('all', 'campaign_and_list'));
