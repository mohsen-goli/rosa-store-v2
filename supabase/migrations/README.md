# Migrations

Read [`docs/database.md`](../../docs/database.md) first — the live project is the
source of truth, and §4 contains the full reconciliation runbook.

## Rules

1. **Never** run `supabase db reset`, and never `supabase db push` against
   production. Pending files go through the reviewed procedure in
   `docs/database.md` §8.
2. New changes are **forward-only, additive files** with a fresh UTC timestamp.
   Do not edit a migration that has already been applied.
3. Every file must be safe to re-read: wrap backfills so a manual re-run cannot
   alter data twice, and end with a self-check `DO` block where the invariant
   matters.
4. Keep `begin;` / `commit;` in the file so a failed self-check rolls the whole
   migration back.
5. **Every new function must revoke `PUBLIC` execute explicitly.** PostgreSQL
   always grants `EXECUTE` on a new function to `PUBLIC`, and a default ACL
   cannot remove it (`docs/database.md` §2.5). Pattern:

   ```sql
   create function public.my_rpc(...) ...;
   revoke execute on function public.my_rpc(...) from public;
   grant execute on function public.my_rpc(...) to authenticated;
   ```

6. New tables are **fail-closed** since `20261218094000`: no `anon`/
   `authenticated` privileges are inherited, so the migration that creates a
   table must `GRANT` what it needs.

## Version stamps

Local filenames now match the recorded remote versions. The three files that
used to be stamped `20261120000000`, `20261120150000` and `20261120152400` were
renamed to `20261120135447`, `20261120141731` and `20261120152401`.

Three local files have **no remote ledger row** (their objects already exist in
production). Record them once, before anyone tries to push:

```bash
supabase link --project-ref rilwptahhvipusiwfjks
supabase migration repair --status applied 20261118000000
supabase migration repair --status applied 20261118010000
supabase migration repair --status applied 20261118020000
supabase migration list          # only the 20261218* files may show as pending
```

`migration repair --status applied` writes a ledger row and **executes nothing**.

One remote version, `20261120153133_harden_admin_functions_and_storage`, has no
local file. Do not hand-write it: export `statements[1]` from the ledger
(`docs/database.md` §4.2), save it under the recorded name, and verify the md5
listed in §4.4. It needs no `repair` — the ledger row already exists.

## Pending (not applied)

| File | Purpose |
| --- | --- |
| `20261218090000_order_stock_idempotency.sql` | Atomic stock deduction, per-user idempotency key, one-shot restock on cancellation. |
| `20261218091000_least_privilege_grants.sql` | Drops the blanket `anon`/`authenticated` ACLs, re-grants the minimum the policies and the admin dashboard need. |
| `20261218092000_profile_role_guard.sql` | Trigger blocking non-service-role changes of `profiles.role`; maintains `profiles.updated_at`. |
| `20261218093000_realtime_catalog_publication.sql` | Publishes `products` + `product_variants`. |
| `20261218094000_default_privileges.sql` | Stops future objects in `public` from inheriting `anon`/`authenticated` grants. |

## Verify before applying

```bash
npm run verify            # 177 assertions, offline, no production access
npm run verify:unit       # 113 pure checks
npm run verify:migrations # 64 checks on a throw-away PostgreSQL 17.12
```

See `docs/database.md` §5.1 and §8 for the release procedure.
