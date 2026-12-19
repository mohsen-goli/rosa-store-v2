# ROSA Beauty — Frontend

[![CI](https://github.com/mohsen-goli/rosa-store-v2/actions/workflows/ci.yml/badge.svg)](https://github.com/mohsen-goli/rosa-store-v2/actions/workflows/ci.yml)
[![Tests](https://img.shields.io/badge/tests-19%20passed-brightgreen?logo=jest&logoColor=white)](./src)
[![Vitest](https://img.shields.io/badge/Vitest-3-%236E9F18?logo=vitest&logoColor=white)](https://vitest.dev/)
[![Vercel](https://img.shields.io/badge/Deployed_on-Vercel-000000?logo=vercel&logoColor=white)](https://vercel.com)

Luxury-minimal beauty storefront. React + TypeScript + Vite + Tailwind +
Supabase. Fully multilingual (fa / en / ar, RTL/LTR), with a real cart,
wishlist, checkout and account flow. Global UI state is managed with
**Zustand**; the test suite (**Vitest + React Testing Library**) runs in
CI on every push.

---

## Running locally

```bash
npm install
cp .env.example .env.local   # fill in your Supabase values
npm run dev
```

If `.env.local` is missing, the storefront runs on a local demo catalog
(`src/data.ts`) with `localStorage` persistence — every button still works,
but nothing is written to a database.

### Checks

```bash
npm run build          # tsc -b + sitemap + vite build
npm run lint           # eslint
npm test               # vitest + React Testing Library (19 tests)
npm run verify         # 177 offline assertions (see below)
```

`npm run verify` is the safety net for the money path and the pending
migrations. It needs no network and never touches Supabase:

* `npm run verify:unit` — 113 pure checks on the shared money helpers
  (`src/lib/pricing.ts`), the persisted checkout attempt
  (`src/lib/checkout-attempt.ts`) and the idempotency rollout policy
  (`src/lib/order-rpc.ts`).
* `npm run verify:migrations` — boots a throw-away PostgreSQL 17.12, applies
  every `supabase/migrations/20261218*` file and asserts 64 behaviours: stock
  deduction, retry de-duplication under a real race, exactly-once restock,
  cancellation rules, the anon/authenticated/admin/service_role privilege
  matrix, and client-vs-server price parity.

Read [`docs/database.md`](./docs/database.md) before touching the database.

---

## Connecting to Supabase (goes dynamic)

1. **Create a project** on <https://supabase.com> (or reuse your existing
   ROSA project).
2. **Schema and migrations** — the live project is the source of truth, not a
   single SQL file. Read [`docs/database.md`](./docs/database.md) for the
   verified inventory and the migration runbook, then apply changes from
   [`supabase/migrations/`](./supabase/migrations/README.md) in filename order.
   [`SUPABASE_SCHEMA.sql`](./SUPABASE_SCHEMA.sql) is an outdated v1 draft kept
   only as a tombstone — **do not run it**.

   Migrations still pending review/apply on this branch:

   - `20261218090000_order_stock_idempotency` — atomic stock deduction,
     per-user idempotency key, one-shot restock on cancellation
   - `20261218091000_least_privilege_grants` — removes the blanket `anon` /
     `authenticated` grants
   - `20261218092000_profile_role_guard` — blocks self-service `profiles.role`
     changes
   - `20261218093000_realtime_catalog_publication` — publishes the catalog
     tables the storefront subscribes to
   - `20261218094000_default_privileges` — stops future objects in `public`
     from inheriting `anon`/`authenticated` grants
3. **Environment variables** — add them to `.env.local` and to your host
   (Vercel → Project Settings → Environment Variables):

   ```
   VITE_SUPABASE_URL=https://<project-ref>.supabase.co
   VITE_SUPABASE_ANON_KEY=<anon-key>
   ```

   Never put the `service_role` key in the frontend. The anon key is
   browser-safe because RLS enforces access.

4. **Products in the admin dashboard** — the ROSA Admin app writes
   `public.products`, `product_translations`, `product_variants` and
   `product_images` directly with the signed-in admin's JWT. The storefront
   reads the same tables and subscribes to Realtime on `products` and
   `product_variants`, so price / stock / activation changes propagate as soon
   as the catalog tables are published (migration `20261218093000`).

---

## Architecture (files that matter)

| File                       | Purpose                                                  |
| -------------------------- | -------------------------------------------------------- |
| `src/lib/supabase.ts`      | Single Supabase client. Null when env vars are missing.  |
| `src/lib/db.ts`            | All database reads/writes: products, auth, orders, wish. |
| `src/store.ts`             | React context. Products + cart + wishlist + auth + orders. Swaps between Supabase and local fallback. |
| `src/i18n.ts`              | fa / en / ar dictionaries + `<html lang/dir>` effect.   |
| `src/pages/`               | `Home`, `Shop`, `ProductDetail`, `Cart`, `Checkout`, `Account`, `Wishlist`, `Magazine`, `Contact`. |
| `src/components/`          | Header, Footer, LangSwitcher, ProductCard, Hero, etc.    |
| `docs/database.md`         | Live schema inventory, drift register, migration runbook. |
| `supabase/migrations/`     | Forward-only SQL migrations (some still pending review).  |

Realtime catalog updates are wired in `CatalogProvider` →
`subscribeCatalog` (`src/lib/catalog-db.ts`), subscribed to `products` and
`product_variants` and debounced to one refetch per burst. Realtime for the
admin dashboard uses `orders` / `order_items`.

---

## Currently functional

- Logo, nav links, mobile drawer, language switcher (persisted).
- Search → `/shop?q=…`, filters (category + max-price), sort, load-more.
- Product cards: real-image gallery, add-to-cart, wishlist toggle, empty
  state, stock badge.
- Product detail: image gallery, qty stepper bounded by stock, add-to-cart,
  buy-now, breadcrumbs, related products.
- Cart: increment/decrement bounded by stock, remove, subtotal + shipping
  (free ≥ 500 000), localStorage persistence.
- Checkout: form validation, order summary, auth-required guard when
  Supabase is live, loading state, success screen with order code.
- Account: sign-up, sign-in, sign-out via Supabase Auth; order history
  pulled from `orders` + `order_items`.
- Wishlist: synced per-user through `wishlists` table when logged in.
- Newsletter: inserts into `newsletter_subscribers`.

## What is NOT implemented (and why)

- **Payment gateway** — intentionally left as "cash on delivery". Hook up
  your Iranian PSP (Zarinpal / IDPay / NextPay) by replacing the `onSubmit`
  branch in `src/pages/Checkout.tsx` with a request to your PSP callback,
  then insert the order on success.
- **Email transactional notifications** — add a Supabase Edge Function
  triggered by `orders` insert, then send via Resend / Postmark.
- **Password reset / OTP** — Supabase Auth supports both; expose them as
  pages when ready.

No fake data is written to Supabase, and no button is left with an empty
click handler.
