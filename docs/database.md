# Database reference & migration runbook

Status: **2026-12-18**. Everything below was verified against the live project
`rosa-store-v2` (`rilwptahhvipusiwfjks`, PostgreSQL 17.12, `ap-southeast-2`)
using read-only queries. No migration in this repository has been applied to
production by this work.

---

## 1. Where the truth lives

| Source | Status |
| --- | --- |
| Live database `rilwptahhvipusiwfjks` | **Source of truth.** |
| `supabase/migrations/*.sql` | Partially applied history; not a faithful record (see §4). |
| `SUPABASE_SCHEMA.sql` | **Outdated v1 draft — do not use.** Kept only as a tombstone. |

A fresh database built from `supabase/migrations/` alone would **not** match
production: the catalog, i18n, market and admin tables were created out of band.
Never run `supabase db reset` or replay the migration folder against a project
that holds customer data.

---

## 2. Live inventory (verified)

**Tables** — 15 in `public`, RLS enabled on all of them, none `FORCE ROW LEVEL
SECURITY`, no views or materialized views, no sequences (all keys are UUIDs with
`gen_random_uuid()` defaults):

`article_translations`, `articles`, `brands`, `market_settings`,
`newsletter_subscribers`, `order_items`, `orders`, `product_images`,
`product_reviews`, `product_translations`, `product_variants`, `products`,
`profiles`, `site_feedback`, `wishlists`.

**Data at the time of writing** — 21 products, 21 variants (all active), 1 admin
profile, 2 customer profiles, 9 orders, 24 order items, 0 fractional
`discount_percent` values.

**Functions**

| Function | Security | Notes |
| --- | --- | --- |
| `public.create_order_secure(p_market text, p_customer jsonb, p_items jsonb)` | `DEFINER`, `search_path=''` | Validates + locks variants, computes prices, writes order & snapshots. **Does not deduct stock. No idempotency key.** |
| `public.admin_update_order_status(p_order_id uuid, p_status text)` | `DEFINER`, `search_path=''` | Admin-gated via `private.is_admin()`. Sets any status including `cancelled`. **Does not restore stock.** |
| `private.is_admin()` | `INVOKER`, `search_path=''` | Reads the caller's `profiles.role`. No `EXECUTE` for `anon`/`PUBLIC`. |
| `public.handle_new_user()` | trigger on `auth.users` | Creates the `profiles` row on sign-up. |

`public.is_admin()` **does not exist** live, although repo migration
`20261120153133` creates it; the live helper is `private.is_admin()`.

**Triggers** — exactly one non-internal trigger in the whole database:
`on_auth_user_created` on `auth.users`. There is no stock trigger, no
`products.rating` sync from reviews, and no `updated_at` maintenance.

**Realtime** — `supabase_realtime` publishes **only** `public.orders` and
`public.order_items`. The storefront's catalog subscriptions received no events.

**Storage** — buckets `ban` (public), `banner` (**private**), `banners`,
`editorial`, `products`, `rosa-images`: all 5 MB, `image/jpeg, image/png,
image/webp`, admin-gated writes.

**Grants (before the pending migration)** — the database default ACL gave
`anon` and `authenticated` `arwdDxtm` on every `public` table. `anon` therefore
held table `UPDATE`/`DELETE` on `profiles` (and the whole catalog) plus
`SELECT` on `orders`/`order_items`, all blocked only by RLS. `authenticated`
holds column-level `UPDATE` on exactly `profiles(full_name, phone, country,
default_market)` — `role` is not writable, and that is the *only* thing
preventing self-promotion to admin.

---

## 3. Order lifecycle contract

### Today (deployed)

1. `Checkout` calls `create_order_secure`; the RPC locks the variant rows,
   re-prices server-side, inserts `orders` + `order_items`.
2. **Stock never changes.** Concurrent checkouts can oversell the same unit.
3. A retried submit creates a **second order**.
4. Cancelling in ROSA Admin changes `status` only; stock is unchanged.

### After `20261218090000_order_stock_idempotency.sql`

