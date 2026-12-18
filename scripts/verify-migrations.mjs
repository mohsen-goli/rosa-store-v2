#!/usr/bin/env node
/**
 * Offline verification of the pending SQL migrations.
 *
 * Boots a throw-away PostgreSQL cluster (embedded-postgres, no network, no
 * Docker), builds a fixture that mirrors the live table/column/ACL shape, then
 * applies supabase/migrations/20261218*.sql in order and asserts the behaviour
 * they are supposed to change:
 *
 *   - stock is deducted atomically, once, including under a concurrent retry
 *   - a retried checkout returns the original order instead of a duplicate
 *   - cancelling releases stock exactly once; shipped orders cannot be
 *     cancelled; a cancelled order cannot be reopened
 *   - orders that predate the change are never restocked
 *   - anon/authenticated keep exactly the privileges the apps need
 *   - profiles.role cannot be escalated, even if a future GRANT reopens the
 *     table-level path
 *   - the catalog tables are published to supabase_realtime
 *   - re-running the backfill migration is a no-op
 *
 * Usage: npm run verify:migrations      (requires the embedded-postgres binaries)
 * The cluster is created under the OS temp dir and deleted on exit; it never
 * touches the live project.
 */
import EmbeddedPostgres from 'embedded-postgres';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import {
  discountedUnitPrice,
  irrToUsdAmount,
  marketTotals,
  toMinorUnits,
} from '../src/lib/pricing.ts';

const repoRoot = new URL('..', import.meta.url).pathname;

const MIGRATIONS = [
  'supabase/migrations/20261218090000_order_stock_idempotency.sql',
  'supabase/migrations/20261218091000_least_privilege_grants.sql',
  'supabase/migrations/20261218092000_profile_role_guard.sql',
  'supabase/migrations/20261218093000_realtime_catalog_publication.sql',
  'supabase/migrations/20261218094000_default_privileges.sql',
];

const ADMIN_ID = '11111111-1111-4111-8111-111111111111';
const CUSTOMER_ID = '22222222-2222-4222-8222-222222222222';
const VARIANT_ID = '33333333-3333-4333-8333-333333333333';
const VARIANT2_ID = '44444444-4444-4444-8444-444444444444';

