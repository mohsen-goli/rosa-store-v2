-- =============================================================================
-- ROSA Store V2 — atomic stock deduction, order idempotency, safe cancellation
-- =============================================================================
-- NOT APPLIED. This file is prepared for review and must be applied to the
-- `rosa-store-v2` project (ref rilwptahhvipusiwfjks) before the matching
-- frontend change is deployed. See docs/database.md for the runbook.
--
-- Problems addressed (verified against the live database on 2026-12-18):
--   1. public.create_order_secure() locked product_variants rows "for update"
--      but never decremented `stock`, so two concurrent orders could oversell
--      the same unit.
--   2. public.admin_update_order_status() could set status = 'cancelled' but
--      never returned the reserved stock.
--   3. The RPC had no idempotency key, so a retried checkout (network timeout,
--      double submit, second tab) created a second order.
--
-- Design notes:
--   * Two additive, nullable columns are added to public.orders:
--       - idempotency_key  : client-generated UUID, unique per user
--       - stock_released_at: set exactly once, when reserved stock is returned
--     No existing column is altered, renamed or dropped. No table is reset.
--   * Pre-existing orders (9 orders / 24 order_items at the time of writing)
--     are marked with stock_released_at = now() by the backfill below. Their
--     stock was never deducted by the old code, so they are permanently
--     excluded from the restoration path. Nothing is deducted or restored
--     retroactively.
--   * The 3-argument create_order_secure(text, jsonb, jsonb) signature is kept
--     as a thin wrapper for already-deployed clients. It delegates to the new
--     4-argument implementation with a freshly generated key (so legacy
--     clients keep working with the old, non-idempotent semantics) and still
--     gets atomic stock deduction.
--   * All stock writes happen inside the RPC transaction. Any later failure
--     (snapshot insert, constraint) rolls the deduction back automatically.
--
-- Apply order: the five pending migrations, in filename order, in ONE
-- maintenance window together with the frontend deploy (see the list above).
--
-- Pending set (1 of 5) — apply in this order:
--   1. 20261218090000_order_stock_idempotency.sql  (this file)
--   2. 20261218091000_least_privilege_grants.sql
--   3. 20261218092000_profile_role_guard.sql
--   4. 20261218093000_realtime_catalog_publication.sql
--   5. 20261218094000_default_privileges.sql
-- =============================================================================

begin;

-- ---------------------------------------------------------------------------
-- 1. Additive schema for idempotency and exactly-once stock release
-- ---------------------------------------------------------------------------

alter table public.orders
  add column if not exists idempotency_key uuid;

comment on column public.orders.idempotency_key is
  'Client-supplied retry key (UUID). Unique per user; NULL for orders created before the key existed.';

-- The backfill must run exactly once. Wrapping it in the "column does not
-- exist yet" check makes a manual re-run of this file harmless: a second run
-- would otherwise mark every live order as already released and permanently
-- disable stock restoration for them.
do $$
begin
  if not exists (
    select 1
    from information_schema.columns
    where table_schema = 'public'
      and table_name = 'orders'
      and column_name = 'stock_released_at'
  ) then
    alter table public.orders add column stock_released_at timestamptz;

    -- Historical orders were created before stock was ever deducted. Mark them
    -- so the cancellation path can never add stock that was never subtracted.
    -- Nothing is deducted or restored retroactively.
    update public.orders
       set stock_released_at = now()
     where stock_released_at is null;
  end if;
end;
$$;

comment on column public.orders.stock_released_at is
  'Moment the order was cancelled and its reserved stock was returned exactly once. Orders created before atomic stock deduction are pre-marked so their stock is never changed retroactively.';

-- One order per (user, idempotency key). Partial index keeps NULL keys out.
create unique index if not exists orders_user_idempotency_key_uidx
  on public.orders (user_id, idempotency_key)
  where idempotency_key is not null;

-- ---------------------------------------------------------------------------
-- 2. create_order_secure — 4-arg implementation (stock + idempotency)
-- ---------------------------------------------------------------------------

create or replace function public.create_order_secure(
  p_market text,
  p_customer jsonb,
  p_items jsonb,
  p_idempotency_key uuid
)
returns text
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_user_id uuid := auth.uid();
  v_currency text;
  v_minor_unit bigint;
  v_shipping_fee bigint;
  v_free_threshold bigint;
  v_subtotal bigint := 0;
  v_shipping bigint := 0;
  v_total bigint;
  v_order_id uuid;
  v_order_code text;
  v_existing_code text;
  v_item jsonb;
  v_variant_id uuid;
  v_quantity integer;
  v_product_id text;
  v_base_price bigint;
  v_unit_price bigint;
  v_line_total bigint;
  v_discount numeric;
  v_snapshot jsonb;
  v_customer jsonb;
  v_settings record;
  v_variant record;
  v_sku text;
  v_options jsonb;
  v_count integer;
  v_distinct_count integer;
  v_rows integer;
