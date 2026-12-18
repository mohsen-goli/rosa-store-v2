#!/usr/bin/env node
/**
 * Pure (no database) verification of the money maths, the checkout-attempt
 * lifecycle and the idempotency rollout policy.
 *
 * Imports the real modules the storefront ships — not copies — so a regression
 * in src/lib/pricing.ts, src/lib/checkout-key.ts, src/lib/checkout-attempt.ts or
 * src/lib/order-rpc.ts fails here.
 *
 * The database side of the same contract (client helper vs the value
 * create_order_secure actually stores) is covered by `npm run verify:migrations`.
 *
 * Usage: npm run verify:unit
 */

import {
  IRR_PER_CENT,
  IRR_PER_USD,
  discountBasisPoints,
  discountedUnitPrice,
  fromMinorUnits,
  irrToUsdAmount,
  lineTotal,
  marketTotals,
  toMinorUnits,
} from '../src/lib/pricing.ts';
import { cartSignature, createIdempotencyKey } from '../src/lib/checkout-key.ts';
import {
  CHECKOUT_ATTEMPT_STORAGE_KEY,
  CHECKOUT_ATTEMPT_TTL_MS,
  browserStore,
  clearCheckoutAttempt,
  countCheckoutAttempts,
  createMemoryStore,
  readCheckoutAttempt,
  resolveCheckoutAttempt,
} from '../src/lib/checkout-attempt.ts';
import { isMissingRpcOverload, planOrderRpcFailure } from '../src/lib/order-rpc.ts';

const results = [];
function check(name, actual, expected, detail = '') {
  const ok = Object.is(actual, expected);
  results.push({ name, ok });
  const shown = ok ? '' : `  expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`;
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${shown || (detail ? `  — ${detail}` : '')}`);
}
function checkTrue(name, ok, detail = '') {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? `  — ${detail}` : ''}`);
}

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------
check('IRR per cent matches the SQL divisor', IRR_PER_CENT, 25_000);
check('IRR per USD', IRR_PER_USD, 2_500_000);

// ---------------------------------------------------------------------------
// IRR pricing (minor unit = 1 rial) — values chosen against create_order_secure
// ---------------------------------------------------------------------------
check('IRR list price, no discount', discountedUnitPrice(1_000_000, 0, 'IRR'), 1_000_000);
check('IRR 999,999 at 10%', discountedUnitPrice(999_999, 10, 'IRR'), 899_999);
check('IRR 1,000,001 at 33.33% (666,700.6667 -> 666,701)', discountedUnitPrice(1_000_001, 33.33, 'IRR'), 666_701);
check('IRR 5 at 90% rounds half away from zero (float trap)', discountedUnitPrice(5, 90, 'IRR'), 1);
check('IRR 7 at 50% rounds x.5 up', discountedUnitPrice(7, 50, 'IRR'), 4);
check('IRR 100 at 100% is free', discountedUnitPrice(100, 100, 'IRR'), 0);
check('IRR 1,000 at 12.5%', discountedUnitPrice(1_000, 12.5, 'IRR'), 875);
check('fractional discount 0.01% still rounds down to the rial', discountedUnitPrice(1_000, 0.01, 'IRR'), 1_000);

// ---------------------------------------------------------------------------
// USD pricing (minor unit = 1 cent)
// ---------------------------------------------------------------------------
check('USD 40.00 at 15%', discountedUnitPrice(40, 15, 'USD'), 34);
check('USD 19.99 at 12.5%', discountedUnitPrice(19.99, 12.5, 'USD'), 17.49);
check('USD 0.05 at 50% rounds 2.5 cents up to 3', discountedUnitPrice(0.05, 50, 'USD'), 0.03);
check('USD 0.01 at 99% keeps at least zero', discountedUnitPrice(0.01, 99, 'USD'), 0);
check('USD 0.30 with no discount is exactly 0.30', discountedUnitPrice(0.3, 0, 'USD'), 0.3);

