# Database reference & migration runbook

Status: **2026-12-18**. Everything below was verified against the live project
`rosa-store-v2` (`rilwptahhvipusiwfjks`, PostgreSQL 17.12, `ap-southeast-2`)
using read-only queries. **No migration in this repository has been applied to
production by this work.** No grant, table, row or setting was changed.

---

## 1. Where the truth lives

| Source | Status |
| --- | --- |
| Live database `rilwptahhvipusiwfjks` | **Source of truth.** |
| `supabase_migrations.schema_migrations` (remote ledger) | Authoritative record of what was applied. |
| `supabase/migrations/*.sql` | Local mirror. Version stamps now match the remote ledger (see §4); content of already-applied files is historical. |
| `SUPABASE_SCHEMA.sql` | **Outdated v1 draft — do not use.** Kept only as a tombstone. |

A fresh database built from `supabase/migrations/` alone would **not** match
production: the catalog, i18n, market and admin tables were created out of band.
Never run `supabase db reset`, and never replay the folder against a project
that holds customer data.

---

## 2. Live inventory (verified)

### 2.1 Objects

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

`public.is_admin()` **does not exist** live (it was created by
`20261120153133` and dropped again by `20261120153718`); the live helper is
`private.is_admin()`.

**Triggers** — one non-internal trigger: `on_auth_user_created` on `auth.users`.
No stock trigger, no `products.rating` sync from reviews, no `updated_at`
maintenance (that changes with `20261218092000` for `profiles` only).

**Realtime** — `supabase_realtime` publishes **only** `public.orders` and
`public.order_items`. The storefront's catalog subscriptions received no events.

**Storage** — buckets `ban` (public), `banner` (**private**), `banners`,
`editorial`, `products`, `rosa-images`: all 5 MB, `image/jpeg, image/png,
image/webp`, admin-gated writes.

### 2.2 Privileges today (before `20261218091000`)

The database default ACL (`pg_default_acl`) gave `anon` and `authenticated`
`arwdDxtm` on every table in `public`, so:

* `anon` held table `UPDATE`/`DELETE` on `profiles` — which covers every column,
  including `role` — plus `DELETE` on the catalog, and `SELECT` on
  `orders`/`order_items`. Only RLS policies stood in the way.
* `authenticated` held `INSERT`/`UPDATE`/`DELETE` on everything; its column-level
  `UPDATE` on `profiles` is narrowed to exactly `full_name`, `phone`, `country`,
  `default_market`. **`role` is not writable, and that column privilege is the
  only thing preventing self-promotion to admin** — hence the trigger in
  `20261218092000`.

### 2.3 Target privilege matrix (after `20261218091000`)

`y` = granted, `·` = revoked. RLS still decides *rows*; this is only the
privilege layer beneath it. `service_role` is untouched throughout.

| Table | anon | authenticated | service_role |
| --- | --- | --- | --- |
| `products`, `product_variants`, `product_images`, `product_translations`, `brands`, `market_settings`, `articles`, `article_translations` | `SELECT` | `SELECT` + `INSERT/UPDATE/DELETE` (admin policies) | full |
| `product_reviews` | `SELECT` | `SELECT`, `INSERT`, `UPDATE` (admin moderation) | full |
| `newsletter_subscribers` | `INSERT` | `INSERT` | full |
| `site_feedback` | `INSERT` | `SELECT`, `INSERT`, `UPDATE` (admin triage) | full |
| `wishlists` | — | `SELECT`, `INSERT`, `UPDATE`, `DELETE`\* | full |
| `orders`, `order_items` | — | `SELECT` (admin/customer policies) | full |
| `profiles` | — | `SELECT`, `UPDATE(full_name, phone, country, default_market)` | full |

\* `UPDATE` is required only because the storefront uses `upsert()`, which
PostgreSQL refuses to plan without it. There is no `UPDATE` policy on
`wishlists`, so the conflict path fails closed exactly as it does today.

The catalog writes stay with `authenticated` because `rosa-admin` writes
`products`, `product_translations`, `product_variants` and `product_images`
directly with the signed-in admin's JWT. Orders, profiles and feedback writes go
through the SECURITY DEFINER RPCs instead.

### 2.4 Default privileges (future objects) — `20261218094000`

`pg_default_acl` on the live project, verified 2026-12-18:

