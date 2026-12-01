-- Realtime: stream inbox + notification changes to the browser. Supabase Realtime
-- evaluates RLS select policies per subscriber, so tenants only receive their rows.
do $$
begin
  if exists (select 1 from pg_publication where pubname = 'supabase_realtime') then
    alter publication supabase_realtime add table
      public.conversations, public.messages, public.notifications, public.connection_events, public.linkedin_accounts;
  end if;
end $$;