// ---------------------------------------------------------------------------
// Defensive input handling
// ---------------------------------------------------------------------------
check('NaN price degrades to 0', discountedUnitPrice(Number.NaN, 10, 'IRR'), 0);
check('negative discount is clamped to 0', discountedUnitPrice(1_000, -20, 'IRR'), 1_000);
check('discount above 100 is clamped to 100', discountedUnitPrice(1_000, 250, 'IRR'), 0);
check('discountBasisPoints(12.34)', discountBasisPoints(12.34), 1234);

// ---------------------------------------------------------------------------
// IRR -> USD fallback, used when price_usd_cents is NULL
// ---------------------------------------------------------------------------
check('2,500,000 IRR is exactly $1.00 (100 cents)', irrToUsdAmount(2_500_000), 1);
check('1,234,567 IRR is $0.49 (49.38268 cents -> 49)', irrToUsdAmount(1_234_567), 0.49);
check('0 IRR is $0', irrToUsdAmount(0), 0);

// ---------------------------------------------------------------------------
// Statically typed rounds: the API sent price_usd_cents = 4000
// ---------------------------------------------------------------------------
check('4000 cents is $40.00', fromMinorUnits(4000, 'USD'), 40);
check('$40.00 back to minor units', toMinorUnits(40, 'USD'), 4000);
check('1,000,000 IRR back to minor units', toMinorUnits(1_000_000, 'IRR'), 1_000_000);

// ---------------------------------------------------------------------------
// Line totals
// ---------------------------------------------------------------------------
check('3 x 666,667 IRR', lineTotal(666_667, 3, 'IRR'), 2_000_001);
check('2 x $17.49', lineTotal(17.49, 2, 'USD'), 34.98);
check('quantity is truncated to a whole number', lineTotal(1_000, 2.9, 'IRR'), 2_000);
check('negative quantity contributes nothing', lineTotal(1_000, -3, 'IRR'), 0);

// ---------------------------------------------------------------------------
// Cart totals + shipping rule
// ---------------------------------------------------------------------------
const iranPaid = marketTotals([{ unitPrice: 999_999, quantity: 1 }], 'IRR', 50_000, 1_000_000);
check('shipping charged below the threshold', iranPaid.shipping, 50_000);
check('total below the threshold', iranPaid.total, 1_049_999);
check('free shipping flag not set below threshold', iranPaid.freeShippingApplied, false);

const iranFree = marketTotals([{ unitPrice: 1_000_000, quantity: 1 }], 'IRR', 50_000, 1_000_000);
check('free shipping applies exactly at the threshold', iranFree.shipping, 0);
check('total at the threshold', iranFree.total, 1_000_000);
checkTrue('free shipping flag set at the threshold', iranFree.freeShippingApplied);

const usdFree = marketTotals([{ unitPrice: 40, quantity: 3 }], 'USD', 10, 100);
check('USD free shipping at $120 against a $100 threshold', usdFree.shipping, 0);
check('USD subtotal is exact', usdFree.subtotal, 120);

const usdPaid = marketTotals([{ unitPrice: 19.99, quantity: 2 }], 'USD', 10, null);
check('nullable threshold means always charged', usdPaid.shipping, 10);
check('USD total with shipping', usdPaid.total, 49.98);

const mixed = marketTotals(
  [
    { unitPrice: 666_667, quantity: 3 },
    { unitPrice: 1, quantity: 1 },
  ],
  'IRR',
  0,
  null,
);
check('multi-line subtotal adds in minor units', mixed.subtotal, 2_000_002);

const empty = marketTotals([], 'IRR', 50_000, null);
check('empty cart still pays shipping (server behaviour)', empty.total, 50_000);

// ---------------------------------------------------------------------------
// Idempotency-key lifecycle
// ---------------------------------------------------------------------------
const cartA = [
  { variantId: 'v1', qty: 1 },
  { variantId: 'v2', qty: 2 },
];
const cartAReordered = [
  { variantId: 'v2', qty: 2 },
  { variantId: 'v1', qty: 1 },
];