| Schema | Owner | Object | Default ACL |
| --- | --- | --- | --- |
| `public` | `postgres` | tables | `{postgres=arwdDxtm, anon=arwdDxtm, authenticated=arwdDxtm, service_role=arwdDxtm}` |
| `public` | `postgres` | functions | `{postgres=X, anon=X, authenticated=X, service_role=X}` |
| `public` | `postgres` | sequences | `{postgres=rwU, anon=rwU, authenticated=rwU, service_role=rwU}` |
| `public` | `supabase_admin` | tables, functions, sequences | same, granted by `supabase_admin` |
| `storage` | `postgres` | tables, functions, sequences | same, for the Storage schema |

So revoking privileges on the 15 existing tables would have decayed with the
very next migration. `20261218094000` removes the `anon`/`authenticated` grants
from the defaults owned by `postgres` in `public` and keeps `service_role`.
New objects are therefore **fail-closed**: a future table needs an explicit
`GRANT` in the migration that creates it.

Two residual gaps, both documented rather than silently ignored:

1. **`supabase_admin` defaults.** `postgres` is not a superuser and is not a
   member of `supabase_admin` (`pg_has_role('postgres','supabase_admin','MEMBER')
   = false`), so a migration cannot change them. Objects created in `public` by
   `supabase_admin` are rare (the CLI, the SQL editor and the table editor all
   create as `postgres`). Verification query:

   ```sql
   select r.rolname as owner, d.defaclobjtype, d.defaclacl::text
   from pg_default_acl d
   join pg_roles r on r.oid = d.defaclrole
   join pg_namespace n on n.oid = d.defaclnamespace
   where n.nspname = 'public' and r.rolname = 'supabase_admin';
   ```

   If a `public` object ever needs to be created by `supabase_admin`, the same
   `ALTER DEFAULT PRIVILEGES FOR ROLE supabase_admin` statements must be run
   through a `supabase_admin` session.

2. **`storage` schema.** Its defaults keep `arwdDxtm` for `anon`/`authenticated`.
   Storage objects are governed by RLS on `storage.objects` and by the Storage
   API; touching those defaults is a Supabase-internal concern and is out of
   scope here.

### 2.5 Function default privileges (a PostgreSQL limitation)

A new function is **always** granted `EXECUTE` to `PUBLIC`, and no default ACL
can take that away. Verified on PostgreSQL 17.12: with the stored default ACL
reduced to `{service_role=X}`, a freshly created function still has
`proacl = {=X, postgres=X, service_role=X}`.

Consequence: **every migration that creates a function in `public` must
explicitly lock it down**, otherwise anonymous visitors can call it:

```sql
create function public.my_rpc(...) ... ;
revoke execute on function public.my_rpc(...) from public;
grant execute on function public.my_rpc(...) to authenticated;   -- or service_role only
```

`SECURITY DEFINER` functions additionally keep `set search_path = ''` and their
own authorization check (`auth.uid()` / `private.is_admin()`), which is what
protects the two existing RPCs. `scripts/verify-migrations.mjs` asserts both the
limitation and the mitigation, so the documentation cannot silently go stale.

### 2.6 Roles

| Role | Superuser | BYPASSRLS | Notes |
| --- | --- | --- | --- |
| `postgres` | no | yes | Owns the `public` objects; member of `anon`, `authenticated`, `service_role` (with admin option); **not** a member of `supabase_admin`. |
| `supabase_admin` | yes | yes | Platform role. |
| `service_role` | no | yes | Server-side key only; keeps full default grants. |
| `anon`, `authenticated` | no | no | PostgREST request roles. |
| `authenticator` | no | no | Login role that can `SET ROLE` to `anon`/`authenticated`/`service_role`. |

---

## 3. Order lifecycle contract

### 3.1 Today (deployed)

1. `Checkout` calls `create_order_secure`; the RPC locks the variant rows,
   re-prices server-side, inserts `orders` + `order_items`.
2. **Stock never changes.** Concurrent checkouts can oversell the same unit.
3. A retried submit creates a **second order**.
4. Cancelling in ROSA Admin changes `status` only; stock is unchanged.

### 3.2 After `20261218090000_order_stock_idempotency.sql`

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
* `p_idempotency_key` is a client UUID, unique per `(user_id, key)`. Unlimited
  retries, one order.
* Cancelling from `pending` or `processing` sets `status='cancelled'`, stamps
  `orders.stock_released_at` and adds the quantities back **exactly once**.
  Cancelling from `shipped`/`delivered` is rejected; a cancelled order cannot be
  reopened.
