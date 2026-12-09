-- The company sync's last step (market_companies_finalize_sync) rewrites the
-- merge marks across ~217k companies and re-queues people for matching: about
-- 30 s in production. It is called through the API, where statement_timeout is
-- 8 s, so every cycle since 2026-12-05 was cancelled and retried every 10 min.
-- A function-level timeout (applied by PostgREST for this RPC only) lets it
-- finish; everything else keeps the 8 s limit. The cron route allows 300 s.
alter function public.market_companies_finalize_sync(timestamptz) set statement_timeout = '5min';