check('signature is stable across item order', cartSignature(cartA, 'iran'), cartSignature(cartAReordered, 'iran'));
checkTrue('signature changes with quantity', cartSignature(cartA, 'iran') !== cartSignature([{ variantId: 'v1', qty: 2 }, { variantId: 'v2', qty: 2 }], 'iran'));
checkTrue('signature changes with market', cartSignature(cartA, 'iran') !== cartSignature(cartA, 'international'));
checkTrue('signature changes when an item is removed', cartSignature(cartA, 'iran') !== cartSignature([{ variantId: 'v1', qty: 1 }], 'iran'));
checkTrue('signature changes when an item is added', cartSignature(cartA, 'iran') !== cartSignature([...cartA, { variantId: 'v3', qty: 1 }], 'iran'));

// ---------------------------------------------------------------------------
// Checkout attempt persistence — reload, second tab, changed cart/market,
// failed response, successful completion.
// ---------------------------------------------------------------------------

const userA = 'user-a';
const sigA = cartSignature(cartA, 'iran');

/** What the browser keeps across a reload: the raw storage payload. */
function snapshot(store) {
  const raw = store.getItem(CHECKOUT_ATTEMPT_STORAGE_KEY);
  return raw ? { [CHECKOUT_ATTEMPT_STORAGE_KEY]: raw } : {};
}

/** A fresh page load: new module state, same storage contents. */
function reload(store) {
  return createMemoryStore(snapshot(store));
}

function keyFactory(prefix = 'key') {
  const factory = () => {
    factory.count += 1;
    return `${prefix}-${factory.count}`;
  };
  factory.count = 0;
  return factory;
}

// Reload ---------------------------------------------------------------------
{
  const generate = keyFactory();
  const store = createMemoryStore();

  const first = resolveCheckoutAttempt(store, sigA, userA, { generate });
  check('first attempt mints a key', first.key, 'key-1');
  check('first attempt is not a reuse', first.reused, false);
  check('first attempt is persisted', readCheckoutAttempt(store, sigA, userA), 'key-1');

  const retry = resolveCheckoutAttempt(store, sigA, userA, { generate });
  check('a retry reuses the key', retry.key, 'key-1');
  check('a retry mints nothing new', generate.count, 1);

  const afterReload = resolveCheckoutAttempt(reload(store), sigA, userA, { generate });
  check('a reload reuses the persisted key', afterReload.key, 'key-1');
  check('a reload mints nothing new', generate.count, 1);
  check('the key survives a reload', readCheckoutAttempt(reload(store), sigA, userA), 'key-1');
}

// Second tab -----------------------------------------------------------------
{
  const generate = keyFactory('tab');
  const backing = new Map(); // one origin storage, two tabs
  const tabA = createMemoryStore(backing);
  const tabB = createMemoryStore(backing);

  const a = resolveCheckoutAttempt(tabA, sigA, userA, { generate });
  const b = resolveCheckoutAttempt(tabB, sigA, userA, { generate });
  check('a second tab reuses the key', b.key, a.key);
  check('a second tab mints nothing new', generate.count, 1);
}

// Two tabs racing for the same slot ------------------------------------------
{
  const inner = createMemoryStore();
  let firstWrite = true;
  const racing = {
    getItem: (k) => inner.getItem(k),
    setItem: (k, value) => {
      if (!firstWrite) {
        inner.setItem(k, value);
        return;
      }
      // The competing tab writes between our read and our write.
      firstWrite = false;
      const payload = JSON.parse(value);
      const [slot] = Object.keys(payload.attempts);
      payload.attempts[slot] = { ...payload.attempts[slot], key: 'competitor-key' };
      inner.setItem(k, JSON.stringify(payload));
    },
    removeItem: (k) => inner.removeItem(k),
  };

  const raced = resolveCheckoutAttempt(racing, sigA, userA, { generate: () => 'our-key' });
  check('a racing tab wins and both adopt its key', raced.key, 'competitor-key');
  check('adopting the winning key counts as a reuse', raced.reused, true);
}

