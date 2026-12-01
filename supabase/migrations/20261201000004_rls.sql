-- =============================================================================
-- Row Level Security. Default deny: every table has RLS enabled; only the
-- policies below grant access. Tables written exclusively by the server
-- (engine, webhooks, sync) get read-only policies for members and no write
-- policies at all, so only the service role can modify them.
--
-- Role model (workspace_role, ordered):
--   viewer  < member  < manager  < admin  < owner
--   viewer : read-only
--   member : prospects, templates, tags, notes, inbox replies
--   manager: campaigns, LinkedIn account pause/limits
--   admin  : workspace settings, members, account removal
--   owner  : everything
-- Company owners/admins implicitly hold owner/admin on all company workspaces.
-- =============================================================================

do $$
declare t text;
begin
  foreach t in array array[
    'profiles','companies','company_members','workspaces','workspace_members','workspace_settings',
    'invitations','audit_logs','rate_limits','linkedin_accounts','account_settings','unipile_auth_sessions',
    'linkedin_relations','template_folders','templates','prospects','prospect_custom_fields','tags',
    'prospect_tags','campaigns','campaign_senders','campaign_steps','campaign_prospects','conversations',
    'messages','connection_events','inbox_events','internal_notes','notifications','activities',
    'account_daily_usage','sending_jobs','sending_logs','webhook_events'
  ] loop
    execute format('alter table public.%I enable row level security', t);
  end loop;
end $$;

-- Profiles ------------------------------------------------------------------------
create policy profiles_select on public.profiles for select to authenticated
  using (id = auth.uid() or public.shares_company_with(id));
create policy profiles_update on public.profiles for update to authenticated
  using (id = auth.uid()) with check (id = auth.uid());

-- Companies (created through create_company RPC) --------------------------------------
create policy companies_select on public.companies for select to authenticated
  using (deleted_at is null and public.company_role_of(id) is not null);
create policy companies_update on public.companies for update to authenticated
  using (public.has_company_role(id, 'admin')) with check (public.has_company_role(id, 'admin'));

create policy company_members_select on public.company_members for select to authenticated
  using (public.company_role_of(company_id) is not null);
-- Admins manage members, but can never grant a role above their own.
create policy company_members_insert on public.company_members for insert to authenticated
  with check (public.has_company_role(company_id, 'admin') and role <= public.company_role_of(company_id));
create policy company_members_update on public.company_members for update to authenticated
  using (public.has_company_role(company_id, 'admin') and role <= public.company_role_of(company_id))
  with check (public.has_company_role(company_id, 'admin') and role <= public.company_role_of(company_id));
create policy company_members_delete on public.company_members for delete to authenticated
  using ((public.has_company_role(company_id, 'admin') and role <= public.company_role_of(company_id)) or user_id = auth.uid());

-- Workspaces (created through create_workspace RPC) -------------------------------------
create policy workspaces_select on public.workspaces for select to authenticated
  using (deleted_at is null and public.workspace_role_of(id) is not null);
create policy workspaces_update on public.workspaces for update to authenticated
  using (public.has_workspace_role(id, 'admin')) with check (public.has_workspace_role(id, 'admin'));

create policy workspace_members_select on public.workspace_members for select to authenticated
  using (public.has_workspace_role(workspace_id, 'viewer'));
create policy workspace_members_insert on public.workspace_members for insert to authenticated
  with check (public.has_workspace_role(workspace_id, 'admin') and role <= public.workspace_role_of(workspace_id)
              and exists (select 1 from public.workspaces w join public.company_members cm
                            on cm.company_id = w.company_id and cm.user_id = workspace_members.user_id
                           where w.id = workspace_members.workspace_id));
create policy workspace_members_update on public.workspace_members for update to authenticated
  using (public.has_workspace_role(workspace_id, 'admin') and role <= public.workspace_role_of(workspace_id))
  with check (public.has_workspace_role(workspace_id, 'admin') and role <= public.workspace_role_of(workspace_id));
create policy workspace_members_delete on public.workspace_members for delete to authenticated
  using ((public.has_workspace_role(workspace_id, 'admin') and role <= public.workspace_role_of(workspace_id)) or user_id = auth.uid());

create policy workspace_settings_select on public.workspace_settings for select to authenticated
  using (public.has_workspace_role(workspace_id, 'viewer'));
create policy workspace_settings_update on public.workspace_settings for update to authenticated
  using (public.has_workspace_role(workspace_id, 'admin')) with check (public.has_workspace_role(workspace_id, 'admin'));

create policy invitations_select on public.invitations for select to authenticated
  using (public.has_company_role(company_id, 'admin'));
create policy invitations_update on public.invitations for update to authenticated
  using (public.has_company_role(company_id, 'admin')) with check (public.has_company_role(company_id, 'admin'));

