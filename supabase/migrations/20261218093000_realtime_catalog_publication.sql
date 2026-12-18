-- =============================================================================
-- ROSA Store V2 — publish the two catalog tables the storefront actually uses
-- =============================================================================
-- NOT APPLIED. Prepared for review; safe to apply independently.
--
-- Live state (verified 2026-12-18): the `supabase_realtime` publication
-- contains only `public.orders` and `public.order_items`. The storefront
-- subscribes to `products`, `product_variants`, `product_images`,
-- `product_translations` and `brands`, so every catalog subscription currently
-- receives zero events and the "prices and stock update instantly" behaviour
-- never happened.
--
-- Scope: only `products` (activation / price-bearing metadata / rating) and
-- `product_variants` (price, discount, stock) are published. Those are the
-- tables whose changes must reach an open storefront page. Images, brands and
-- translations change rarely and are re-read on navigation, so they stay out
-- of the publication to keep WAL and Realtime fan-out small.
--
-- The matching frontend change (src/lib/catalog-db.ts) subscribes to exactly
-- these two tables and debounces the refetch.
--
-- Pending set (4 of 5) — apply in this order:
--   1. 20261218090000_order_stock_idempotency.sql
--   2. 20261218091000_least_privilege_grants.sql
--   3. 20261218092000_profile_role_guard.sql
--   4. 20261218093000_realtime_catalog_publication.sql  (this file)
--   5. 20261218094000_default_privileges.sql
-- =============================================================================

begin;

do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'products'
  ) then
    alter publication supabase_realtime add table public.products;
  end if;

  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime'
      and schemaname = 'public'
      and tablename = 'product_variants'
  ) then
    alter publication supabase_realtime add table public.product_variants;
  end if;
end;
$$;

-- Self-check.
do $$
begin
  if not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'products'
  ) or not exists (
    select 1 from pg_publication_tables
    where pubname = 'supabase_realtime' and schemaname = 'public' and tablename = 'product_variants'
  ) then
    raise exception 'catalog tables were not added to supabase_realtime';
  end if;
end;
$$;

commit;

-- =============================================================================
-- Rollback:
--   alter publication supabase_realtime drop table public.product_variants;
--   alter publication supabase_realtime drop table public.products;
-- =============================================================================
