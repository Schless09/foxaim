-- Relationship owners: senior accounts (e.g. the founders) who should own the
-- relationship with people a campaign's junior senders reach. From the Unibox,
-- a person asks an owner to send their own connection request; owners rotate
-- round robin per campaign.

create table if not exists public.campaign_owners (
  workspace_id uuid not null,
  campaign_id uuid not null,
  account_id uuid not null,
  created_at timestamptz not null default now(),
  primary key (campaign_id, account_id),
  foreign key (workspace_id, campaign_id) references public.campaigns (workspace_id, id) on delete cascade,
  foreign key (workspace_id, account_id) references public.linkedin_accounts (workspace_id, id) on delete cascade
);
create index if not exists campaign_owners_account_idx on public.campaign_owners (account_id);

alter table public.campaign_owners enable row level security;
grant select, insert, delete on public.campaign_owners to authenticated;
grant all on public.campaign_owners to service_role;
create policy campaign_owners_select on public.campaign_owners for select to authenticated using (public.has_workspace_role(workspace_id, 'viewer'));
create policy campaign_owners_insert on public.campaign_owners for insert to authenticated with check (public.has_workspace_role(workspace_id, 'manager'));
create policy campaign_owners_delete on public.campaign_owners for delete to authenticated using (public.has_workspace_role(workspace_id, 'manager'));

-- Optional note on the owner's connection request (spintax and {{variables}}).
alter table public.campaigns add column if not exists owner_note text not null default ''
  check (char_length(owner_note) <= 1000);

-- Owner requests are campaign-attributed but not part of the campaign's
-- sequence: they have no enrollment, a person asked for them, and they must
-- still go out after the junior's campaign is paused or completed.
alter table public.sending_jobs add column if not exists is_owner_request boolean not null default false;
create index if not exists sending_jobs_owner_idx on public.sending_jobs (campaign_id, prospect_id) where is_owner_request;

-- Campaign-level cancels (pause, archive, completion, sender removal) leave
-- owner requests alone. Account-level cancels (emergency stop, account paused,
-- disconnected or removed) still stop them.
create or replace function public.engine_cancel_jobs(p_account_id uuid, p_campaign_id uuid, p_reason text)
returns int language plpgsql security definer set search_path = public as $$
declare n int;
begin
  if p_account_id is null and p_campaign_id is null then
    raise exception 'account or campaign required';
  end if;
  with c as (
    update sending_jobs set status = 'cancelled', last_error = p_reason, completed_at = now()
     where status = 'scheduled'
       and action <> 'manual_message'
       and (p_account_id is null or account_id = p_account_id)
       and (p_campaign_id is null or campaign_id = p_campaign_id)
       and not (p_campaign_id is not null and is_owner_request)
    returning campaign_prospect_id
  ), r as (
    update campaign_prospects cp set next_action_at = now()
      from c where cp.id = c.campaign_prospect_id and cp.status in ('pending', 'in_progress')
    returning 1
  )
  select count(*) into n from c;
  return n;
end $$;
