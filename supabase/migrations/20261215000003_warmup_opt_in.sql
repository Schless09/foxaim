-- The new-account warm-up is opt-in per account: switched on in the account's
-- Limits & schedule settings, never automatically.
alter table public.account_settings alter column warmup_until drop default;

comment on column public.account_settings.warmup_until is
  'Set when someone switches on warm-up for the account: until this time it sends fewer connection requests a day (8 in the first week, 14 in the second). Null: no warm-up.';

-- Warm-ups started automatically by 20261215000002 end; nobody chose them.
update public.account_settings set warmup_until = null where warmup_until is not null;
