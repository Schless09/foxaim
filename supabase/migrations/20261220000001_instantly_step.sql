-- =============================================================================
-- "Add to Instantly" campaign step.
--
-- Like a hand-off it contacts no one on LinkedIn, but it needs no approval:
-- a prospect who reaches it (typically "If not accepted" after N days) is
-- added to an Instantly campaign, which emails them. The step's body holds the
-- Instantly campaign id and its subject the NAME of the environment variable
-- holding the Instantly API key (INSTANTLY*_API_KEY, never the key).
--
-- Each push is recorded in public.handoffs with provider 'instantly' and the
-- email it used. A push that failed (no email, say) stays there as 'failed'
-- and shows on the Hand-offs page, where Retry tries again.
-- Idempotent: safe to run more than once.
-- =============================================================================

alter type public.step_action add value if not exists 'instantly';

alter table public.handoffs drop constraint if exists handoffs_provider_check;
alter table public.handoffs
  add constraint handoffs_provider_check check (provider in ('aimfox', 'instantly'));

alter table public.handoffs drop constraint if exists handoffs_key_env_check;
alter table public.handoffs
  add constraint handoffs_key_env_check check (
    (provider = 'aimfox' and key_env ~ '^[A-Z0-9_]*AIMFOX_API_KEY$')
    or (provider = 'instantly' and key_env ~ '^INSTANTLY[A-Z0-9_]*_API_KEY$')
  );

alter table public.handoffs add column if not exists email text;