begin
  if v_user_id is null then
    raise exception 'Authentication required' using errcode = '42501';
  end if;

  -- Serialize requests for the same user/key before checking for an existing
  -- order. Without this lock, two concurrent retries can both miss the initial
  -- lookup; the second may then fail the stock check after the first deducts
  -- the final unit, instead of returning the already-created order.
  if p_idempotency_key is not null then
    perform pg_advisory_xact_lock(
      hashtextextended(v_user_id::text || ':' || p_idempotency_key::text, 0)
    );
  end if;

  -- Idempotent replay: return the original order without touching stock or
  -- creating a second row.
  if p_idempotency_key is not null then
    select o.code
      into v_existing_code
      from public.orders o
     where o.user_id = v_user_id
       and o.idempotency_key = p_idempotency_key
     limit 1;

    if v_existing_code is not null then
      return v_existing_code;
    end if;
  end if;

  if p_market not in ('iran', 'international') then
    raise exception 'Invalid market';
  end if;

  if jsonb_typeof(p_customer) is distinct from 'object' then
    raise exception 'Invalid customer information';
  end if;

  if coalesce(length(trim(p_customer->>'name')), 0) not between 1 and 120
     or coalesce(length(trim(p_customer->>'phone')), 0) not between 7 and 40
     or coalesce(length(trim(p_customer->>'city')), 0) not between 1 and 120
     or coalesce(length(trim(p_customer->>'address')), 0) not between 6 and 2000 then
    raise exception 'Please provide a valid name, phone, city and address';
  end if;

  if jsonb_typeof(p_items) is distinct from 'array' then
    raise exception 'Invalid order items';
  end if;

  select count(*), count(distinct value->>'variantId')
    into v_count, v_distinct_count
  from jsonb_array_elements(p_items);

  if v_count < 1 or v_count > 20 or v_count <> v_distinct_count then
    raise exception 'Order must contain 1 to 20 unique variants';
  end if;

  select ms.currency, ms.shipping_fee, ms.free_shipping_threshold
    into v_settings
  from public.market_settings ms
  where ms.market = p_market and ms.is_enabled = true;

  if not found then
    raise exception 'This market is currently unavailable';
  end if;

  v_currency := v_settings.currency;
  v_minor_unit := case when v_currency = 'USD' then 100 else 1 end;
  v_shipping_fee := round(v_settings.shipping_fee * v_minor_unit)::bigint;
  v_free_threshold := case
    when v_settings.free_shipping_threshold is null then null
    else round(v_settings.free_shipping_threshold * v_minor_unit)::bigint
  end;

  -- First pass: validate every selected variant, lock its row, and calculate
  -- authoritative prices from the database (never from browser-supplied prices).
  for v_item in
    select value
    from jsonb_array_elements(p_items)
    order by value->>'variantId'
  loop
    if coalesce(v_item->>'variantId', '') !~* '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
       or coalesce(v_item->>'qty', '') !~ '^[1-9][0-9]{0,2}$' then
      raise exception 'Invalid product variant or quantity';
    end if;

    v_variant_id := (v_item->>'variantId')::uuid;
    v_quantity := (v_item->>'qty')::integer;

    select
      pv.product_id,
      pv.price_irr,
      pv.price_usd_cents,
      pv.discount_percent,
      pv.stock,
      pv.is_active,
      p.is_active as product_active
    into v_variant
    from public.product_variants pv
    join public.products p on p.id = pv.product_id
    where pv.id = v_variant_id
    for update of pv;

    if not found or not v_variant.is_active or not v_variant.product_active then
      raise exception 'A product in your cart is no longer available';
    end if;

    if v_variant.stock < v_quantity then
      raise exception 'Insufficient stock for one or more products';
    end if;

    if v_currency = 'USD' then
      v_base_price := coalesce(
        v_variant.price_usd_cents,
        round(v_variant.price_irr::numeric / 25000)::bigint
      );
    else
      v_base_price := v_variant.price_irr;
    end if;

    v_unit_price := round(v_base_price * (1 - coalesce(v_variant.discount_percent, 0) / 100))::bigint;
    v_subtotal := v_subtotal + (v_unit_price * v_quantity);
  end loop;

  v_shipping := case
    when v_free_threshold is not null and v_subtotal >= v_free_threshold then 0
    else v_shipping_fee
  end;
  v_total := v_subtotal + v_shipping;

  v_customer := jsonb_build_object(
    'name', trim(p_customer->>'name'),
    'phone', trim(p_customer->>'phone'),
    'email', nullif(trim(coalesce(p_customer->>'email', '')), ''),
    'city', trim(p_customer->>'city'),
    'address', trim(p_customer->>'address'),
    'postal', nullif(trim(coalesce(p_customer->>'postal', '')), ''),
    'note', nullif(trim(coalesce(p_customer->>'note', '')), ''),
    'market', p_market,
    'currency', v_currency
  );

  v_order_code := 'ROS-' || upper(substr(md5(random()::text || clock_timestamp()::text), 1, 8));

  -- Insert the order before touching stock. If a concurrent request already
  -- used this idempotency key, the unique index raises 23505 here — before any
  -- stock change — and we return the winning order instead.
  begin
    insert into public.orders (
      user_id, code, market, currency, subtotal, shipping, total, customer, status, idempotency_key
    )
    values (
      v_user_id, v_order_code, p_market, v_currency,
      v_subtotal, v_shipping, v_total, v_customer, 'pending', p_idempotency_key
    )
    returning id into v_order_id;
  exception
    when unique_violation then
      if p_idempotency_key is not null then
        select o.code
          into v_existing_code
          from public.orders o
         where o.user_id = v_user_id
           and o.idempotency_key = p_idempotency_key
         limit 1;

        if v_existing_code is not null then
          return v_existing_code;
        end if;
      end if;

      -- A different unique constraint (e.g. order-code collision): surface it.
      raise;
  end;

  -- Second pass: deduct stock atomically. Rows are already locked above, so
  -- this UPDATE is the single authoritative stock mutation. Any failure below
  -- aborts the transaction and rolls the order insert back with it.
  for v_item in
    select value
    from jsonb_array_elements(p_items)
    order by value->>'variantId'
  loop
    v_variant_id := (v_item->>'variantId')::uuid;
    v_quantity := (v_item->>'qty')::integer;

    update public.product_variants pv
       set stock = pv.stock - v_quantity
     where pv.id = v_variant_id
       and pv.stock >= v_quantity;

    get diagnostics v_rows = row_count;

    if v_rows <> 1 then
      raise exception 'Insufficient stock for one or more products';
    end if;
  end loop;

  -- Third pass: create immutable snapshots using current database catalog data.
  for v_item in
    select value
    from jsonb_array_elements(p_items)
    order by value->>'variantId'
  loop
    v_variant_id := (v_item->>'variantId')::uuid;
    v_quantity := (v_item->>'qty')::integer;

    select
      pv.product_id,
      case when v_currency = 'USD'
        then coalesce(pv.price_usd_cents, round(pv.price_irr::numeric / 25000)::bigint)
        else pv.price_irr
      end,
      pv.discount_percent,
      pv.sku,
      pv.option_values
    into v_product_id, v_base_price, v_discount, v_sku, v_options
    from public.product_variants pv
    where pv.id = v_variant_id;

    v_unit_price := round(v_base_price * (1 - coalesce(v_discount, 0) / 100))::bigint;
    v_line_total := v_unit_price * v_quantity;

    select jsonb_build_object(
      'productId', p.id,
      'title', coalesce((
        select jsonb_object_agg(
          pt.lang,
          jsonb_build_object(
            'title', pt.title,
            'description', coalesce(pt.description, ''),
            'features', coalesce(pt.features, '[]'::jsonb)
          )
        )
        from public.product_translations pt
        where pt.product_id = p.id
      ), '{}'::jsonb),
      'brand', coalesce(b.name, ''),
      'category', p.category,
      'images', coalesce((
        select jsonb_agg(pi.image_url order by pi.is_primary desc, pi.sort_order)
        from public.product_images pi
        where pi.product_id = p.id
      ), '[]'::jsonb),
      'variantId', pv.id,
      'variant', jsonb_build_object(
        'id', pv.id,
        'sku', pv.sku,
        'optionValues', pv.option_values
      )
    )
    into v_snapshot
    from public.products p
    join public.product_variants pv on pv.product_id = p.id and pv.id = v_variant_id
    left join public.brands b on b.id = p.brand_id
    where p.id = v_product_id;

    insert into public.order_items (
      order_id, product_id, variant_id, product_snapshot,
      quantity, unit_price, line_total
    )
    values (
      v_order_id, v_product_id, v_variant_id, v_snapshot,
      v_quantity, v_unit_price, v_line_total
    );
  end loop;

  return v_order_code;
