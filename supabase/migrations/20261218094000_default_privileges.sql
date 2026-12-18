-- =============================================================================
-- ROSA Store V2 — stop future objects from inheriting excessive grants
-- =============================================================================
-- NOT APPLIED. Prepared for review; apply last, after 20261218090000..093000.
--
-- Why this exists
-- ---------------
-- 20261218091000 fixes the privileges on the 15 tables that exist today, but it
-- does not touch `pg_default_acl`. Verified on the live project (2026-12-18),
-- schema `public` has these default ACLs:
--
--   owner postgres        tables     {postgres=arwdDxtm, anon=arwdDxtm,
--                                     authenticated=arwdDxtm, service_role=arwdDxtm}
--                         functions  {postgres=X, anon=X, authenticated=X, service_role=X}
--                         sequences  {postgres=rwU, anon=rwU, authenticated=rwU,
--                                     service_role=rwU}
--   owner supabase_admin  tables     (same, granted by supabase_admin)
--                         functions  (same)
--                         sequences  (same)
--
-- So every table, function and sequence created in `public` afterwards would
-- silently regain full privileges for anon and authenticated — exactly the
-- state 20261218091000 removes. Without this migration the fix decays as soon
-- as the next catalog table ships.
--
-- Scope and limits
-- ----------------
-- * Only `FOR ROLE postgres` can be changed from a migration: `postgres` is not
--   a superuser on this project and is not a member of `supabase_admin`
--   (verified: pg_has_role('postgres','supabase_admin','MEMBER') = false), so
--   altering supabase_admin's defaults is rejected by PostgreSQL. Objects the
--   team creates (CLI migrations, SQL editor, dashboard table editor) are
--   created by `postgres`, which is what this migration covers. The residual
--   supabase_admin defaults are documented in docs/database.md §2.4 with a
--   verification query.
-- * `service_role` keeps its defaults on purpose: the admin tooling and any
--   server-side automation rely on it, and it never reaches a browser.
-- * New objects are now fail-closed. A future table needs an explicit GRANT in
--   the migration that creates it; a future function needs an explicit
--   GRANT EXECUTE. This is the intended policy and is enforced by the self-check
--   below plus the new-table test in scripts/verify-migrations.mjs.
--
-- Pending set (5 of 5) — apply in this order:
--   1. 20261218090000_order_stock_idempotency.sql
--   2. 20261218091000_least_privilege_grants.sql
--   3. 20261218092000_profile_role_guard.sql
--   4. 20261218093000_realtime_catalog_publication.sql
--   5. 20261218094000_default_privileges.sql  (this file)
-- =============================================================================

begin;

-- Tables ---------------------------------------------------------------------
alter default privileges for role postgres in schema public
  revoke all on tables from anon, authenticated;

-- Sequences (no sequence exists today; this keeps it that way) ---------------
alter default privileges for role postgres in schema public
  revoke all on sequences from anon, authenticated;

-- Functions ------------------------------------------------------------------
-- The project's default ACL grants EXECUTE explicitly to anon/authenticated.
-- That part is removable and is removed here.
alter default privileges for role postgres in schema public
  revoke all on functions from anon, authenticated;

-- PUBLIC is a different story. PostgreSQL always grants EXECUTE on a new
-- function to PUBLIC; a default ACL can add grantees but cannot remove that
-- built-in grant. Verified on PostgreSQL 17.12: with the stored default ACL
-- reduced to {service_role=X}, a freshly created function still gets
-- proacl = {=X, postgres=X, service_role=X}. The statement below is therefore
-- kept only to strip an explicit PUBLIC entry if one is ever present, and the
-- real mitigation is a convention:
--
--   every migration that creates a function in `public` must include
--   `revoke execute on function public.f(...) from public;`
--   followed by the explicit GRANT for the roles that may call it.
--
-- SECURITY DEFINER functions additionally keep `set search_path = ''` and their
-- own authorization check (auth.uid() / private.is_admin()). See
-- docs/database.md §2.5 "Function default privileges" for the checklist.
alter default privileges for role postgres in schema public
  revoke execute on functions from PUBLIC;

-- Self-check: no anon/authenticated/PUBLIC entry may remain in the public
-- defaults owned by postgres, and service_role must still be there.
do $$
declare
  v_leak text;
  v_service_role boolean;
begin
  -- Note: this proves that no *explicit* anon/authenticated/PUBLIC entry is
  -- left in the stored default ACL. It cannot prove anything about the
  -- built-in PUBLIC EXECUTE on functions, which PostgreSQL re-applies at
  -- CREATE FUNCTION time regardless of the default ACL (see above).
  select string_agg(
           format('%s/%s -> %s',
                  d.defaclobjtype,
                  owner.rolname,
                  coalesce(grantee.rolname, 'PUBLIC')),
           ', ' order by d.defaclobjtype)
    into v_leak
  from pg_default_acl d
  join pg_roles owner on owner.oid = d.defaclrole
  join pg_namespace n on n.oid = d.defaclnamespace
  cross join lateral aclexplode(d.defaclacl) a
  left join pg_roles grantee on grantee.oid = a.grantee
  where n.nspname = 'public'
    and owner.rolname = 'postgres'
    and (a.grantee = 0 or grantee.rolname in ('anon', 'authenticated'));

  if v_leak is not null then
    raise exception 'default privileges still leak in schema public: %', v_leak;
  end if;

  select exists (
    select 1
    from pg_default_acl d
    join pg_roles owner on owner.oid = d.defaclrole
    join pg_namespace n on n.oid = d.defaclnamespace
    cross join lateral aclexplode(d.defaclacl) a
    join pg_roles grantee on grantee.oid = a.grantee
    where n.nspname = 'public'
      and owner.rolname = 'postgres'
      and d.defaclobjtype = 'r'
      and grantee.rolname = 'service_role'
  ) into v_service_role;

  if not v_service_role then
    raise exception 'service_role lost its default table privileges';
  end if;
end;
$$;

commit;

-- =============================================================================
-- Rollback (restores the pre-migration, more permissive behaviour):
--   alter default privileges for role postgres in schema public
--     grant all on tables to anon, authenticated;
--   alter default privileges for role postgres in schema public
--     grant all on sequences to anon, authenticated;
--   alter default privileges for role postgres in schema public
--     grant all on functions to anon, authenticated;
--   alter default privileges for role postgres in schema public
--     grant execute on functions to PUBLIC;
-- Rolling this back does not change any existing object, only future ones.
-- =============================================================================
