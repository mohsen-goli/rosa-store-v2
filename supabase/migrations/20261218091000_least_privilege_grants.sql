-- =============================================================================
-- ROSA Store V2 — least-privilege grants for anon / authenticated
-- =============================================================================
-- NOT APPLIED. Prepared for review; apply together with
-- 20261218090000_order_stock_idempotency.sql and the frontend deploy.
--
-- Live findings this fixes (verified 2026-12-18):
--   * Every table in schema public inherited `anon=arwdDxtm` and
--     `authenticated=arwdDxtm` from the database default ACL, including
--     TRUNCATE / REFERENCES / TRIGGER / MAINTAIN.
--   * `anon` therefore held table-level UPDATE — which covers every column,
--     including `profiles.role` — plus DELETE on the catalog, profiles and orders. RLS policies currently
--     block those writes, but the grants are an unnecessary second line of
--     defence that is missing.
--   * `anon` held SELECT on orders, order_items and profiles, which no policy
--     ever exposes.
--
-- What is granted afterwards (nothing else):
--   anon            SELECT  products, product_variants, product_images,
--                           product_translations, brands, market_settings,
--                           articles, article_translations, product_reviews
--                   INSERT  newsletter_subscribers, site_feedback
--   authenticated   SELECT  same as anon, plus profiles, orders, order_items,
--                           wishlists, site_feedback
--                   INSERT  newsletter_subscribers, site_feedback,
--                           product_reviews, wishlists,
--                           products, product_variants, product_images,
--                           product_translations           (admin policies)
--                   UPDATE  profiles(full_name, phone, country, default_market),
--                           product_reviews, site_feedback,
--                           products, product_variants, product_images,
--                           product_translations           (admin policies)
--                   DELETE  wishlists,
--                           products, product_variants, product_images,
--                           product_translations           (admin policies)
--                   (wishlists also gets UPDATE: required to plan the
--                    storefront's upsert; no UPDATE policy exists, so it stays
--                    fail-closed)
--
-- Why the admin grants stay: the ROSA Admin app (mohsen-goli/rosa-admin)
-- writes products, translations, variants and images with the signed-in
-- admin's JWT (publishable key), not a service key. Its writes are gated by
-- the existing `rosa_admin_manage_*` policies, so the table privileges must
-- remain. Orders, profiles and feedback writes are *not* granted; they go
-- through the SECURITY DEFINER RPCs.
--
-- Column-level grants are untouched by a table-level REVOKE, so
-- `profiles(full_name, phone, country, default_market)` keeps working.
-- There are no sequences, views or materialized views in schema public
-- (checked live), so no sequence grants are required.
--
-- Pending set (2 of 5) — apply in this order:
--   1. 20261218090000_order_stock_idempotency.sql
--   2. 20261218091000_least_privilege_grants.sql  (this file)
--   3. 20261218092000_profile_role_guard.sql
--   4. 20261218093000_realtime_catalog_publication.sql
--   5. 20261218094000_default_privileges.sql
-- =============================================================================

begin;

-- 1. Drop the inherited blanket grants -------------------------------------
revoke all on all tables in schema public from anon, authenticated;

-- 2. Public catalog + content reads ----------------------------------------
grant select on
  public.products,
  public.product_variants,
  public.product_images,
  public.product_translations,
  public.brands,
  public.market_settings,
  public.articles,
  public.article_translations,
  public.product_reviews
to anon, authenticated;

-- 3. Anonymous write surfaces (policy-checked) -----------------------------
grant insert on
  public.newsletter_subscribers,
  public.site_feedback
to anon, authenticated;

-- 4. Signed-in customer surfaces -------------------------------------------
grant select on
  public.profiles,
  public.orders,
  public.order_items,
  public.wishlists,
  public.site_feedback          -- admin triage list in ROSA Admin; never anon
to authenticated;

-- UPDATE is required by the storefront's `wishlists.upsert(...)` call:
-- PostgreSQL refuses to plan `INSERT ... ON CONFLICT DO UPDATE` without the
-- UPDATE privilege. There is no UPDATE policy on wishlists, so the conflict
-- path still fails closed (as it does today, where the error is ignored).
grant insert, update, delete on public.wishlists to authenticated;

-- Profile editing: column-level only, exactly as before. `role` is
-- deliberately absent and additionally protected by a trigger (next migration).
grant update (full_name, phone, country, default_market)
  on public.profiles to authenticated;

grant insert on public.product_reviews to authenticated;
grant update on public.product_reviews to authenticated;  -- admin moderation policy

grant update on public.site_feedback to authenticated;     -- admin triage policy

-- 5. Admin catalog management (existing policy: private admin only) --------
grant insert, update, delete on
  public.products,
  public.product_variants,
  public.product_images,
  public.product_translations
to authenticated;

-- 6. Functions --------------------------------------------------------------
revoke all on function public.create_order_secure(text, jsonb, jsonb) from public, anon;
revoke all on function public.create_order_secure(text, jsonb, jsonb, uuid) from public, anon;
grant execute on function public.create_order_secure(text, jsonb, jsonb) to authenticated, service_role;
grant execute on function public.create_order_secure(text, jsonb, jsonb, uuid) to authenticated, service_role;

revoke all on function public.admin_update_order_status(uuid, text) from public, anon;
grant execute on function public.admin_update_order_status(uuid, text) to authenticated, service_role;

revoke all on function public.handle_new_user() from public, anon, authenticated;

revoke all on function private.is_admin() from public, anon;
grant execute on function private.is_admin() to authenticated, service_role;

-- 7. Self-checks: abort the migration if the invariants do not hold --------
do $$
begin
  if has_table_privilege('anon', 'public.profiles', 'UPDATE') then
    raise exception 'anon still holds UPDATE on public.profiles';
  end if;

  if has_table_privilege('anon', 'public.profiles', 'DELETE') then
    raise exception 'anon still holds DELETE on public.profiles';
  end if;

  if has_column_privilege('authenticated', 'public.profiles', 'role', 'UPDATE') then
    raise exception 'authenticated can still update profiles.role';
  end if;

  if has_table_privilege('anon', 'public.orders', 'SELECT') then
    raise exception 'anon can still read public.orders';
  end if;

  -- Required reads must survive.
  if not has_table_privilege('anon', 'public.products', 'SELECT') then
    raise exception 'anon lost SELECT on public.products';
  end if;

  if not has_table_privilege('anon', 'public.product_variants', 'SELECT') then
    raise exception 'anon lost SELECT on public.product_variants';
  end if;

  if not has_table_privilege('anon', 'public.market_settings', 'SELECT') then
    raise exception 'anon lost SELECT on public.market_settings';
  end if;

  if not has_table_privilege('anon', 'public.newsletter_subscribers', 'INSERT') then
    raise exception 'anon lost INSERT on newsletter_subscribers';
  end if;

  if not has_table_privilege('anon', 'public.site_feedback', 'INSERT') then
    raise exception 'anon lost INSERT on site_feedback';
  end if;

  if not has_table_privilege('authenticated', 'public.orders', 'SELECT') then
    raise exception 'authenticated lost SELECT on public.orders';
  end if;

  if not has_column_privilege('authenticated', 'public.profiles', 'full_name', 'UPDATE') then
    raise exception 'authenticated lost UPDATE on profiles.full_name';
  end if;
end;
$$;

commit;

-- =============================================================================
-- Rollback: re-grant the previous blanket ACLs (not recommended) with
--   grant all on all tables in schema public to anon, authenticated;
-- The default ACL was not modified, so tables created later behave as before.
-- =============================================================================