end;
$function$;

comment on function public.create_order_secure(text, jsonb, jsonb, uuid) is
  'Creates an order server-authoritatively, deducts stock atomically and de-duplicates retries by per-user idempotency key.';

-- ---------------------------------------------------------------------------
-- 3. Backward-compatible 3-argument wrapper
-- ---------------------------------------------------------------------------
-- Already-deployed storefront builds call this signature. It delegates to the
-- 4-argument implementation with a fresh key, so those clients get atomic stock
-- deduction but keep the historical non-idempotent behaviour. Remove this
-- wrapper once the 4-argument frontend has been live for one release cycle.

create or replace function public.create_order_secure(
  p_market text,
  p_customer jsonb,
  p_items jsonb
)
returns text
language plpgsql
security definer
set search_path = ''
as $function$
begin
  return public.create_order_secure(p_market, p_customer, p_items, gen_random_uuid());
end;
$function$;

comment on function public.create_order_secure(text, jsonb, jsonb) is
  'Deprecated compatibility wrapper. Prefer the 4-argument overload with p_idempotency_key.';

-- ---------------------------------------------------------------------------
-- 4. admin_update_order_status — cancel restores stock exactly once
-- ---------------------------------------------------------------------------

create or replace function public.admin_update_order_status(
  p_order_id uuid,
  p_status text
)
returns void
language plpgsql
security definer
set search_path = ''
as $function$
declare
  v_current text;
  v_stock_released_at timestamptz;