// Changed cart / changed market ----------------------------------------------
{
  const generate = keyFactory();
  const store = createMemoryStore();
  const base = resolveCheckoutAttempt(store, sigA, userA, { generate });

  const reordered = resolveCheckoutAttempt(
    store,
    cartSignature(cartAReordered, 'iran'),
    userA,
    { generate },
  );
  check('reordered items stay in the same attempt', reordered.key, base.key);

  const editedCart = [{ variantId: 'v1', qty: 2 }, { variantId: 'v2', qty: 2 }];
  const changedCart = resolveCheckoutAttempt(store, cartSignature(editedCart, 'iran'), userA, {
    generate,
  });
  checkTrue('a changed cart mints a new key', changedCart.key !== base.key, changedCart.key);

  const changedMarket = resolveCheckoutAttempt(
    store,
    cartSignature(cartA, 'international'),
    userA,
    { generate },
  );
  checkTrue(
    'a changed market mints a new key',
    changedMarket.key !== base.key && changedMarket.key !== changedCart.key,
    changedMarket.key,
  );

  const backToEdited = resolveCheckoutAttempt(store, cartSignature(editedCart, 'iran'), userA, {
    generate,
  });
  check('switching back reuses that cart’s own key', backToEdited.key, changedCart.key);
}

// Failed / ambiguous response ------------------------------------------------
{
  const generate = keyFactory();
  const store = createMemoryStore();
  const attempt = resolveCheckoutAttempt(store, sigA, userA, { generate });

  // The POST reached the database but the response never arrived: nothing cleared.
  const afterFailure = resolveCheckoutAttempt(reload(store), sigA, userA, { generate });
  check('a failed response keeps the key for the retry', afterFailure.key, attempt.key);
  check('a failed response mints nothing new', generate.count, 1);
  check('a failed response keeps the attempt on disk', readCheckoutAttempt(store, sigA, userA), attempt.key);
}

// Confirmed success ----------------------------------------------------------
{
  const generate = keyFactory();
  const store = createMemoryStore();
  const attempt = resolveCheckoutAttempt(store, sigA, userA, { generate });

  check('a confirmed order clears the attempt', clearCheckoutAttempt(store, sigA, userA, { key: attempt.key }), true);
  check('the cleared attempt is gone after a reload', readCheckoutAttempt(reload(store), sigA, userA), null);

  const nextPurchase = resolveCheckoutAttempt(reload(store), sigA, userA, { generate });
  checkTrue('the same cart ordered again uses a new key', nextPurchase.key !== attempt.key, nextPurchase.key);
  check('the new purchase is not a reuse', nextPurchase.reused, false);
}

// A slow tab must not clear a newer attempt ----------------------------------
{
  const store = createMemoryStore();
  resolveCheckoutAttempt(store, sigA, userA, { generate: () => 'key-2' });
  check('a stale tab cannot clear a newer attempt', clearCheckoutAttempt(store, sigA, userA, { key: 'key-1' }), false);
  check('the newer attempt survives the stale clear', readCheckoutAttempt(store, sigA, userA), 'key-2');
}

// Accounts are isolated ------------------------------------------------------
{
  const generate = keyFactory();
  const store = createMemoryStore();
  const forA = resolveCheckoutAttempt(store, sigA, 'user-a', { generate });
  const forB = resolveCheckoutAttempt(store, sigA, 'user-b', { generate });
  checkTrue('a different account never inherits the key', forB.key !== forA.key, forB.key);
  check('signing back in reuses the original key', resolveCheckoutAttempt(store, sigA, 'user-a', { generate }).key, forA.key);
}

