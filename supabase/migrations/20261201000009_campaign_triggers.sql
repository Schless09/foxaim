-- =============================================================================
-- Campaign triggers: events that decide what a prospect does next.
--
--   on_accept          continue -> the sequence goes on (steps after the
--                                  invitation wait for acceptance; default)
--                      branch   -> acceptance stops the main sequence and starts
--                                  the "accepted" steps (e.g. an email right away)
--   on_not_accepted    stop     -> the sequence ends after invite_timeout_days (default)
--                      branch   -> the "not accepted" steps run instead
--   on_linkedin_reply  stop | continue | branch  (branch -> "linkedin_reply" steps)
--   on_email_reply     stop | continue | branch  (branch -> "email_reply" steps)
--
-- Steps belong to a track (the main sequence or one trigger's steps). A
-- prospect is on exactly one track; current_step indexes that track's steps.
-- =============================================================================

alter table public.campaigns
  add column on_accept text not null default 'continue' check (on_accept in ('continue', 'branch')),
  add column on_not_accepted text not null default 'stop' check (on_not_accepted in ('stop', 'branch')),
  add column invite_timeout_days int not null default 30 check (invite_timeout_days between 1 and 90),
  add column on_linkedin_reply text not null default 'stop' check (on_linkedin_reply in ('stop', 'continue', 'branch')),
  add column on_email_reply text not null default 'stop' check (on_email_reply in ('stop', 'continue', 'branch'));

update public.campaigns
   set on_linkedin_reply = case when stop_on_reply then 'stop' else 'continue' end,
       on_email_reply = case when stop_on_reply then 'stop' else 'continue' end;

alter table public.campaign_steps
  add column track text not null default 'main'
    check (track in ('main', 'accepted', 'not_accepted', 'linkedin_reply', 'email_reply'));
create index campaign_steps_track_idx on public.campaign_steps (campaign_id, track, position);

alter table public.campaign_prospects
  add column track text not null default 'main'
    check (track in ('main', 'accepted', 'not_accepted', 'linkedin_reply', 'email_reply')),
  add column track_started_at timestamptz,
  add column replied_via text check (replied_via in ('linkedin', 'email'));
create index campaign_prospects_invite_timeout_idx on public.campaign_prospects (campaign_id, connection_status, invited_at) where connection_status = 'pending';