begin
  if not private.is_admin() then
    raise exception 'Not authorized' using errcode = '42501';
  end if;

  if p_status not in ('pending', 'processing', 'shipped', 'delivered', 'cancelled') then
    raise exception 'Invalid order status';
  end if;

  -- Lock the order so concurrent status changes are serialized. This is what
  -- makes stock restoration exactly-once, not the client.
  select o.status, o.stock_released_at
    into v_current, v_stock_released_at
    from public.orders o
   where o.id = p_order_id
   for update;

  if v_current is null then
    raise exception 'Order not found';
  end if;

  if v_current = p_status then
    return;
  end if;

  if p_status <> 'cancelled' then
    if v_current = 'cancelled' then
      raise exception 'A cancelled order cannot be reopened; create a new order instead';
    end if;

    update public.orders
       set status = p_status,
           updated_at = now()
     where id = p_order_id;

    return;
  end if;

  -- Cancellation path.
  if v_current not in ('pending', 'processing') then
    raise exception 'Order can no longer be cancelled from status %', v_current;
  end if;

  update public.orders
     set status = 'cancelled',
         updated_at = now(),
         stock_released_at = coalesce(stock_released_at, now())
   where id = p_order_id;

  -- Return the reserved units. Pre-existing orders were pre-marked by the
  -- backfill above (stock_released_at is not null) and are deliberately skipped
  -- so historical stock is never changed. order_items whose variant was deleted
  -- carry variant_id = NULL and are skipped automatically.
  if v_stock_released_at is null then
    update public.product_variants pv
       set stock = pv.stock + oi.quantity
      from public.order_items oi
     where oi.order_id = p_order_id
       and oi.variant_id = pv.id;
  end if;
end;
$function$;

comment on function public.admin_update_order_status(uuid, text) is
  'Admin-only status transition. Cancelling a pending/processing order releases its reserved stock exactly once.';

-- ---------------------------------------------------------------------------
-- 5. Execution privileges (least privilege, re-stated for the new overload)
-- ---------------------------------------------------------------------------

revoke all on function public.create_order_secure(text, jsonb, jsonb) from public;
revoke all on function public.create_order_secure(text, jsonb, jsonb, uuid) from public;
revoke all on function public.create_order_secure(text, jsonb, jsonb) from anon;
revoke all on function public.create_order_secure(text, jsonb, jsonb, uuid) from anon;
grant execute on function public.create_order_secure(text, jsonb, jsonb) to authenticated, service_role;
grant execute on function public.create_order_secure(text, jsonb, jsonb, uuid) to authenticated, service_role;

revoke all on function public.admin_update_order_status(uuid, text) from public, anon;
grant execute on function public.admin_update_order_status(uuid, text) to authenticated, service_role;

commit;

-- =============================================================================
-- Rollback (manual, only if the release must be reverted):
--   1. create or replace the previous 3-argument create_order_secure body from
--      git history of 20261120152333_create_secure_order_rpc.sql
--      (note: the applied SQL used the v_minor_unit variant).
--   2. drop function public.create_order_secure(text, jsonb, jsonb, uuid);
--   3. create or replace admin_update_order_status without the release block.
--   4. Column drops are NOT recommended: idempotency_key and stock_released_at
--      are nullable and inert if the code is rolled back.
-- No stock is re-deducted by a rollback. Existing order data is untouched.
-- =============================================================================
