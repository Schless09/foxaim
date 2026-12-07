-- Who a campaign reaches out to. It decides how replies are filed later
-- (candidates vs client contacts in the ATS) and lets the inbox and reports
-- separate recruiting from business development.
--
-- Nullable so existing campaigns keep running; the app requires it when a
-- campaign is created, edited or launched.

do $$ begin
  create type public.campaign_audience as enum ('recruiting', 'business_development');
exception when duplicate_object then null;
end $$;

alter table public.campaigns add column if not exists audience public.campaign_audience;