const FIXTURE = `
create role anon nologin;
create role authenticated nologin;
create role service_role nologin;

create schema auth;
create schema private;
create schema storage;
create publication supabase_realtime;
create table storage.buckets (id text primary key, name text, public boolean, file_size_limit bigint, allowed_mime_types text[]);

create function auth.uid() returns uuid language sql stable
  as $$ select nullif(current_setting('test.uid', true), '')::uuid $$;

create table public.brands (id uuid primary key default gen_random_uuid(), name text not null);
create table public.products (
  id text primary key default (gen_random_uuid())::text,
  brand_id uuid references public.brands(id),
  slug text not null unique,
  category text,
  badge text,
  rating numeric not null default 0,
  is_active boolean not null default false,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table public.product_variants (
  id uuid primary key default gen_random_uuid(),
  product_id text not null references public.products(id) on delete cascade,
  sku text unique,
  option_values jsonb not null default '{}'::jsonb,
  price_irr bigint not null,
  price_usd_cents bigint,
  discount_percent numeric(5,2) not null default 0 check (discount_percent >= 0 and discount_percent <= 100),
  stock integer not null default 0 check (stock >= 0),
  is_active boolean not null default true,
  sort_order integer not null default 0,
  created_at timestamptz not null default now()
);
create table public.product_translations (id uuid primary key default gen_random_uuid(), product_id text not null, lang text not null, title text, description text, features jsonb, unique (product_id, lang));
create table public.product_images (id uuid primary key default gen_random_uuid(), product_id text not null, image_url text not null, is_primary boolean not null default false, sort_order integer not null default 0);
create table public.market_settings (market text primary key, currency text not null, shipping_fee numeric not null default 0, free_shipping_threshold numeric, is_enabled boolean not null default true);
create table public.profiles (
  id uuid primary key,
  full_name text,
  phone text,
  country text,
  default_market text,
  role text not null default 'customer' check (role in ('customer','admin')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table public.orders (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references public.profiles(id) on delete restrict,
  code text not null unique,
  market text not null,
  currency text not null,
  subtotal bigint not null default 0,
  shipping bigint not null default 0,
  total bigint not null default 0,
  customer jsonb not null,
  status text not null default 'pending' check (status in ('pending','processing','shipped','delivered','cancelled')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);
create table public.order_items (
  id uuid primary key default gen_random_uuid(),
  order_id uuid not null references public.orders(id) on delete cascade,
  product_id text references public.products(id) on delete set null,
  variant_id uuid references public.product_variants(id) on delete set null,
  product_snapshot jsonb not null default '{}'::jsonb,
  quantity integer not null,
  unit_price bigint not null,
  line_total bigint not null
);
create table public.wishlists (id uuid primary key default gen_random_uuid(), user_id uuid not null references public.profiles(id), product_id text not null);
create table public.newsletter_subscribers (id uuid primary key default gen_random_uuid(), email text not null, lang text, market text, created_at timestamptz not null default now());
create table public.site_feedback (id uuid primary key default gen_random_uuid(), name text, email text, message text, status text not null default 'new', created_at timestamptz not null default now());
create table public.product_reviews (id uuid primary key default gen_random_uuid(), product_id text not null, user_id uuid, display_name text, title text, body text, rating integer, status text not null default 'pending', created_at timestamptz not null default now());
create table public.articles (id uuid primary key default gen_random_uuid(), slug text unique);
create table public.article_translations (id uuid primary key default gen_random_uuid(), article_id uuid, lang text, title text);

create function public.handle_new_user() returns trigger language plpgsql
  as $$ begin return new; end $$;
create function private.is_admin() returns boolean language sql stable
  as $$ select exists (select 1 from public.profiles p where p.id = auth.uid() and p.role = 'admin') $$;

-- Reproduce the production state: the default ACL handed everything to
-- anon / authenticated on every public object.
grant all on all tables in schema public to anon, authenticated, service_role;
grant all on all functions in schema public to anon, authenticated, service_role;
grant all on all functions in schema private to anon, authenticated;
grant usage on schema public, private, auth to anon, authenticated, service_role;

-- Reproduce the production default ACLs: every future object in schema public
-- would be created with full privileges for anon/authenticated/service_role.
alter default privileges for role postgres in schema public
  grant all on tables to anon, authenticated, service_role;
alter default privileges for role postgres in schema public
  grant all on sequences to anon, authenticated, service_role;
alter default privileges for role postgres in schema public
  grant all on functions to anon, authenticated, service_role;

insert into public.brands (id, name) values ('55555555-5555-4555-8555-555555555555', 'ROSA');
insert into public.products (id, brand_id, slug, category, is_active) values
  ('p-test-1', '55555555-5555-4555-8555-555555555555', 'test-product', 'skincare', true);
insert into public.product_translations (product_id, lang, title, description, features) values
  ('p-test-1', 'en', 'Test product', 'desc', '[]'::jsonb);
insert into public.product_images (product_id, image_url, is_primary, sort_order) values
  ('p-test-1', 'https://example.com/a.jpg', true, 0);
insert into public.product_variants (id, product_id, sku, price_irr, price_usd_cents, stock)
  values ('${VARIANT_ID}', 'p-test-1', 'SKU-1', 1000000, 4000, 10);
insert into public.product_variants (id, product_id, sku, price_irr, price_usd_cents, stock)
  values ('${VARIANT2_ID}', 'p-test-1', 'SKU-2', 2000000, 8000, 10);
insert into public.market_settings (market, currency, shipping_fee, free_shipping_threshold, is_enabled)
  values ('iran', 'IRR', 50000, null, true), ('international', 'USD', 10, 100, true);
insert into public.profiles (id, full_name, role) values
  ('${ADMIN_ID}', 'Admin', 'admin'), ('${CUSTOMER_ID}', 'Customer', 'customer');
-- one of the 9 pre-existing orders, created before stock deduction existed
insert into public.orders (id, user_id, code, market, currency, subtotal, shipping, total, customer, status)
  values ('66666666-6666-4666-8666-666666666666', '${CUSTOMER_ID}', 'ROS-LEGACY', 'iran', 'IRR', 1000000, 0, 1000000, '{}'::jsonb, 'pending');
insert into public.order_items (order_id, product_id, variant_id, product_snapshot, quantity, unit_price, line_total)
  values ('66666666-6666-4666-8666-666666666666', 'p-test-1', '${VARIANT_ID}', '{}'::jsonb, 2, 1000000, 2000000);
`;

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
}

const pg = new EmbeddedPostgres({
  databaseDir: join(tmpdir(), 'rosa-migration-check'),
  user: 'postgres',
  password: 'postgres',
  port: 55432,
  persistent: false,
});

await pg.initialise();
await pg.start();
await pg.createDatabase('rosa');

const client = pg.getPgClient('rosa');
await client.connect();

const q = (sql, params) => client.query(sql, params);
const one = async (sql) => (await q(sql)).rows[0];