* The 9 orders that existed before the migration are pre-marked with
  `stock_released_at = now()` in the same migration, so **their stock can never
  be touched**. Their status can still be set to `cancelled`; it just does not
  restock.
* Legacy 3-argument clients keep working through a wrapper that forwards to the
  new implementation, so already-deployed builds also get atomic stock
  deduction (but not retry de-duplication).

---

## 4. Migration reconciliation runbook

### 4.1 Three different things, often confused

| Action | What it does | Executes SQL? | Touches production? |
| --- | --- | --- | --- |
| **Create / reconstruct a local file** | Adds `supabase/migrations/<version>_<name>.sql` so the repo mirrors a version that was applied remotely. | No. | No. |
| **Rename a local file** | Changes the version stamp so it matches the ledger row. | No. | No. |
| **`supabase migration repair --status applied <version>`** | Writes a row into `supabase_migrations.schema_migrations`, nothing else. | **No.** | Writes one ledger row. |
| ~~`supabase db push`~~ | Applies local files whose version is absent from the ledger. | **Yes.** | **Never run against production.** |

Reconstructing a file and repairing the ledger are complementary: the file makes
the repo readable, the repair stops the CLI from ever trying to run it again.
Neither replays history.

### 4.2 The rule for reconstructing a file

**Never hand-transcribe applied SQL.** Export it from the ledger so the bytes
match:

```sql
-- run in the dashboard SQL editor (read-only)
select statements[1]
from supabase_migrations.schema_migrations
where version = '<version>';
```

Copy the single cell verbatim into
`supabase/migrations/<version>_<name>.sql` (no header, no reformatting), then
verify with the md5 in §4.4.

### 4.3 Current state (verified 2026-12-18)

| Remote version | Remote name | Local file | Relationship |
| --- | --- | --- | --- |
| `20261120135447` | `harden_function_execute_permissions` | `20261120135447_harden_function_execute_permissions.sql` | **identical bytes** (md5 matches) |
| `20261120141731` | `public_read_approved_product_reviews` | `20261120141731_public_read_approved_product_reviews.sql` | same effect, local file keeps explanatory comments |
| `20261120152333` | `create_secure_order_rpc` | `20261120152333_create_secure_order_rpc.sql` | same effect, **older revision** of the function body |
| `20261120152401` | `restrict_order_writes_to_secure_rpc` | `20261120152401_restrict_order_writes_to_secure_rpc.sql` | same effect; local file also revokes `anon` |
| `20261120153133` | `harden_admin_functions_and_storage` | **missing** | applied remotely, no local file |
| `20261120153718` | `harden_admin_helper_and_newsletter_rls` | `20261120153718_harden_admin_helper_and_newsletter_rls.sql` | same effect, local file keeps comments |
| `20261120153858` | `revoke_direct_profile_inserts` | `20261120153858_revoke_direct_profile_inserts.sql` | same effect, local file has a comment line |

Renaming is **done**: the three files that used to be stamped
`20261120000000`, `20261120150000` and `20261120152400` now carry the recorded
versions. Local version stamps therefore match the remote ledger exactly for the
seven applied migrations, and the CLI will never consider them pending.

Local files with **no remote row** (applied out of band, objects already exist):

| Local version | Action |
| --- | --- |
| `20261118000000_product_reviews` | `migration repair --status applied 20261118000000` |
| `20261118010000_allow_multiple_product_reviews` | `migration repair --status applied 20261118010000` |
| `20261118020000_site_feedback` | `migration repair --status applied 20261118020000` |

### 4.4 Content-equivalence check (md5 of the recorded statement)

```sql
select version, name, md5(statements[1]) as stmt_md5, length(statements[1]) bytes
from supabase_migrations.schema_migrations order by version;
```

| Version | `stmt_md5` |
| --- | --- |
| `20261120135447` | `ded616c49d771af97ee981cdcd35ed8d` |
| `20261120141731` | `b8c35866a005bff173775d0e5be0fe67` |
| `20261120152333` | `b591ea4aadf90fb7e7f26c3ca605349d` |
| `20261120152401` | `6aa9c305d8ba4718338a4a6e77170f1a` |
| `20261120153133` | `eae034d8c1954c1299a130181dc97c50` |
| `20261120153718` | `89a932cf4f8ff3f1706349ee126255ab` |
| `20261120153858` | `cf92312303a11a83c6fd966af6022627` |