// Expiry, corruption, hostile storage, caps ----------------------------------
{
  const t0 = 1_700_000_000_000;
  const store = createMemoryStore();
  const first = resolveCheckoutAttempt(store, sigA, userA, { now: t0, generate: () => 'key-old' });
  const insideTtl = resolveCheckoutAttempt(store, sigA, userA, {
    now: t0 + CHECKOUT_ATTEMPT_TTL_MS - 1,
    generate: () => 'key-new',
  });
  check('an attempt inside the TTL is still reused', insideTtl.key, first.key);

  const expired = resolveCheckoutAttempt(store, sigA, userA, {
    now: t0 + CHECKOUT_ATTEMPT_TTL_MS + 1,
    generate: () => 'key-new',
  });
  check('an abandoned attempt expires instead of resurrecting', expired.key, 'key-new');
}

{
  const corrupt = createMemoryStore({ [CHECKOUT_ATTEMPT_STORAGE_KEY]: '{"version":1,"attempts":' });
  const recovered = resolveCheckoutAttempt(corrupt, sigA, userA, { generate: () => 'fresh' });
  check('a corrupt payload does not break checkout', recovered.key, 'fresh');
  check('the corrupt payload is replaced with a valid one', JSON.parse(corrupt.getItem(CHECKOUT_ATTEMPT_STORAGE_KEY)).version, 1);

  const foreign = createMemoryStore({
    [CHECKOUT_ATTEMPT_STORAGE_KEY]: JSON.stringify({ version: 99, attempts: {} }),
  });
  check('an unknown storage version is ignored', readCheckoutAttempt(foreign, sigA, userA), null);
}

{
  const hostile = {
    getItem: () => {
      throw new Error('storage blocked');
    },
    setItem: () => {
      throw new Error('quota exceeded');
    },
    removeItem: () => {
      throw new Error('storage blocked');
    },
  };
  const attempt = resolveCheckoutAttempt(hostile, sigA, userA, { generate: () => 'key-x' });
  check('blocked storage still yields a key', attempt.key, 'key-x');
  check('blocked storage degrades to no persistence', readCheckoutAttempt(hostile, sigA, userA), null);
}

{
  const store = createMemoryStore();
  const t0 = 1_700_000_000_000;
  for (let i = 0; i < 8; i += 1) {
    resolveCheckoutAttempt(store, `iran@v${i}:1`, userA, {
      now: t0 + i * 1000,
      generate: () => `k${i}`,
    });
  }
  checkTrue('stored attempts are capped', countCheckoutAttempts(store, t0 + 8000) <= 5, String(countCheckoutAttempts(store, t0 + 8000)));
}

{
  const store = browserStore(); // node has no localStorage: in-memory fallback
  store.setItem('probe', 'ok');
  check('browserStore works without localStorage', store.getItem('probe'), 'ok');
  store.removeItem('probe');
}

// ---------------------------------------------------------------------------
// order-rpc rollout policy — never silently drop idempotency
// ---------------------------------------------------------------------------

const PGRST202 = {
  code: 'PGRST202',
  message:
    'Could not find the function public.create_order_secure(p_market, p_customer, p_items, p_idempotency_key) in the schema cache',
};
const stockError = { code: 'P0001', message: 'insufficient stock for variant' };

const plan = (overrides) =>
  planOrderRpcFailure({
    error: null,
    hasIdempotencyKey: true,
    retries: 0,
    allowLegacyFallback: false,
    ...overrides,
  });

check('a successful call needs no fallback', plan({}).action, 'accept');
check('a business error is not retried', plan({ error: stockError }).action, 'fail');
check('a business error keeps its own reason', plan({ error: stockError }).reason, 'error');
check('the first missing overload waits for the schema cache', plan({ error: PGRST202 }).action, 'retry');
check('a still-missing overload fails closed', plan({ error: PGRST202, retries: 1 }).action, 'fail');
check('failing closed reports a deploy problem', plan({ error: PGRST202, retries: 1 }).reason, 'rpc_outdated');
check('a business error is never treated as a rollout problem', plan({ error: stockError }).action !== 'legacy', true);

// The legacy 3-arg overload is reachable *only* through the explicit opt-in.
check('the legacy overload is used only when enabled', plan({ error: PGRST202, retries: 1, allowLegacyFallback: true }).action, 'legacy');
check('the legacy override is reported as an opt-in', plan({ error: PGRST202, retries: 1, allowLegacyFallback: true }).reason, 'opt_in');
check('the legacy path is bounded to one attempt', plan({ error: PGRST202, retries: 2, allowLegacyFallback: true }).action, 'fail');

