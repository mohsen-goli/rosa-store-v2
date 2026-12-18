-- =============================================================================
-- ROSA Store V2 — defence in depth for profiles.role
-- =============================================================================
-- NOT APPLIED. Prepared for review.
--
-- Live state (verified 2026-12-18): self-service role escalation is currently
-- blocked only because `authenticated` has no column privilege on
-- `profiles.role` (table-level UPDATE was revoked and replaced by a
-- four-column grant). The RLS policy `Users can update own profile` allows
-- `auth.uid() = id` for any column, and `profiles_role_check` accepts
-- 'admin' — so a single future `GRANT UPDATE ON profiles` would reopen the
-- escalation path. There is no trigger protecting the column today.
--
-- This migration adds a row trigger that rejects any role change unless the
-- caller is the service role (via PostgREST JWT) or a direct database
-- superuser session (migrations / dashboard SQL editor). It also maintains
-- `profiles.updated_at`, which no trigger currently updates.
--
-- The trigger is SECURITY INVOKER on purpose: a SECURITY DEFINER trigger would
-- make `current_user` the function owner (postgres) and silently disable the
-- check for every caller.
--
-- Pending set (3 of 5) — apply in this order:
--   1. 20261218090000_order_stock_idempotency.sql
--   2. 20261218091000_least_privilege_grants.sql
--   3. 20261218092000_profile_role_guard.sql  (this file)
--   4. 20261218093000_realtime_catalog_publication.sql
--   5. 20261218094000_default_privileges.sql
-- =============================================================================

begin;

create schema if not exists private;

revoke all on schema private from public, anon;
grant usage on schema private to authenticated, service_role;

create or replace function private.enforce_profile_role_change()
returns trigger
language plpgsql
security invoker
set search_path = ''
as $function$
declare
  v_jwt_role text := '';
  v_claims_raw text;
begin
  -- PostgREST sets request.jwt.claims for every API request. Treat malformed
  -- or absent claims as "no JWT" (direct SQL session).
  v_claims_raw := nullif(current_setting('request.jwt.claims', true), '');

  if v_claims_raw is not null then
    begin
      v_jwt_role := coalesce(v_claims_raw::jsonb ->> 'role', '');
    exception
      when others then
        v_jwt_role := '';
    end;
  end if;

  if new.role is distinct from old.role then
    if v_jwt_role <> '' then
      -- Request arrived through the Data API. Only the service role may change
      -- a role, regardless of which function or policy allowed the UPDATE.
      if v_jwt_role <> 'service_role' then
        raise exception 'Only an administrator can change a profile role'
          using errcode = '42501';
      end if;
    elsif current_user not in ('postgres', 'supabase_admin', 'supabase_auth_admin') then
      -- Direct database session without a JWT.
      raise exception 'Only an administrator can change a profile role'
        using errcode = '42501';
    end if;
  end if;

  new.updated_at := now();
  return new;
end;
$function$;

comment on function private.enforce_profile_role_change() is
  'Rejects self-service changes to profiles.role and keeps profiles.updated_at fresh.';

revoke all on function private.enforce_profile_role_change() from public, anon, authenticated;

drop trigger if exists profiles_enforce_role_change on public.profiles;
create trigger profiles_enforce_role_change
  before update on public.profiles
  for each row
  execute function private.enforce_profile_role_change();

-- Self-check: the trigger must exist and be enabled.
do $$
begin
  if not exists (
    select 1
    from pg_trigger t
    join pg_class c on c.oid = t.tgrelid
    join pg_namespace n on n.oid = c.relnamespace
    where n.nspname = 'public'
      and c.relname = 'profiles'
      and t.tgname = 'profiles_enforce_role_change'
      and t.tgenabled <> 'D'
  ) then
    raise exception 'profiles_enforce_role_change trigger was not created';
  end if;
end;
$$;

commit;

-- =============================================================================
-- Rollback:
--   drop trigger if exists profiles_enforce_role_change on public.profiles;
--   drop function if exists private.enforce_profile_role_change();
-- The column privileges from 20261218091000 remain the primary guard.
-- =============================================================================