Only `20261120135447` matches byte-for-byte locally today. For the others the
difference is comment text — **not** semantics — with one exception worth
knowing: the deployed `create_secure_order_rpc` body is a later revision of the
local file (identical behaviour, `v_minor_unit` refactor). Because these files
are never replayed, the drift is documentation debt, not a functional risk. If
you want byte parity, replace each file with the exported statement from §4.2
and re-check the md5.

### 4.5 The one missing file

`20261120153133_harden_admin_functions_and_storage` exists only remotely. It is
**not** hand-written here on purpose. To add it:

1. Run the §4.2 query for `version = '20261120153133'`.
2. Save the cell verbatim as
   `supabase/migrations/20261120153133_harden_admin_functions_and_storage.sql`.
3. Confirm `md5` matches `eae034d8c1954c1299a130181dc97c50`.
4. Do **not** run it. It is already applied; no `repair` is needed because the
   ledger row already exists.

Until then nothing breaks: `supabase db push` only considers *local* files whose
version is missing remotely, and a remote-only version is invisible to it.

### 4.6 Procedure, in order

```bash
supabase link --project-ref rilwptahhvipusiwfjks     # no DDL, just links

# 1. record the three out-of-band migrations (writes ledger rows only)
supabase migration repair --status applied 20261118000000
supabase migration repair --status applied 20261118010000
supabase migration repair --status applied 20261118020000

# 2. prove nothing is pending; this must list ONLY the review-pending 20261218*
supabase migration list

# 3. if (and only if) a dry run is wanted for the pending files:
supabase db push --dry-run

# 4. STOP. Do not run `supabase db push` against production.
#    The 20261218* files are applied through the reviewed release procedure in §8.
```

Rollback of a repair (if a version was recorded by mistake):

```sql
delete from supabase_migrations.schema_migrations where version = '<version>';
```

That deletes a ledger row only — it does not undo any DDL.

---

## 5. Pending migrations in this branch

All five are **not applied**. They are additive and reversible.

| File | What it does | Risk |
| --- | --- | --- |
| `20261218090000_order_stock_idempotency.sql` | Adds `orders.idempotency_key` + `orders.stock_released_at` (nullable), backfills the 9 historical orders once, partial unique index, 4-arg `create_order_secure` (stock + replay), 3-arg wrapper, `admin_update_order_status` with one-shot restock. | Medium. Changes write behaviour. Transaction + self-check; no destructive DDL. |
| `20261218091000_least_privilege_grants.sql` | Removes the blanket `anon`/`authenticated` ACLs and re-grants only what the policies and the admin dashboard need. Asserts its own invariants. | Low–medium. A wrong grant breaks a page; the migration aborts instead. |
| `20261218092000_profile_role_guard.sql` | `BEFORE UPDATE` trigger rejecting any `role` change except by `service_role`; maintains `profiles.updated_at`. | Low. |
| `20261218093000_realtime_catalog_publication.sql` | Publishes `products` and `product_variants`. | Low. Slightly more WAL/Realtime traffic. |
| `20261218094000_default_privileges.sql` | Stops future objects in `public` from inheriting `anon`/`authenticated` grants. | Low. Affects only objects created later. |

### 5.1 Offline verification

```bash
npm run verify            # 177 assertions, no network, no production access
npm run verify:unit       # 113 pure checks: money maths, attempt persistence, RPC rollout
npm run verify:migrations # 64 checks against a throw-away PostgreSQL 17.12
```

`verify:migrations` boots an embedded PostgreSQL 17.12 cluster in a temp
directory, builds a fixture that mirrors the live table/column/ACL shape
(including the leaky default ACLs), applies the five migrations and exercises:

* stock deduction, replay, the concurrent duplicate-submit race
* exactly-once restock, repeated cancel, concurrent cancel, shipped/delivered
  rejection, historical-order protection
* the full privilege matrix for anon / authenticated / admin / service_role
* new tables and functions not inheriting excessive grants
* client-vs-server parity on 10 price cases plus the free-shipping boundary

Last run on this branch: **113/113 + 64/64 = 177/177 passing.** The harness caught
two real defects before review: `orders.idempotency_key` declared `text` against
a `uuid` parameter, and the assumption that a default ACL can remove PostgreSQL's
built-in `PUBLIC` EXECUTE on functions (it cannot — see §2.5).

### 5.2 Apply order

1. Review + approve.
2. Backup/PITR verification (§8.1).
3. Apply `20261218090000` → `091000` → `092000` → `093000` → `094000`, in that
   order, in one window. Each file is a single transaction ending with a
   self-check `DO` block that aborts it if an invariant fails.
