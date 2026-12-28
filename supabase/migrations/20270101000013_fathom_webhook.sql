-- The Fathom webhook FoxAim registered for itself (lib/fathom/webhook.ts). One row at most: it's
-- claimed before Fathom is called, so two runs can't register two webhooks.
create table public.fathom_webhook (
  singleton boolean primary key default true check (singleton),
  claimed_at timestamptz not null default now(),
  webhook_id text,
  -- AES-256-GCM, key derived from APP_SECRET. Null until Fathom has answered.
  secret_encrypted text
);

alter table public.fathom_webhook enable row level security;
revoke all on public.fathom_webhook from anon, authenticated;
grant all on public.fathom_webhook to service_role;
