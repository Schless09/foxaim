-- Booking hand-offs: a lead who replied never reaches the hand-off step (their
-- reply stops it). When the SDR then sends them a booking link (e.g. Andy's
-- cal.com page), the app queues the step's hand-off anyway, for approval like
-- the others, with source 'booking'. Like a manual move, it goes ahead even
-- though they replied.

alter table public.handoffs drop constraint if exists handoffs_source_check;
alter table public.handoffs add constraint handoffs_source_check check (source in ('step', 'manual', 'booking'));

-- Once per enrollment and target, even after it was dismissed: sending the
-- link again doesn't ask again.
create unique index if not exists handoffs_booking_once_idx
  on public.handoffs (campaign_prospect_id, target_campaign_id)
  where source = 'booking';
