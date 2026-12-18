/**
 * Money maths — the single source of truth on the client.
 *
 * These functions reproduce `public.create_order_secure` exactly, because the
 * browser and the database must never disagree about a price:
 *
 *   v_minor_unit  = 100 when currency = 'USD' else 1
 *   v_unit_price  = round(base * (1 - discount_percent / 100))::bigint   -- minor units
 *   v_line_total  = v_unit_price * quantity                              -- minor units
 *   v_subtotal    = sum(v_line_total)
 *   v_shipping    = 0 when free_threshold is not null and subtotal >= free_threshold
 *                   else shipping_fee
 *   v_total       = v_subtotal + v_shipping
 *
 * `base` is `price_usd_cents` (cents), or `round(price_irr / 25000)` when the
 * explicit USD price is NULL. For the Iranian market `base` is the IRR amount
 * and the minor unit is 1 rial.
 *
 * Rounding: PostgreSQL `round(numeric)` rounds half away from zero. Money here
 * is never negative, so `Math.round` (half up) is identical — provided the
 * arithmetic is done on integers, which is why discounts are applied in basis
 * points rather than as floating point percentages. `5 * (1 - 0.9)` evaluates
 * to 0.49999999999999994 in IEEE-754 and would round to 0, while the database
 * rounds 0.5 to 1.
 */

export type Currency = "IRR" | "USD";

/**
 * Exchange rate used by the server: `round(price_irr / 25000)` yields **cents**,
 * so one cent is 25,000 rial and one dollar is 2,500,000 rial.
 */
export const IRR_PER_CENT = 25_000;
export const IRR_PER_USD = IRR_PER_CENT * 100;

const MINOR_UNITS: Record<Currency, number> = { IRR: 1, USD: 100 };
const BASIS_POINTS = 10_000;

/** Whole minor units (rial / cents) for a major-unit amount. */
export function toMinorUnits(amount: number, currency: Currency): number {
  return Math.round(amount * MINOR_UNITS[currency]);
}

/** Major-unit amount from whole minor units. */
export function fromMinorUnits(minorUnits: number, currency: Currency): number {
  return minorUnits / MINOR_UNITS[currency];
}

/**
 * Dollar price derived from the canonical IRR price, used only when
 * `price_usd_cents` is NULL. Matches `round(price_irr / 25000)` cents.
 */
export function irrToUsdAmount(irr: number): number {
  return Math.round(irr / IRR_PER_CENT) / 100;
}

/** Discount clamped to the database CHECK range, in basis points. */
export function discountBasisPoints(discountPercent: number): number {
  const value = Number.isFinite(discountPercent) ? discountPercent : 0;
  return Math.min(Math.max(Math.round(value * 100), 0), BASIS_POINTS);
}

/** Unit price after discount, in major units, rounded exactly like the RPC. */
export function discountedUnitPrice(
  amount: number,
  discountPercent: number,
  currency: Currency,
): number {
  const minor = toMinorUnits(Number.isFinite(amount) ? amount : 0, currency);
  const kept = BASIS_POINTS - discountBasisPoints(discountPercent);
  return fromMinorUnits(Math.round((minor * kept) / BASIS_POINTS), currency);
}

/** Unit price × quantity, in major units, without accumulating float error. */
export function lineTotal(
  unitPrice: number,
  quantity: number,
  currency: Currency,
): number {
  const units = Math.max(0, Math.trunc(quantity));
  return fromMinorUnits(toMinorUnits(unitPrice, currency) * units, currency);
}

export type PricedLine = { unitPrice: number; quantity: number };

export type MarketTotals = {
  subtotal: number;
  shipping: number;
  total: number;
  freeShippingApplied: boolean;
};

/**
 * Cart totals for one market, mirroring the server's shipping rule.
 * `shippingFee` and `freeShippingThreshold` are major units, as stored in
 * market_settings.
 */
export function marketTotals(
  lines: readonly PricedLine[],
  currency: Currency,
  shippingFee: number,
  freeShippingThreshold: number | null,
): MarketTotals {
  const subtotalMinor = lines.reduce(
    (sum, line) => sum + toMinorUnits(line.unitPrice, currency) * Math.max(0, Math.trunc(line.quantity)),
    0,
  );
  const subtotal = fromMinorUnits(subtotalMinor, currency);
  const thresholdMinor =
    freeShippingThreshold === null ? null : toMinorUnits(freeShippingThreshold, currency);
  const subtotalMajor = subtotal;

  const freeShippingApplied = thresholdMinor !== null && subtotalMinor >= thresholdMinor;
  const shipping = freeShippingApplied ? 0 : Number(shippingFee) || 0;
  const total = fromMinorUnits(subtotalMinor + toMinorUnits(shipping, currency), currency);

  return { subtotal: subtotalMajor, shipping, total, freeShippingApplied };
}