4. Deploy the storefront build from this branch. Order is not critical: old
   clients hit the 3-arg wrapper, and the new client **fails closed** if the
   4-arg overload is still missing (see §7.1) instead of silently dropping
   duplicate protection.

### 5.3 What must be re-checked in ROSA Admin

`admin_update_order_status` keeps its signature, so `rosa-admin` needs no code
change, but two behaviours are now enforced server-side and the dashboard shows
the raw error text:

* cancelling a `shipped`/`delivered` order is rejected;
* reopening a `cancelled` order is rejected.

Both are deliberate. "Cancel after shipping" needs a returns/refund flow, not a
status toggle.

### 5.4 Live-schema compatibility re-check (2026-12-18, read-only)

Every object the five migrations name was re-read from the production project
(`rilwptahhvipusiwfjks`) before this hand-off. Nothing was written.

| Checked | Live value | Used by |
| --- | --- | --- |
| `orders` columns | `id, user_id, code, market, currency, subtotal, shipping, total, customer, status, created_at, updated_at` — **no** `idempotency_key`, **no** `stock_released_at` | `20261218090000` adds both (nullable, additive) |
| `orders_status_check` | `pending, processing, shipped, delivered, cancelled` | cancellation rules |
| `public.orders` row count | 9 | the one-time backfill of `stock_released_at` |
| `order_items` columns | `order_id, product_id, variant_id, quantity, unit_price, line_total, product_snapshot` | snapshot insert inside the RPC |
| `product_variants` columns | `price_irr, price_usd_cents, discount_percent, stock, is_active, sort_order` | price + stock deduction |
| `profiles` columns | `full_name, phone, country, default_market, role, updated_at` | column grant + role trigger |
| `market_settings` | `shipping_fee`, `free_shipping_threshold` (both 0/NULL today) | totals parity |
| `create_order_secure` | `(p_market text, p_customer jsonb, p_items jsonb) returns text`, `security definer` | replaced by 4-arg + 3-arg wrapper, same signature and return type |
| `admin_update_order_status` | `(p_order_id uuid, p_status text) returns void`, `security definer` | redefined with the same signature |
| `private.is_admin()` | exists | `20261218091000` revokes/grant execute on it |
| All 15 `public` tables | `article_translations, articles, brands, market_settings, newsletter_subscribers, order_items, orders, product_images, product_reviews, product_translations, product_variants, products, profiles, site_feedback, wishlists` | the grant list in `20261218091000` names exactly these |
| `supabase_realtime` | exists, currently publishes `public.orders` + `public.order_items` | `20261218093000` adds `products`, `product_variants` |
| ROSA Admin catalog writes | policies `rosa_admin_manage_products` / `_variants` / `_images` / `_translations` (`ALL` to `authenticated`) | `20261218091000` keeps `INSERT, UPDATE, DELETE` on those four tables |

Two consequences worth stating plainly:

* `20261218091000` must run **after** `20261218090000`, because it revokes and
  grants on `create_order_secure(text, jsonb, jsonb, uuid)`, which the first
  migration creates. Applied out of order it aborts — by design, not silently.
* The ROSA Admin dashboard keeps writing the catalog with the signed-in
  admin's JWT: the `rosa_admin_manage_*` policies are unchanged and the grants
  they need are preserved. Nothing in the admin app needs a code change.

---

## 6. Financial correctness

### 6.1 The full price path

```
product_variants.price_irr / price_usd_cents / discount_percent
        │
        ├── storefront read (src/lib/catalog-db.ts → mapVariant)
        │     amount = price_usd_cents / 100
        │              or round(price_irr / 25 000) / 100      (NULL fallback)
        │     discountPercent = discount_percent
        │
        ├── display (src/lib/pricing.ts → discountedUnitPrice)
        │     minor = round(amount × MINOR_UNITS[currency])
        │     unit  = round(minor × (10 000 − round(discount×100)) / 10 000) / minor_unit
        │
        └── checkout (create_order_secure, server-authoritative)
              base      = price_usd_cents or round(price_irr / 25 000)   -- minor units
              unit      = round(base × (1 − discount/100))               -- minor units
              line      = unit × qty
              subtotal  = Σ line
              shipping  = 0 if subtotal ≥ free_threshold else shipping_fee  (× minor unit)
              total     = subtotal + shipping
                        │
                        └── frozen into order_items.unit_price / line_total
                            and order_items.product_snapshot (title, brand, image, sku,
                            option values, per-language copy)
```