```
Checkout ──p_idempotency_key──▶ create_order_secure(4 args)
                                  │
                                  ├─ replay? ─────────▶ return existing order code
                                  ├─ validate market/customer/items
                                  ├─ lock + price variants (FOR UPDATE OF pv)
                                  ├─ insert order (unique index on user+key)
                                  ├─ deduct stock atomically  ◀── single writer
                                  └─ insert immutable snapshots
```

* Stock is decremented inside the same transaction as the order insert; any
  later error rolls both back.
* `p_idempotency_key` is a client UUID, unique per `(user_id, key)`. The number
  of concurrent/duplicate retries is unbounded, but only one order can win.
* Cancelling from `pending` or `processing` sets `status='cancelled'`,
  stamps `orders.stock_released_at` and adds the quantities back **exactly
  once**. Cancelling from `shipped`/`delivered` is rejected; a cancelled order
  cannot be reopened.
* The 9 orders that existed before the migration are pre-marked with
  `stock_released_at = now()` in the same migration, so **their stock can never
  be touched**. Their status can still be changed to `cancelled`, it just does
  not restock. This is intentional and matches the "no retroactive adjustment"
  rule.
* Legacy 3-argument clients keep working: the old signature is kept as a
  wrapper that forwards to the new implementation, so already-deployed
  storefront builds also get atomic stock deduction (but not retry
  de-duplication).

---

## 4. Migration drift register

Live `supabase_migrations.schema_migrations` has **7** rows:

| Live version | Name | In repo? |
| --- | --- | --- |
| `20261120135447` | `harden_function_execute_permissions` | named `20261120000000` in repo |
| `20261120141731` | `public_read_approved_product_reviews` | named `20261120150000` in repo |
| `20261120152333` | `create_secure_order_rpc` | yes (older revision) |
| `20261120152401` | `restrict_order_writes_to_secure_rpc` | named `20261120152400` in repo |
| `20261120153133` | `harden_admin_functions_and_storage` | **missing from repo** |
| `20261120153718` | `harden_admin_helper_and_newsletter_rls` | yes |
| `20261120153858` | `revoke_direct_profile_inserts` | yes |

Repo-only migrations that were applied out of band (no ledger row):
`20261118000000_product_reviews`, `20261118010000_allow_multiple_product_reviews`,
`20261118020000_site_feedback`.

Unrecorded manual DDL includes: `profiles.role/country/default_market/updated_at`
and their checks, the four `profiles` column grants, `market_settings`,
`brands`, `articles`, `article_translations`, and the storage policies.

Other confirmed differences between repo SQL and live:

* Live `products` uses `id text`, `slug` (unique), `category`, `badge`,
  `rating`, `is_active` (default **false**). The repo file uses `uuid`, `active`,
  `title_fa/en/ar`, `price`, `stock`, `images` — none of which exist live.
* Live `wishlists.product_id` is `text`; the repo file declares `uuid`.
* Live `discount_percent` is `numeric(5,2)`, not an integer.
* Live `order_items.product_id` is nullable with `ON DELETE SET NULL`.
* Live `20261120153133` drops the order `INSERT` policies and sets storage
  bucket limits; neither is in the repo.
* Duplicate unique indexes on `lower(newsletter_subscribers.email)`.

**Reconciliation policy** (do not try to force the ledger to match):

1. Treat live as authoritative; never rename a recorded version.
2. For each repo file whose version is not in the ledger but whose effect is
   already present live (the three `20261118*` files), mark it as historical in
   its header instead of re-running it.
3. Capture the missing live-only migration `20261120153133` as a new file with
   `supabase migration repair --status applied 20261120153133`, so the ledger and
   the repo agree going forward.
4. Never replay the folder. New changes ship as new timestamped files, forward
   only.

---

## 5. Pending migrations in this branch

All four are **not applied**. They are written to be additive and reversible.

