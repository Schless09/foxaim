-- Earlier LinkedIn messages: a conversation opened in the app (e.g. from the
-- Network page) loads its existing LinkedIn chat history once. This marks that
-- the lookup ran, so opening the conversation again makes no LinkedIn call.
--
-- Idempotent: safe to run more than once.
alter table public.conversations
  add column if not exists history_loaded_at timestamptz;