### 6.2 The rounding rule

`round(numeric)` in PostgreSQL rounds half **away from zero**. `Math.round`
rounds half **up**. For the non-negative amounts here they agree — but only if
the arithmetic stays on integers, which is why the client applies discounts in
**basis points**:

* naive `5 * (1 - 0.9)` → `0.49999999999999994` → JavaScript rounds to `0`,
  while the database rounds `0.5` to `1`;
* `Math.round((5 * (10_000 - 9_000)) / 10_000)` → `1`, matching the database.

Before this branch, `Cart`, `Checkout`, `Shop` and `CatalogProductCard` applied
`amount * (1 - discountPercent / 100)` with **no rounding at all**, so a 33.33%
discount displayed `666700.6667` while the order was charged `666701`. All five
call sites (`Cart`, `Checkout`, `Shop`, `CatalogProductCard`, `ProductDetail`)
now use the shared helper, and `ProductDetail`'s private rounding logic is gone.

### 6.3 The IRR→USD fallback

The server's `25000` divisor yields **cents**, so one cent = 25,000 rial and one
dollar = 2,500,000 rial. `src/lib/pricing.ts` now states this explicitly as
`IRR_PER_CENT = 25_000` and `IRR_PER_USD = 2_500_000`, and `catalog-db.ts` uses
`irrToUsdAmount()` instead of the magic `2_500_000` literal. The fallback is only
used when `price_usd_cents IS NULL`; it rounds to the nearest cent exactly like
the RPC.

The rate is duplicated in two places (SQL literal `25000`, TypeScript constant).
There is no `fx` column in `market_settings` and inventing one is a schema
change, so instead the coupling is asserted by
`verify:migrations` case *"USD NULL fallback"*: if either side moves, the test
fails. If the rate ever needs to be operator-editable, add
`market_settings.fx_irr_per_usd` in a reviewed migration and read it in both
places — that is the only durable fix.

### 6.4 Tests

| Area | Where |
| --- | --- |
| Rounding edge cases (5 @ 90%, 7 @ 50%, 0.01%, 100%, NaN/negative guards) | `npm run verify:unit` |
| IRR→USD fallback, minor-unit round trips | `npm run verify:unit` |
| Client helper vs the value the RPC actually stored, 10 cases incl. NULL fallback and quantity multiplication | `npm run verify:migrations` |
| Free-shipping boundary (exactly at threshold, one rial below) | both |

---

## 7. Cart and idempotency-key lifecycle

**One cart.** `src/CartContext.tsx` (`rosa:v2:cart`, market-scoped, stock-bounded)
is the only cart. `src/store.ts` used to keep a second cart (`rosa:cart`) that
was reachable only from the unused `ProductCard` component; `ProductCard`,
`ProductSection` and `FlashDeals` were dead code and are removed, and the store
now holds only catalog snapshot, wishlist, auth, order history and toasts. The
header badge and every add-to-cart button already read the v2 cart.

**One key per checkout attempt.** `src/lib/checkout-key.ts` derives the
signature and mints keys; `src/lib/checkout-attempt.ts` owns the lifecycle and
persists it.

```
signature = "<market>@<sorted variantId:qty pairs>"
           │
           ├── unchanged  → reuse the stored key  (retry: one order)
           └── changed    → generate a new UUID   (new purchase)

localStorage  rosa:v2:checkout-attempt
              { version: 1, attempts: { "<userId>::<signature>": { key, userId, createdAt } } }
```

* Quantity change, item added/removed, market change → new slot, new key.
* Re-ordering the same items → **same** key (normalised by sorting).
* Correcting the delivery address → same key, so a retry after a validation
  failure still resolves to the same attempt.
* The key lives in `localStorage`, not in a React ref, so it survives a reload,
  a second tab and a browser closed mid-request. Two tabs racing for the same
  slot end up on one key: the first write wins and the second tab re-reads and
  adopts it.
* A **confirmed** order clears the slot, so buying the same cart twice is two
  orders. A **failed or ambiguous** response keeps it, so the retry reuses the
  key instead of ordering twice.
* Slots are per signed-in account; they expire after 24 h and at most five are
  kept. Corrupt payloads, quota errors and a blocked `localStorage` never break
  checkout — they degrade to in-memory (single-tab) persistence.
