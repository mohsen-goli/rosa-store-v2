/**
 * Checkout idempotency key lifecycle.
 *
 * The key identifies one *checkout attempt*: every retry of the same cart must
 * send the same key so the database returns the original order instead of
 * creating a second one. Any change to what is being bought must produce a new
 * key, because it is a different order.
 *
 * The signature deliberately covers only the cart and the market:
 *   - adding, removing, re-pricing or re-quantifying an item changes it
 *   - changing the market changes it (different currency, prices and shipping)
 *   - correcting a typo in the delivery address does NOT change it, so a retry
 *     after a validation error still resolves to the same attempt
 * Item order is normalised away: the same items in a different order are the
 * same purchase.
 */

export type CheckoutLine = { variantId: string; qty: number };

export type CheckoutKeyState = { signature: string; key: string };

/** Stable signature for "the same cart in the same market". */
export function cartSignature(
  items: readonly CheckoutLine[],
  market: string,
): string {
  const parts = items
    .map((item) => `${item.variantId}:${Math.trunc(item.qty)}`)
    .sort();
  return `${market}@${parts.join("|")}`;
}

/**
 * RFC 4122 v4 UUID. `crypto.randomUUID` is only available in secure contexts,
 * so fall back to `getRandomValues` and finally to `Math.random`.
 */
export function createIdempotencyKey(): string {
  const webCrypto = globalThis.crypto;

  if (webCrypto && typeof webCrypto.randomUUID === "function") {
    return webCrypto.randomUUID();
  }

  const bytes = new Uint8Array(16);
  if (webCrypto && typeof webCrypto.getRandomValues === "function") {
    webCrypto.getRandomValues(bytes);
  } else {
    for (let index = 0; index < bytes.length; index += 1) {
      bytes[index] = Math.floor(Math.random() * 256);
    }
  }

  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;

  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ].join("-");
}

/**
 * Returns the key to use for this attempt, reusing the previous one only when
 * the signature is unchanged.
 */
export function resolveCheckoutKey(
  state: CheckoutKeyState | null,
  signature: string,
  generate: () => string = createIdempotencyKey,
): { state: CheckoutKeyState; key: string } {
  if (state && state.signature === signature) {
    return { state, key: state.key };
  }

  const next: CheckoutKeyState = { signature, key: generate() };
  return { state: next, key: next.key };
}
