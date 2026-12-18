# Migrations

Read [`docs/database.md`](../../docs/database.md) first. The live project is the
source of truth; this folder is only a partial record of it.

## Rules

1. **Never** run `supabase db reset` or replay this whole folder against a
   project that holds customer data.
2. New changes are **forward-only, additive files** with a fresh UTC timestamp.
   Do not edit a migration that has already been applied.
3. Every file must be safe to re-read: wrap backfills so that a manual re-run
   cannot alter data twice, and end with a self-check `DO` block where the
   invariant matters.
4. Keep `begin;` / `commit;` in the file so a failed self-check rolls the whole
   migration back.

## Current ledger drift

`20261118000000_product_reviews`, `20261118010000_allow_multiple_product_reviews`
and `20261118020000_site_feedback` are in this folder but have **no row** in
`supabase_migrations.schema_migrations`; their objects already exist live. Before
using `supabase db push`, mark them as applied so the CLI does not try to replay
them:

```bash
supabase link --project-ref rilwptahhvipusiwfjks
supabase migration repair --status applied 20261118000000
supabase migration repair --status applied 20261118010000
supabase migration repair --status applied 20261118020000
```

The reverse case also exists: live migration `20261120153133`
(`harden_admin_functions_and_storage`) has no file here. Add it from the ledger
(`select statements from supabase_migrations.schema_migrations where version =
'20261120153133'`) or repair it as applied, otherwise the CLI considers it
pending.

Version stamps that differ only in name (`20261120000000` ↔ `20261120135447`,
`20261120150000` ↔ `20261120141731`, `20261120152400` ↔ `20261120152401`) must
**not** be renamed: the recorded version wins.

## Verify before applying

```bash
npm run verify:migrations
```

Applies every `20261218*` migration to a throw-away PostgreSQL 17.12 cluster and
asserts stock deduction, retry de-duplication, exactly-once restock, the
privilege matrix and the role guard. See `docs/database.md` §5.

## Pending (not applied)

| File | Purpose |
| --- | --- |
| `20261218090000_order_stock_idempotency.sql` | Atomic stock deduction, per-user idempotency key, one-shot restock on cancellation. |
| `20261218091000_least_privilege_grants.sql` | Drops the blanket `anon`/`authenticated` ACLs, re-grants the minimum the policies and the admin dashboard need. |
| `20261218092000_profile_role_guard.sql` | Trigger that blocks any non-service-role change of `profiles.role`; maintains `profiles.updated_at`. |
| `20261218093000_realtime_catalog_publication.sql` | Publishes `products` + `product_variants` to `supabase_realtime`. |

Apply in filename order. See `docs/database.md` §5 for the full runbook,
rollback notes and the post-deploy verification queries.