* The server enforces it independently: a partial unique index on
  `(user_id, idempotency_key)` plus a replay lookup, so a lost response or a
  double click cannot create a second order even if the client misbehaves.

### 7.1 Rollout: what happens before `20261218090000` is applied

`src/lib/order-rpc.ts` (`planOrderRpcFailure`) is the single decision point, and
it is fail-closed:

| Situation | Behaviour |
| --- | --- |
| 4-arg overload present | Normal call with `p_idempotency_key`. |
| `PGRST202` / "could not find the function" on the first call | Wait 750 ms and retry once — this is usually a stale PostgREST schema cache, not a missing migration. |
| Still missing on the retry | Throw `order_rpc_outdated`; the checkout page shows "order service is being updated". No order is placed. |
| `VITE_ALLOW_LEGACY_ORDER_RPC=true` and still missing | Call the 3-arg overload once and log loudly that duplicate protection is off. Only for a supervised rollout. |
| Caller has no idempotency key | Throw `idempotency_required`. This gate is evaluated **before** the response is inspected, so it fires even when the call apparently succeeded. `DbOrderInput.idempotencyKey` is a required field, so it only affects untyped callers — and with the opt-in a successful keyless response is accepted, never replayed through the 3-arg overload. |

There is no silent degradation: a build either has idempotency or it tells the
customer to retry. The 3-arg overload is unreachable without
`VITE_ALLOW_LEGACY_ORDER_RPC=true`; `verify:unit` proves it exhaustively by
sweeping every (key, retries, error) combination without the flag and asserting
the legacy action never appears.

---

## 8. Release safety

### 8.1 Before deploying

1. **Confirm backups/PITR.** In the Supabase dashboard → Database → Backups:
   record the latest physical backup timestamp and whether PITR is enabled
   (paid add-on). PITR is the only thing that can undo a bad migration *within*
   the window; without it the recovery point is the last daily backup.
2. **Capture a pre-flight snapshot** (read-only, keep the output):

   ```sql
   select 'orders' t, count(*) from public.orders
   union all select 'order_items', count(*) from public.order_items
   union all select 'products', count(*) from public.products
   union all select 'product_variants', count(*) from public.product_variants
   union all select 'profiles', count(*) from public.profiles
   union all select 'wishlists', count(*) from public.wishlists;

   select sum(stock) as total_stock, count(*) as variants from public.product_variants;
   select id, stock from public.product_variants order by id;   -- store this
   ```

3. **Export the schema** for a diff after the fact:

   ```bash
   supabase db dump --schema public --data-only=false -f /tmp/schema-before.sql
   ```

4. Confirm no storefront deploy is mid-flight and no admin is editing orders.

### 8.2 Deploy sequence

| # | Step | Gate |
| --- | --- | --- |
| 1 | `npm run verify` locally | 177/177 |
| 2 | Apply `20261218090000` | self-check passes; `orders.stock_released_at` non-null on exactly the 9 historical orders |
| 3 | Apply `20261218091000` | self-check passes (aborts otherwise) |
| 4 | Apply `20261218092000` | trigger present, enabled |
| 5 | Apply `20261218093000` | `pg_publication_tables` shows 4 tables |
| 6 | Apply `20261218094000` | self-check passes |
| 7 | Run §9 verification queries | all as documented |
| 8 | Deploy the storefront build | `createOrder` sends `p_idempotency_key`; without the overload it fails with `order_rpc_outdated` rather than ordering twice |
| 9 | Place one real test order, then cancel it in the admin | stock −q then +q, exactly once |
| 10 | Watch PostgREST logs for `permission denied` | none from storefront or admin |

Steps 2–6 are one window: a partially applied set leaves stock deduction on but
the guard rails off. If any self-check aborts, stop — the transaction rolled
itself back and nothing changed.

### 8.3 Rollback matrix

| Change | Safe rollback | Notes |
| --- | --- | --- |
| `20261218093000` realtime | `alter publication supabase_realtime drop table ...` | Instantly reversible, no data impact. |
| `20261218094000` defaults | re-`GRANT ALL` the defaults | Only affects future objects. |
| `20261218092000` role guard | `drop trigger` + `drop function` | Column privileges remain the primary guard. |
| `20261218091000` grants | re-grant the blanket ACLs | Reopens the escalation surface. |
| `20261218090000` RPC body | restore the 3-arg definition from `20261120152333` | See §8.4 — do **not** drop the new columns. |