| File | What it does | Risk |
| --- | --- | --- |
| `20261218090000_order_stock_idempotency.sql` | Adds `orders.idempotency_key` + `orders.stock_released_at` (nullable), backfills the 9 historical orders once, adds a partial unique index, replaces `create_order_secure` with a 4-arg implementation (stock deduction + replay), keeps the 3-arg wrapper, rewrite of `admin_update_order_status` with one-shot restock. | Medium. Changes write behaviour. Self-checked transaction; no destructive DDL. |
| `20261218091000_least_privilege_grants.sql` | Removes the blanket `anon`/`authenticated` ACLs and re-grants only what the live policies and the admin dashboard need. Asserts its own invariants. | Low–medium. Wrong grant = broken page, and it aborts the transaction on failure. |
| `20261218092000_profile_role_guard.sql` | `BEFORE UPDATE` trigger on `profiles` that rejects any `role` change unless the caller is `service_role` (JWT) or a direct superuser session; also maintains `profiles.updated_at`. | Low. |
| `20261218093000_realtime_catalog_publication.sql` | Adds `products` and `product_variants` to `supabase_realtime`. | Low. Slightly more WAL/Realtime traffic. |

### Offline verification (do this before touching production)

```bash
npm run verify:migrations
```

Boots a disposable PostgreSQL **17.12** cluster (same major as production) in a
temp directory — no Docker, no network, the live project is never contacted —
builds a fixture that mirrors the live table/column/ACL shape, applies the four
migrations in order and asserts 42 behaviours, including two genuinely
concurrent connections racing the same idempotency key.

Last run on this branch: **42/42 passing**, `PostgreSQL 17.12`. It caught one
real defect before review: `orders.idempotency_key` was declared `text` while
the RPC parameter is `uuid`, which failed with `operator does not exist:
text = uuid` on the first call. The column is now `uuid`.

### Apply order

1. Review + approve.
2. Take a logical backup / confirm PITR is on.
3. Apply `20261218090000` → `20261218091000` → `20261218092000` →
   `20261218093000`, in that order, in one window. Each file ends with a
   self-check `DO` block that aborts the transaction if an invariant fails.
4. Deploy the storefront build from this branch (it sends `p_idempotency_key`).
   The order of 3 and 4 is not critical: old clients hit the 3-arg wrapper, and
   the new client falls back to the 3-arg call if the overload is missing.
5. Smoke-test (see §6).

### What must be re-checked in ROSA Admin

`admin_update_order_status` keeps its signature, so `rosa-admin` needs no code
change, but two behaviours are now enforced server-side and the dashboard shows
the raw error message:

* cancelling a `shipped`/`delivered` order is rejected;
* reopening a `cancelled` order is rejected.

Both are deliberate. If the business wants "cancel after shipping", it needs a
return/refund flow, not a status toggle.

---

## 6. Verification after deploy

```sql
-- stock actually moves, and duplicates cannot double-spend
select id, stock from public.product_variants where id = '<variant>';

-- one order per key
select user_id, idempotency_key, count(*)
from public.orders
where idempotency_key is not null
group by 1, 2 having count(*) > 1;          -- must return 0 rows

-- historical orders untouched by the restock path
select count(*) filter (where stock_released_at is not null) as marked,
       count(*) as total
from public.orders;                          -- marked = 9 + every new order

-- grants
select has_table_privilege('anon', 'public.profiles', 'UPDATE');   -- false
select has_column_privilege('authenticated', 'public.profiles', 'role', 'UPDATE'); -- false

-- realtime
select tablename from pg_publication_tables
where pubname = 'supabase_realtime' order by 1; -- orders, order_items, product_variants, products
```

Functional smoke test: place an order and watch `product_variants.stock`
decrease by the ordered quantity; submit the same payload twice from one tab
(use the browser devtools "no network" toggle on the first response) and confirm
a single order; cancel a `pending` order in the admin dashboard and confirm the
stock returns exactly once, then confirm cancelling again is a no-op.

---

## 7. Known gaps not addressed here

* No `updated_at` triggers on `orders`, `products`, `product_variants` — the
  admin app writes them explicitly.
* No trigger keeps `products.rating` in sync with `product_reviews`; the
  dashboard rating is whatever was last written.
* `product_reviews` has no `UNIQUE(product_id, user_id)`; the repo migration that
  allows multiple reviews per user is the live behaviour.
* Duplicate unique indexes on `lower(newsletter_subscribers.email)` — harmless,
  one can be dropped after review.
* No `database.types.ts`; types in `src/types` are hand-written and can drift
  from the schema (`discount_percent` is `numeric(5,2)` live).
* Column-level `profiles` update grants are the primary defence for `role`; the
  new trigger is the second one.