create policy audit_logs_select on public.audit_logs for select to authenticated
  using ((company_id is not null and public.has_company_role(company_id, 'admin'))
      or (workspace_id is not null and public.has_workspace_role(workspace_id, 'admin')));

-- LinkedIn accounts: created only by the verified hosted-auth flow (service role).
create policy linkedin_accounts_select on public.linkedin_accounts for select to authenticated
  using (public.has_workspace_role(workspace_id, 'viewer'));
create policy linkedin_accounts_update on public.linkedin_accounts for update to authenticated
  using (public.has_workspace_role(workspace_id, 'manager')) with check (public.has_workspace_role(workspace_id, 'manager'));

create policy account_settings_select on public.account_settings for select to authenticated
  using (public.has_workspace_role(workspace_id, 'viewer'));
create policy account_settings_update on public.account_settings for update to authenticated
  using (public.has_workspace_role(workspace_id, 'manager')) with check (public.has_workspace_role(workspace_id, 'manager'));

-- Standard workspace content tables: read = viewer, write = given role --------------------
do $$
declare
  rec record;
begin
  for rec in select * from (values
    ('template_folders', 'member'),
    ('templates', 'member'),
    ('prospects', 'member'),
    ('prospect_custom_fields', 'member'),
    ('tags', 'member'),
    ('prospect_tags', 'member'),
    ('campaigns', 'manager'),
    ('campaign_senders', 'manager'),
    ('campaign_steps', 'manager'),
    ('campaign_prospects', 'manager')
  ) as v(tbl, write_role) loop
    execute format('create policy %1$s_select on public.%1$I for select to authenticated using (public.has_workspace_role(workspace_id, %2$L))', rec.tbl, 'viewer');
    execute format('create policy %1$s_insert on public.%1$I for insert to authenticated with check (public.has_workspace_role(workspace_id, %2$L))', rec.tbl, rec.write_role);
    execute format('create policy %1$s_update on public.%1$I for update to authenticated using (public.has_workspace_role(workspace_id, %2$L)) with check (public.has_workspace_role(workspace_id, %2$L))', rec.tbl, rec.write_role);
    execute format('create policy %1$s_delete on public.%1$I for delete to authenticated using (public.has_workspace_role(workspace_id, %2$L))', rec.tbl, rec.write_role);
  end loop;
end $$;

-- Inbox ------------------------------------------------------------------------------
create policy conversations_select on public.conversations for select to authenticated
  using (public.has_workspace_role(workspace_id, 'viewer'));
create policy conversations_update on public.conversations for update to authenticated
  using (public.has_workspace_role(workspace_id, 'member')) with check (public.has_workspace_role(workspace_id, 'member'));

create policy internal_notes_select on public.internal_notes for select to authenticated
  using (public.has_workspace_role(workspace_id, 'viewer'));
create policy internal_notes_insert on public.internal_notes for insert to authenticated
  with check (public.has_workspace_role(workspace_id, 'member') and author_id = auth.uid());
create policy internal_notes_delete on public.internal_notes for delete to authenticated
  using (author_id = auth.uid() or public.has_workspace_role(workspace_id, 'admin'));

create policy notifications_select on public.notifications for select to authenticated
  using (user_id = auth.uid() and public.has_workspace_role(workspace_id, 'viewer'));
create policy notifications_update on public.notifications for update to authenticated
  using (user_id = auth.uid()) with check (user_id = auth.uid());

-- Server-written tables: read-only for workspace members ---------------------------------
do $$
declare t text;
begin
  foreach t in array array[
    'messages', 'connection_events', 'inbox_events', 'activities', 'account_daily_usage',
    'sending_jobs', 'sending_logs'
  ] loop
    execute format('create policy %1$s_select on public.%1$I for select to authenticated using (public.has_workspace_role(workspace_id, %2$L))', t, 'viewer');
  end loop;
end $$;

create policy webhook_events_select on public.webhook_events for select to authenticated
  using (workspace_id is not null and public.has_workspace_role(workspace_id, 'admin'));

-- unipile_auth_sessions, linkedin_relations, rate_limits: no policies (service role only).

-- Grants: Supabase grants table privileges to anon/authenticated by default; RLS
-- then filters. Make the intent explicit and strip anon of everything.
revoke all on all tables in schema public from anon;
grant select, insert, update, delete on all tables in schema public to authenticated;
grant all on all tables in schema public to service_role;
grant usage on all sequences in schema public to authenticated, service_role;

-- Tenant bootstrap RPCs are for signed-in users only.
revoke execute on function public.create_company(text, text) from public, anon;
revoke execute on function public.create_workspace(uuid, text) from public, anon;
revoke execute on function public.accept_invitation(text) from public, anon;
grant execute on function public.create_company(text, text) to authenticated;
grant execute on function public.create_workspace(uuid, text) to authenticated;
grant execute on function public.accept_invitation(text) to authenticated;