// A missing key must fail closed — it used to fall through to the 3-arg RPC.
check('a missing key fails closed', plan({ error: PGRST202, hasIdempotencyKey: false }).action, 'fail');
check('a missing key reports why', plan({ error: PGRST202, hasIdempotencyKey: false }).reason, 'idempotency_required');
check('a missing key is not retried pointlessly', plan({ error: PGRST202, hasIdempotencyKey: false }).action !== 'retry', true);
check('a missing key cannot reach the legacy overload', plan({ error: PGRST202, hasIdempotencyKey: false, retries: 1 }).action !== 'legacy', true);
check('a missing key still fails closed on a later retry', plan({ error: PGRST202, hasIdempotencyKey: false, retries: 3 }).action, 'fail');
check('only the opt-in lets a keyless call reach the legacy overload', plan({ error: PGRST202, hasIdempotencyKey: false, allowLegacyFallback: true }).reason, 'opt_in');

// The keyless gate runs before the error is inspected, so it also covers the
// case where the call apparently succeeded (and every other error shape).
check('a keyless call fails even when nothing errored', plan({ hasIdempotencyKey: false }).action, 'fail');
check('a keyless success still reports idempotency_required', plan({ hasIdempotencyKey: false }).reason, 'idempotency_required');
check('a keyless business error is reported as idempotency_required, not error', plan({ error: stockError, hasIdempotencyKey: false }).reason, 'idempotency_required');
check('the keyless gate precedes the accept path', plan({ hasIdempotencyKey: false }).action !== 'accept', true);
check('a keyless call never reaches the legacy overload on success', plan({ hasIdempotencyKey: false, allowLegacyFallback: true }).action !== 'legacy', true);
check('the opt-in accepts a successful keyless call instead of replaying it', plan({ hasIdempotencyKey: false, allowLegacyFallback: true }).action, 'accept');
check('a keyless business error is not converted into a legacy call', plan({ error: stockError, hasIdempotencyKey: false, allowLegacyFallback: true }).action, 'fail');

// Retry behaviour for valid keys is unchanged by the reordering.
check('a valid key still retries once on a missing overload', plan({ error: PGRST202, retries: 0 }).action, 'retry');
check('a valid key still accepts a successful response', plan({ error: null, retries: 0 }).action, 'accept');

// Exhaustive proof: without the opt-in, no (key, retries) combination can ever
// produce the legacy action.
{
  const combos = [];
  for (const hasKey of [true, false]) {
    for (const retries of [0, 1, 2, 3]) {
      for (const error of [null, PGRST202, stockError]) {
        const result = planOrderRpcFailure({
          error,
          hasIdempotencyKey: hasKey,
          retries,
          allowLegacyFallback: false,
        });
        if (result.action === 'legacy') combos.push({ hasKey, retries, error: error?.code ?? 'none' });
      }
    }
  }
  check('no non-opt-in combination reaches the legacy overload', combos.length, 0);
}

checkTrue('PGRST202 is recognised as a missing overload', isMissingRpcOverload(PGRST202));
checkTrue('the message is recognised without a code', isMissingRpcOverload({ message: 'Could not find the function public.create_order_secure' }));
checkTrue('a stock error is not mistaken for a deploy problem', !isMissingRpcOverload(stockError));

const key = createIdempotencyKey();
checkTrue('generated key is an RFC 4122 v4 UUID', /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(key), key);

const seen = new Set();
for (let i = 0; i < 5_000; i += 1) seen.add(createIdempotencyKey());
check('5,000 generated keys collide zero times', seen.size, 5_000);

// ---------------------------------------------------------------------------
const failed = results.filter((r) => !r.ok);
console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
if (failed.length) {
  console.log('failed:', failed.map((f) => f.name).join(' | '));
  process.exitCode = 1;
}
