-- Policies added after 20261206000001_db_hardening (relationship owners, Atlas
-- sync, hand-offs) were written in the per-row form. Rewrite them into the
-- set-based form with the same rule that migration used: identical visibility,
-- evaluated once per query instead of once per row.
do $$
declare
  p record;
  q text;
  c text;
  re constant text := 'has_workspace_role\(workspace_id, ''(\w+)''::workspace_role\)';
  rep constant text := '(workspace_id IN (SELECT workspace_ids_with_role(''\1''::workspace_role)))';
begin
  for p in
    select schemaname, tablename, policyname, cmd, roles, qual, with_check
      from pg_policies
     where schemaname = 'public'
       and (qual ~ re or with_check ~ re)
  loop
    q := case when p.qual is not null then regexp_replace(p.qual, re, rep, 'g') end;
    c := case when p.with_check is not null then regexp_replace(p.with_check, re, rep, 'g') end;
    execute format('drop policy %I on %I.%I', p.policyname, p.schemaname, p.tablename);
    execute format('create policy %I on %I.%I for %s to %s%s%s',
      p.policyname, p.schemaname, p.tablename, p.cmd, array_to_string(p.roles, ', '),
      case when q is not null then format(' using (%s)', q) else '' end,
      case when c is not null then format(' with check (%s)', c) else '' end);
  end loop;
end $$;
