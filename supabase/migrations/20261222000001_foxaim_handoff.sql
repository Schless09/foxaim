-- =============================================================================
-- Hand-offs to another FoxAim campaign.
--
-- A hand-off step can target a FoxAim campaign instead of Aimfox (step
-- subject 'FOXAIM', body = that campaign's id), in any workspace of the same
-- company: e.g. SDR seats send the invitation, and once a person approves, the
-- lead joins the hiring manager's own campaign. The hand-off row stores
-- provider 'foxaim' and key_env 'FOXAIM' (there is no key).
-- Idempotent: safe to run more than once.
-- =============================================================================

alter table public.handoffs drop constraint if exists handoffs_provider_check;
alter table public.handoffs
  add constraint handoffs_provider_check check (provider in ('aimfox', 'foxaim'));

alter table public.handoffs drop constraint if exists handoffs_key_env_check;
alter table public.handoffs
  add constraint handoffs_key_env_check check (
    (provider = 'aimfox' and key_env ~ '^[A-Z0-9_]*AIMFOX_API_KEY$')
    or (provider = 'foxaim' and key_env = 'FOXAIM')
  );