### 8.4 What cannot be safely rolled back after real orders exist

These are the irreversible boundaries. Everything else is reversible.

1. **`orders.idempotency_key` and `orders.stock_released_at` must never be
   dropped or reset.** Once new orders exist, `stock_released_at = NULL` is the
   only record that their stock is still reserved. Dropping the column loses
   that, and re-applying `20261218090000` would backfill **every** order as
   already-released (its backfill is guarded by column existence, so a re-run
   after a drop would treat all live orders as historical and permanently
   disable restocking).
2. **Re-applying the backfill after new orders exist** is destructive for the
   same reason. The guard is "column absent"; it is not a date filter. Treat
   `20261218090000` as one-shot.
3. **Rolling back the stock deduction** (restoring the old RPC) after orders
   have been placed leaves `stock` already decremented with no code that
   decrements it. Stock then drifts upward relative to sales and must be
   reconciled by hand — the orders remain correct, the inventory does not.
4. **Cancellations processed under the new function cannot be "uncancelled"** by
   rolling back: `stock_released_at` stays set, the old function never restocks,
   and re-cancelling will not double-restock. That is the safe direction, but it
   means rollback does not undo restocks.
5. **A deleted `idempotency_key` index** cannot recreate the de-duplication that
   already happened; it only stops future protection.

If a rollback is ever needed **after** real orders: roll back the code
(`create_order_secure` body, admin RPC) but leave both columns and the index in
place.

---

## 9. Post-deploy verification

```sql
-- 1. schema
select column_name, data_type from information_schema.columns
where table_schema='public' and table_name='orders'
  and column_name in ('idempotency_key','stock_released_at');

-- 2. exactly one historical marker per pre-existing order (9 at the time of writing)
select count(*) filter (where stock_released_at is not null) as marked, count(*) as total
from public.orders;

-- 3. no duplicate keys
select user_id, idempotency_key, count(*)
from public.orders where idempotency_key is not null
group by 1,2 having count(*) > 1;              -- must be empty

-- 4. grants
select has_table_privilege('anon','public.profiles','UPDATE')  as anon_profiles_update,   -- false
       has_table_privilege('anon','public.orders','SELECT')    as anon_orders_select,     -- false
       has_table_privilege('anon','public.products','SELECT')  as anon_products_select,   -- true
       has_column_privilege('authenticated','public.profiles','role','UPDATE') as auth_role, -- false
       has_column_privilege('authenticated','public.profiles','full_name','UPDATE') as auth_name, -- true
       has_table_privilege('authenticated','public.orders','SELECT') as auth_orders,      -- true
       has_table_privilege('authenticated','public.products','INSERT') as auth_products;  -- true (admin)

-- 5. default privileges for future objects
select r.rolname as owner, d.defaclobjtype, d.defaclacl::text
from pg_default_acl d
join pg_roles r on r.oid=d.defaclrole
join pg_namespace n on n.oid=d.defaclnamespace
where n.nspname='public' order by 1,2;
-- expected for owner postgres: only service_role entries for r/S/f

-- 6. role guard
select tgname, tgenabled from pg_trigger
where tgrelid='public.profiles'::regclass and not tgisinternal;   -- profiles_enforce_role_change, O

-- 7. realtime
select tablename from pg_publication_tables
where pubname='supabase_realtime' order by 1;   -- order_items, orders, product_variants, products

-- 8. stock sanity: total stock must equal the pre-flight snapshot minus open orders
select sum(stock) from public.product_variants;
```

A "no duplicate key" query returning rows, a grant column that disagrees with the
comments above, or a `pg_default_acl` row mentioning `anon`/`authenticated`
means the migration did not do what this document says — stop and investigate.

---

## 10. Known gaps not addressed here

* No `updated_at` triggers on `orders`, `products`, `product_variants` — the admin
  app writes them explicitly.
* No trigger keeps `products.rating` in sync with `product_reviews`.
* `product_reviews` has no `UNIQUE(product_id, user_id)` (multiple reviews per
  user is the live behaviour).
* Duplicate unique indexes on `lower(newsletter_subscribers.email)`.
* No `database.types.ts`; `src/types` can drift (`discount_percent` is
  `numeric(5,2)` live).
* `framer-motion` is still a dependency with no importers left.
* The FX rate is duplicated between SQL and TypeScript (§6.3).
* `storage` schema defaults and `supabase_admin` defaults (§2.4).
* No tests run in CI — `npm run verify` is manual.
