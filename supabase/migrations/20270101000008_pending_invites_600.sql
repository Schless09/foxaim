-- New LinkedIn accounts may have up to 600 pending invitations before new
-- ones wait (was 400). Existing accounts were moved to 600 by hand on
-- 2026-12-17; this sets the column default for accounts added later.

alter table public.account_settings alter column max_pending_invites set default 600;
