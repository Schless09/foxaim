-- Reconnect share links.
--
-- When a LinkedIn account in the workspace needs re-authentication, a manager
-- can send its owner a link instead of signing in on their behalf. Opening it
-- needs no login: the visitor signs in on Unipile's hosted page in reconnect
-- mode, which restores the SAME Unipile account (and so the same account row,
-- campaigns and history). A sign-in to a different LinkedIn account is refused.
--
-- A reconnect link is an account_connect_links row with target_account_id set.

alter table public.account_connect_links
  add column if not exists target_account_id uuid references public.linkedin_accounts (id) on delete cascade;
create index if not exists account_connect_links_target_idx on public.account_connect_links (target_account_id) where target_account_id is not null;
