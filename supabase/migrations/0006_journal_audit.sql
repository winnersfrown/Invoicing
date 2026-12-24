-- Keep the existing membership policy and append-only triggers. This additional
-- restriction applies even if a permissive insert policy is added later.
create policy audit_events_authenticated_integrity on public.audit_events
  as restrictive for insert to authenticated
  with check (
    actor_type = 'user' and actor_id = (select auth.uid())::text
    and lower(trim(target_type)) !~ '^journal'
    and lower(trim(event_type)) !~ '^journal'
  );