async function expectError(label, sql, expected) {
  try {
    await q(sql);
    check(label, false, 'no error raised');
  } catch (error) {
    check(label, error.message.includes(expected), error.message.split('\n')[0]);
  }
}

try {
  const version = await one('select version() as v');
  console.log(`PostgreSQL: ${version.v.split(',')[0]}`);
  await q(FIXTURE);
  console.log('fixture created\n');

  for (const file of MIGRATIONS) {
    const sql = readFileSync(join(repoRoot, file), 'utf8');
    try {
      await q(sql);
      console.log(`APPLIED ${file}`);
    } catch (error) {
      console.log(`FAILED  ${file}\n  ${error.message}`);
      process.exitCode = 1;
      throw error;
    }
  }
  console.log('');

  // --- schema ------------------------------------------------------------
  const cols = await q(`select column_name from information_schema.columns
    where table_schema='public' and table_name='orders' and column_name in ('idempotency_key','stock_released_at')`);
  check('orders gained idempotency_key + stock_released_at', cols.rows.length === 2);

  const legacy = await one(`select stock_released_at from public.orders where code='ROS-LEGACY'`);
  check('pre-existing order was backfilled as stock-released', legacy.stock_released_at !== null);

  const idx = await one(`select count(*)::int as n from pg_indexes where indexname='orders_user_idempotency_key_uidx'`);
  check('partial unique index created', idx.n === 1);

  const overloads = await q(`select pg_get_function_identity_arguments(p.oid) as args from pg_proc p
    join pg_namespace n on n.oid=p.pronamespace where n.nspname='public' and p.proname='create_order_secure' order by 1`);
  check('both create_order_secure overloads exist', overloads.rows.length === 2,
    overloads.rows.map((r) => `(${r.args})`).join(' | '));

  // --- stock deduction + idempotency ------------------------------------
  await q(`select set_config('test.uid', '${CUSTOMER_ID}', false)`);

  const cust = `'{"name":"Ali","phone":"09123456789","city":"Tehran","address":"Valiasr street 12"}'::jsonb`;
  const key1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

  const first = await one(`select public.create_order_secure('iran', ${cust},
    '[{"variantId":"${VARIANT_ID}","qty":2}]'::jsonb, '${key1}'::uuid) as code`);
  let stock = await one(`select stock from public.product_variants where id='${VARIANT_ID}'`);
  check('order deducts stock (10 -> 8)', stock.stock === 8, `stock=${stock.stock}, code=${first.code}`);

  const replay = await one(`select public.create_order_secure('iran', ${cust},
    '[{"variantId":"${VARIANT_ID}","qty":2}]'::jsonb, '${key1}'::uuid) as code`);
  stock = await one(`select stock from public.product_variants where id='${VARIANT_ID}'`);
  const count1 = await one(`select count(*)::int as n from public.orders where idempotency_key='${key1}'`);
  check('replay returns the same order code', replay.code === first.code, `${first.code} vs ${replay.code}`);
  check('replay does not deduct stock twice', stock.stock === 8, `stock=${stock.stock}`);
  check('replay does not create a second order', count1.n === 1, `orders=${count1.n}`);

  const second = await one(`select public.create_order_secure('iran', ${cust},
    '[{"variantId":"${VARIANT_ID}","qty":3}]'::jsonb, 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'::uuid) as code`);
  stock = await one(`select stock from public.product_variants where id='${VARIANT_ID}'`);
  check('a different key creates a second order and deducts again (8 -> 5)', stock.stock === 5 && second.code !== first.code);

  // legacy 3-argument client still works and still deducts
  const legacyCall = await one(`select public.create_order_secure('iran', ${cust},
    '[{"variantId":"${VARIANT2_ID}","qty":1}]'::jsonb) as code`);
  stock = await one(`select stock from public.product_variants where id='${VARIANT2_ID}'`);
  check('3-arg wrapper creates an order and deducts stock', stock.stock === 9 && !!legacyCall.code, `stock=${stock.stock}`);

  // --- concurrent duplicate submit (the real race) -----------------------
  const client2 = pg.getPgClient('rosa');
  await client2.connect();
  await client2.query(`select set_config('test.uid', '${CUSTOMER_ID}', false)`);

  // Leave exactly one unit. The first request consumes it; a concurrent retry
  // with the same key must wait, find the committed order, and return its code
  // rather than failing the stock check.
  await q(`update public.product_variants set stock=1 where id='${VARIANT2_ID}'`);

  const raceKey = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
  const raceSql = `select public.create_order_secure('iran', ${cust},
    '[{"variantId":"${VARIANT2_ID}","qty":1}]'::jsonb, '${raceKey}'::uuid) as code`;

  const [raceA, raceB] = await Promise.all([
    q(raceSql).then((r) => ({ ok: r.rows[0].code })),
    client2.query(raceSql).then((r) => ({ ok: r.rows[0].code })).catch((e) => ({ err: e.message })),
  ]);

  const raceOrders = await one(`select count(*)::int as n from public.orders where idempotency_key='${raceKey}'`);
  const raceStock = await one(`select stock from public.product_variants where id='${VARIANT2_ID}'`);
  check('concurrent duplicate submits both return the same order code',
    raceOrders.n === 1 && !!raceA.ok && raceA.ok === raceB.ok,
    `orders=${raceOrders.n} a=${raceA.ok ?? '(failed)'} b=${raceB.ok ?? raceB.err}`);
  check('concurrent duplicate submits succeed even when the first consumes the final unit',
    raceStock.stock === 0,
    `stock=${raceStock.stock}`);
  await client2.end();

  // totals are still server-calculated
  const totals = await one(`select subtotal, shipping, total, currency from public.orders where code='${first.code}'`);
  check('server-side totals unchanged (2 x 1,000,000 + 50,000 shipping)',
    Number(totals.subtotal) === 2000000 && Number(totals.shipping) === 50000 && Number(totals.total) === 2050000,
    `${totals.subtotal}/${totals.shipping}/${totals.total}`);

  const snap = await one(`select product_snapshot from public.order_items oi
    join public.orders o on o.id = oi.order_id where o.code='${first.code}'`);
  check('snapshot still carries product/brand/variant data',
    snap.product_snapshot?.productId === 'p-test-1' && snap.product_snapshot?.brand === 'ROSA' && !!snap.product_snapshot?.variantId);

  // --- cancellation / restock -------------------------------------------
  await expectError('customer without admin role cannot change status',
    `select public.admin_update_order_status('66666666-6666-4666-8666-666666666666','cancelled')`, 'Not authorized');

  await q(`select set_config('test.uid', '${ADMIN_ID}', false)`);
  const orderId = (await one(`select id from public.orders where code='${first.code}'`)).id;

  await q(`select public.admin_update_order_status('${orderId}', 'cancelled')`);
  stock = await one(`select stock from public.product_variants where id='${VARIANT_ID}'`);
  check('cancelling restores stock exactly once (5 -> 7)', stock.stock === 7, `stock=${stock.stock}`);

  const released = await one(`select stock_released_at, status from public.orders where id='${orderId}'`);
  check('cancellation stamps stock_released_at and status', released.status === 'cancelled' && released.stock_released_at !== null);

  await q(`select public.admin_update_order_status('${orderId}', 'cancelled')`);
  stock = await one(`select stock from public.product_variants where id='${VARIANT_ID}'`);
  check('cancelling again is a no-op (no double restock)', stock.stock === 7, `stock=${stock.stock}`);

  await expectError('a cancelled order cannot be reopened',
    `select public.admin_update_order_status('${orderId}', 'pending')`, 'cannot be reopened');

  // shipping blocks cancellation
  const shippedId = (await one(`select id from public.orders where code='${second.code}'`)).id;
  await q(`select public.admin_update_order_status('${shippedId}', 'shipped')`);
  await expectError('shipped orders cannot be cancelled',
    `select public.admin_update_order_status('${shippedId}', 'cancelled')`, 'can no longer be cancelled');

  // historical order: status changes, stock does not
  const before = await one(`select stock from public.product_variants where id='${VARIANT_ID}'`);
  await q(`select public.admin_update_order_status('66666666-6666-4666-8666-666666666666','cancelled')`);
  const after = await one(`select stock from public.product_variants where id='${VARIANT_ID}'`);
  check('pre-existing order is cancelled without retroactive restock',
    before.stock === after.stock && (await one(`select status from public.orders where id='66666666-6666-4666-8666-666666666666'`)).status === 'cancelled',
    `stock ${before.stock} -> ${after.stock}`);

  // --- grants ------------------------------------------------------------
  const grants = await one(`select
      has_table_privilege('anon','public.profiles','UPDATE') as anon_profiles_update,
      has_table_privilege('anon','public.profiles','DELETE') as anon_profiles_delete,
      has_table_privilege('anon','public.orders','SELECT') as anon_orders_select,
      has_table_privilege('anon','public.products','SELECT') as anon_products_select,
      has_table_privilege('anon','public.newsletter_subscribers','INSERT') as anon_newsletter,
      has_table_privilege('anon','public.site_feedback','INSERT') as anon_feedback,
      has_table_privilege('anon','public.site_feedback','SELECT') as anon_feedback_select,
      has_column_privilege('authenticated','public.profiles','role','UPDATE') as auth_role_update,
      has_column_privilege('authenticated','public.profiles','full_name','UPDATE') as auth_name_update,
      has_table_privilege('authenticated','public.orders','SELECT') as auth_orders_select,
      has_table_privilege('authenticated','public.site_feedback','SELECT') as auth_feedback_select,
      has_table_privilege('authenticated','public.product_variants','UPDATE') as auth_variant_update,
      has_table_privilege('authenticated','public.orders','INSERT') as auth_orders_insert,
      has_table_privilege('anon','public.product_reviews','SELECT') as anon_reviews_select`);
  check('anon cannot UPDATE profiles', grants.anon_profiles_update === false);
  check('anon cannot DELETE profiles', grants.anon_profiles_delete === false);
  check('anon cannot read orders', grants.anon_orders_select === false);
  check('anon can still read products', grants.anon_products_select === true);
  check('anon can still sign up to the newsletter', grants.anon_newsletter === true);
  check('anon can still submit feedback', grants.anon_feedback === true);
  check('anon cannot read feedback', grants.anon_feedback_select === false);
  check('authenticated cannot write profiles.role', grants.auth_role_update === false);
  check('authenticated can still edit own profile fields', grants.auth_name_update === true);
  check('authenticated can read orders (admin dashboard)', grants.auth_orders_select === true);
  check('authenticated can read feedback (admin triage)', grants.auth_feedback_select === true);
  check('authenticated can still manage catalog (admin dashboard)', grants.auth_variant_update === true);
  check('authenticated cannot INSERT orders directly', grants.auth_orders_insert === false);
  check('anon can still read approved reviews', grants.anon_reviews_select === true);

  // --- role guard --------------------------------------------------------
  const trig = await one(`select count(*)::int as n from pg_trigger t join pg_class c on c.oid=t.tgrelid
    where c.relname='profiles' and t.tgname='profiles_enforce_role_change' and t.tgenabled <> 'D'`);
  check('role guard trigger is installed and enabled', trig.n === 1);

  // simulate a future mistake: table-level UPDATE granted back to authenticated
  await q(`grant update on public.profiles to authenticated`);
  await q(`select set_config('request.jwt.claims', '{"role":"authenticated","sub":"${CUSTOMER_ID}"}', false)`);
  await expectError('role guard blocks self-promotion even with table UPDATE',
    `set role authenticated; update public.profiles set role='admin' where id='${CUSTOMER_ID}'`, 'Only an administrator');
  await q(`reset role`);
  await q(`select set_config('request.jwt.claims', '', false)`);

  const selfUpdate = await one(`select 1 as ok`);
  check('session restored after role test', selfUpdate.ok === 1);

  // service role may change a role
  await q(`select set_config('request.jwt.claims', '{"role":"service_role"}', false)`);
  await q(`update public.profiles set role='admin' where id='${CUSTOMER_ID}'`);
  const promoted = await one(`select role from public.profiles where id='${CUSTOMER_ID}'`);
  check('service role can still change a role', promoted.role === 'admin');
  await q(`update public.profiles set role='customer' where id='${CUSTOMER_ID}'`);
  await q(`select set_config('request.jwt.claims', '', false)`);

  // updated_at maintenance
  const beforeUpdated = await one(`select updated_at from public.profiles where id='${CUSTOMER_ID}'`);
  // now() is the transaction timestamp; without a gap the two reads can land in
  // the same millisecond and the comparison flakes.
  await q(`select pg_sleep(0.02)`);
  await q(`update public.profiles set full_name='Renamed' where id='${CUSTOMER_ID}'`);
  const afterUpdated = await one(`select updated_at from public.profiles where id='${CUSTOMER_ID}'`);
  check('profiles.updated_at is maintained by the trigger', afterUpdated.updated_at > beforeUpdated.updated_at);

  // --- realtime ----------------------------------------------------------
  const pub = await q(`select tablename from pg_publication_tables where pubname='supabase_realtime' order by 1`);
  const published = pub.rows.map((r) => r.tablename);
  check('catalog tables are published for realtime',
    published.includes('products') && published.includes('product_variants'), published.join(',') || '(none)');

  // --- financial parity: server totals vs the shared client helpers --------
  await q(`select set_config('test.uid', '${CUSTOMER_ID}', false)`);
  await q(`select set_config('request.jwt.claims', '', false)`);

  const moneyCases = [
    { label: 'IRR list price, no discount', irr: 1000000, usdCents: null, discount: 0, qty: 1, market: 'iran', currency: 'IRR' },
    { label: 'IRR 999,999 at 10%', irr: 999999, usdCents: null, discount: 10, qty: 1, market: 'iran', currency: 'IRR' },
    { label: 'IRR 1,000,001 at 33.33%', irr: 1000001, usdCents: null, discount: 33.33, qty: 3, market: 'iran', currency: 'IRR' },
    { label: 'IRR 5 at 90% (half-up trap)', irr: 5, usdCents: null, discount: 90, qty: 1, market: 'iran', currency: 'IRR' },
    { label: 'IRR 7 at 50% (x.5)', irr: 7, usdCents: null, discount: 50, qty: 2, market: 'iran', currency: 'IRR' },
    { label: 'IRR 100 at 100% (free)', irr: 100, usdCents: null, discount: 100, qty: 5, market: 'iran', currency: 'IRR' },
    { label: 'USD 40.00 at 15%', irr: 1000000, usdCents: 4000, discount: 15, qty: 1, market: 'international', currency: 'USD' },
    { label: 'USD 19.99 at 12.5%', irr: 499975, usdCents: 1999, discount: 12.5, qty: 2, market: 'international', currency: 'USD' },
    { label: 'USD NULL fallback 2,500,000 IRR at 10%', irr: 2500000, usdCents: null, discount: 10, qty: 1, market: 'international', currency: 'USD' },
    { label: 'USD NULL fallback 1,234,567 IRR', irr: 1234567, usdCents: null, discount: 0, qty: 1, market: 'international', currency: 'USD' },
  ];

  const moneyFailures = [];

  for (const testCase of moneyCases) {
    const variant = await one(`insert into public.product_variants
        (product_id, sku, price_irr, price_usd_cents, discount_percent, stock)
        values ('p-test-1', 'P-' || gen_random_uuid(), ${testCase.irr},
                ${testCase.usdCents === null ? 'null' : testCase.usdCents},
                ${testCase.discount}, 100)
        returning id`);

    await q(`select public.create_order_secure('${testCase.market}',
      '{"name":"Ali","phone":"09123456789","city":"Tehran","address":"Valiasr street 12"}'::jsonb,
      '[{"variantId":"${variant.id}","qty":${testCase.qty}}]'::jsonb, gen_random_uuid())`);

    const line = await one(`select unit_price, line_total from public.order_items where variant_id = '${variant.id}'`);

    const amount = testCase.currency === 'USD'
      ? (testCase.usdCents === null ? irrToUsdAmount(testCase.irr) : testCase.usdCents / 100)
      : testCase.irr;
    const clientUnitMinor = toMinorUnits(
      discountedUnitPrice(amount, testCase.discount, testCase.currency),
      testCase.currency,
    );

    const serverUnit = Number(line.unit_price);
    const serverLine = Number(line.line_total);

    if (clientUnitMinor !== serverUnit || clientUnitMinor * testCase.qty !== serverLine) {
      moneyFailures.push(
        `${testCase.label}: client ${clientUnitMinor}/${clientUnitMinor * testCase.qty} vs server ${serverUnit}/${serverLine}`,
      );
    }
  }

  check(
    `client and server agree on all ${moneyCases.length} price cases`,
    moneyFailures.length === 0,
    moneyFailures.join(' | '),
  );

  // free-shipping boundary must match too
  await q(`update public.market_settings set shipping_fee = 50000, free_shipping_threshold = 1000000 where market = 'iran'`);

  async function shippingFor(irr) {
    const variant = await one(`insert into public.product_variants
        (product_id, sku, price_irr, discount_percent, stock)
        values ('p-test-1', 'P-' || gen_random_uuid(), ${irr}, 0, 100) returning id`);
    await q(`select public.create_order_secure('iran',
      '{"name":"Ali","phone":"09123456789","city":"Tehran","address":"Valiasr street 12"}'::jsonb,
      '[{"variantId":"${variant.id}","qty":1}]'::jsonb, gen_random_uuid())`);
    const order = await one(`select o.shipping, o.subtotal, o.total from public.orders o
      join public.order_items oi on oi.order_id = o.id where oi.variant_id = '${variant.id}'`);
    const client = marketTotals([{ unitPrice: irr, quantity: 1 }], 'IRR', 50000, 1000000);
    return { server: Number(order.shipping), client: client.shipping, subtotal: Number(order.subtotal) };
  }

  const atThreshold = await shippingFor(1000000);
  const belowThreshold = await shippingFor(999999);
  check('free shipping applies exactly at the threshold',
    atThreshold.server === 0 && atThreshold.client === 0, `server=${atThreshold.server} client=${atThreshold.client}`);
  check('shipping is charged one rial below the threshold',
    belowThreshold.server === 50000 && belowThreshold.client === 50000,
    `server=${belowThreshold.server} client=${belowThreshold.client}`);
  await q(`update public.market_settings set free_shipping_threshold = null where market = 'iran'`);

  // --- cancellation lifecycle: concurrency, delivered, repeat -------------
  await q(`select set_config('test.uid', '${ADMIN_ID}', false)`);

  const pendingVariant = await one(`insert into public.product_variants
      (product_id, sku, price_irr, discount_percent, stock)
      values ('p-test-1', 'P-' || gen_random_uuid(), 100000, 0, 10) returning id`);
  await q(`select set_config('test.uid', '${CUSTOMER_ID}', false)`);
  const concurrentOrder = await one(`select public.create_order_secure('iran',
    '{"name":"Ali","phone":"09123456789","city":"Tehran","address":"Valiasr street 12"}'::jsonb,
    '[{"variantId":"${pendingVariant.id}","qty":2}]'::jsonb, gen_random_uuid()) as code`);
  const concurrentOrderId = (await one(`select id from public.orders where code = '${concurrentOrder.code}'`)).id;
  const stockAfterOrder = (await one(`select stock from public.product_variants where id='${pendingVariant.id}'`)).stock;

  await q(`select set_config('test.uid', '${ADMIN_ID}', false)`);
  const cancelClients = [];
  for (let i = 0; i < 2; i += 1) {
    const c = pg.getPgClient('rosa');
    await c.connect();
    await c.query(`select set_config('test.uid', '${ADMIN_ID}', false)`);
    cancelClients.push(c);
  }

  const cancelResults = await Promise.all(cancelClients.map((c) =>
    c.query(`select public.admin_update_order_status('${concurrentOrderId}', 'cancelled') as r`)
      .then(() => ({ ok: true }))
      .catch((e) => ({ err: e.message })),
  ));
  for (const c of cancelClients) await c.end();

  const stockAfterCancel = (await one(`select stock from public.product_variants where id='${pendingVariant.id}'`)).stock;
  check('two concurrent cancellations restore stock exactly once',
    stockAfterOrder === 8 && stockAfterCancel === 10,
    `order ${stockAfterOrder} -> ${stockAfterCancel}, results ${JSON.stringify(cancelResults)}`);

  // delivered orders cannot be cancelled
  const deliveredVariant = await one(`insert into public.product_variants
      (product_id, sku, price_irr, discount_percent, stock)
      values ('p-test-1', 'P-' || gen_random_uuid(), 100000, 0, 10) returning id`);
  await q(`select set_config('test.uid', '${CUSTOMER_ID}', false)`);
  const deliveredOrder = await one(`select public.create_order_secure('iran',
    '{"name":"Ali","phone":"09123456789","city":"Tehran","address":"Valiasr street 12"}'::jsonb,
    '[{"variantId":"${deliveredVariant.id}","qty":1}]'::jsonb, gen_random_uuid()) as code`);
  const deliveredId = (await one(`select id from public.orders where code = '${deliveredOrder.code}'`)).id;
  await q(`select set_config('test.uid', '${ADMIN_ID}', false)`);
  await q(`select public.admin_update_order_status('${deliveredId}', 'delivered')`);
  await expectError('delivered orders cannot be cancelled',
    `select public.admin_update_order_status('${deliveredId}', 'cancelled')`, 'can no longer be cancelled');
  const deliveredStock = (await one(`select stock from public.product_variants where id='${deliveredVariant.id}'`)).stock;
  check('a delivered order keeps its stock deducted', deliveredStock === 9, `stock=${deliveredStock}`);

  // --- default privileges for future objects ------------------------------
  await q(`create table public.zz_default_priv_probe (id integer);
           create function public.zz_default_priv_fn() returns integer language sql as 'select 1';`);

  const probe = await one(`select
      has_table_privilege('anon','public.zz_default_priv_probe','SELECT') as anon_select,
      has_table_privilege('authenticated','public.zz_default_priv_probe','INSERT') as auth_insert,
      has_table_privilege('service_role','public.zz_default_priv_probe','SELECT') as svc_select,
      has_function_privilege('anon','public.zz_default_priv_fn()','EXECUTE') as anon_exec,
      has_function_privilege('authenticated','public.zz_default_priv_fn()','EXECUTE') as auth_exec,
      has_function_privilege('service_role','public.zz_default_priv_fn()','EXECUTE') as svc_exec`);

  check('a new table gets no anon privileges', probe.anon_select === false);
  check('a new table gets no authenticated privileges', probe.auth_insert === false);
  check('a new table still grants service_role', probe.svc_select === true);
  check('a new function is executable by service_role', probe.svc_exec === true);

  // Documented PostgreSQL limitation: PUBLIC always receives EXECUTE on a new
  // function, and a default ACL cannot take it away. The assertions below pin
  // the actual behaviour so the documentation cannot silently go stale; the
  // mitigation (explicit revoke in the creating migration) is asserted next.
  check('documented limitation: a new function inherits PUBLIC EXECUTE for anon',
    probe.anon_exec === true, 'mitigation = explicit revoke execute from public');
  check('documented limitation: a new function inherits PUBLIC EXECUTE for authenticated',
    probe.auth_exec === true, 'mitigation = explicit revoke execute from public');

  await q(`drop function public.zz_default_priv_fn(); drop table public.zz_default_priv_probe;`);

  // The mitigation itself, exactly as documented for future migrations.
  await q(`create function public.zz_hardened_fn() returns integer language sql as 'select 1';
           revoke execute on function public.zz_hardened_fn() from public;
           grant execute on function public.zz_hardened_fn() to authenticated;`);
  const hardened = await one(`select
      has_function_privilege('anon','public.zz_hardened_fn()','EXECUTE') as anon_exec,
      has_function_privilege('authenticated','public.zz_hardened_fn()','EXECUTE') as auth_exec`);
  check('the documented mitigation removes anon EXECUTE from a new function',
    hardened.anon_exec === false && hardened.auth_exec === true,
    `anon=${hardened.anon_exec} authenticated=${hardened.auth_exec}`);
  await q(`drop function public.zz_hardened_fn();`);

  // --- role matrix --------------------------------------------------------
  const matrix = await one(`select
      has_table_privilege('anon','public.wishlists','INSERT') as anon_wishlist_insert,
      has_table_privilege('anon','public.orders','INSERT') as anon_order_insert,
      has_table_privilege('authenticated','public.product_reviews','INSERT') as auth_review_insert,
      has_table_privilege('authenticated','public.newsletter_subscribers','INSERT') as auth_newsletter_insert,
      has_table_privilege('service_role','public.orders','INSERT') as svc_order_insert,
      has_table_privilege('service_role','public.orders','SELECT') as svc_order_select,
      has_function_privilege('anon','public.create_order_secure(text,jsonb,jsonb)','EXECUTE') as anon_rpc_exec,
      has_function_privilege('authenticated','public.create_order_secure(text,jsonb,jsonb)','EXECUTE') as auth_rpc_exec,
      has_function_privilege('authenticated','public.admin_update_order_status(uuid,text)','EXECUTE') as auth_admin_rpc`);
  check('anon cannot insert into wishlists', matrix.anon_wishlist_insert === false);
  check('anon cannot insert orders', matrix.anon_order_insert === false);
  check('anon cannot execute the order RPC', matrix.anon_rpc_exec === false);
  check('authenticated can insert reviews', matrix.auth_review_insert === true);
  check('authenticated can subscribe to the newsletter', matrix.auth_newsletter_insert === true);
  check('authenticated can execute the order RPC', matrix.auth_rpc_exec === true);
  check('authenticated can execute the admin RPC (guarded by is_admin)', matrix.auth_admin_rpc === true);
  check('service_role keeps direct order access', matrix.svc_order_insert === true && matrix.svc_order_select === true);

  // service_role really can write an order directly (server-side automation)
  await q(`set role service_role`);
  await q(`insert into public.orders (user_id, code, market, currency, subtotal, shipping, total, customer, status)
           values ('${CUSTOMER_ID}', 'ROS-SVC-${Date.now()}', 'iran', 'IRR', 0, 0, 0, '{}'::jsonb, 'pending')`);
  await q(`reset role`);
  check('service_role can insert an order directly', true);

  // idempotent re-run safety: applying migration 1 again must not re-backfill
  const markedBefore = (await one(`select count(*)::int as n from public.orders where stock_released_at is not null`)).n;
  await q(readFileSync(MIGRATIONS[0], 'utf8').replace(/^begin;/, '').replace(/commit;\s*$/, ''));
  const markedAfter = (await one(`select count(*)::int as n from public.orders where stock_released_at is not null`)).n;
  check('re-running migration 1 does not mark live orders as released', markedBefore === markedAfter, `${markedBefore} -> ${markedAfter}`);
} catch (error) {
  console.error('\nHARNESS ERROR:', error.message);
  process.exitCode = 1;
} finally {
  const failed = results.filter((r) => !r.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length) {
    console.log('failed:', failed.map((f) => f.name).join(' | '));
    process.exitCode = 1;
  }
  await client.end();
  await pg.stop().catch(() => {});
}
