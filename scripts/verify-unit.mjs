#!/usr/bin/env node
/**
 * Pure (no database) verification of the money maths and the checkout
 * idempotency-key lifecycle.
 *
 * Imports the real modules the storefront ships — not copies — so a regression
 * in src/lib/pricing.ts or src/lib/checkout-key.ts fails here.
 *
 * The database side of the same contract (client helper vs the value
 * create_order_secure actually stores) is covered by `npm run verify:migrations`.
 *
 * Usage: npm run verify:pricing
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
import {
  cartSignature,
  createIdempotencyKey,
  resolveCheckoutKey,
} from '../src/lib/checkout-key.ts';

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

let generated = 0;
const generator = () => {
  generated += 1;
  return `key-${generated}`;
};

const first = resolveCheckoutKey(null, cartSignature(cartA, 'iran'), generator);
check('first attempt generates a key', first.key, 'key-1');

const retry = resolveCheckoutKey(first.state, cartSignature(cartA, 'iran'), generator);
check('a retry of the same cart reuses the key', retry.key, 'key-1');
check('no extra key generated for a retry', generated, 1);

const retryAgain = resolveCheckoutKey(retry.state, cartSignature(cartAReordered, 'iran'), generator);
check('a retry with reordered items still reuses the key', retryAgain.key, 'key-1');

const afterEdit = resolveCheckoutKey(retryAgain.state, cartSignature([{ variantId: 'v1', qty: 2 }, { variantId: 'v2', qty: 2 }], 'iran'), generator);
check('editing the cart creates a new key', afterEdit.key, 'key-2');
check('editing the cart generated exactly one new key', generated, 2);

const afterSuccess = resolveCheckoutKey(null, cartSignature(cartA, 'iran'), generator);
check('a completed checkout does not reuse the key', afterSuccess.key, 'key-3');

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
