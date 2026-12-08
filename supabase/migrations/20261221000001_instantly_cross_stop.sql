-- =============================================================================
-- Cross-stop between LinkedIn and Instantly.
--
-- A lead added to Instantly by an "Add to Instantly" step is removed from that
-- Instantly campaign when they engage on LinkedIn (accept the invitation,
-- reply, or someone on the team messages them there). The engine marks the
-- push 'remove_pending' and a worker deletes the lead in Instantly.
--
-- The other way: a reply to the Instantly email marks the push 'replied' and
-- stops the prospect's LinkedIn steps (no hand-off, no messages).
-- =============================================================================

alter table public.instantly_pushes drop constraint if exists instantly_pushes_status_check;
alter table public.instantly_pushes add constraint instantly_pushes_status_check
  check (status in ('pending', 'sent', 'failed', 'remove_pending', 'removed', 'remove_failed', 'replied'));

alter table public.instantly_pushes
  add column if not exists remove_reason text,
  add column if not exists remove_attempts integer not null default 0,
  add column if not exists removed_at timestamptz,
  add column if not exists replied_at timestamptz;

create index if not exists instantly_pushes_remove_idx on public.instantly_pushes (updated_at) where status = 'remove_pending';
create index if not exists instantly_pushes_lookup_idx on public.instantly_pushes (instantly_campaign_id, email);
create index if not exists instantly_pushes_prospect_idx on public.instantly_pushes (workspace_id, prospect_id);
