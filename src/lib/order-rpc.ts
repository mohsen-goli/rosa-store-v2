/**
 * Rollout policy for `create_order_secure`.
 *
 * The project may briefly run the 3-argument overload (migration
 * 20261218090000 not applied yet) or expose the 4-argument one with a stale
 * PostgREST schema cache. Both look identical: `PGRST202 / could not find the
 * function`.
 *
 * Dropping `p_idempotency_key` makes checkout "work" while silently removing
 * duplicate protection — a retried request then creates a second order and
 * deducts stock twice. So the fallback is decided here, in one pure function,
 * and the 3-argument overload is **unreachable without an explicit opt-in**:
 *
 *   no idempotency key at all   -> fail with `idempotency_required`, whatever
 *                                  the response was (checked first)
 *   attempt 1 (no key support)  -> wait and retry once   (stale schema cache)
 *   attempt 2 (still missing)   -> fail with `order_rpc_outdated`
 *   any of the above            -> the 3-arg overload, but only when the build
 *                                  sets VITE_ALLOW_LEGACY_ORDER_RPC=true
 *
 * There is no "no key, so use the legacy call" escape hatch: a call without a
 * key fails closed exactly like a missing overload does. The only way to reach
 * the non-idempotent overload is a deliberate, visible build-time decision that
 * `db.ts` logs at call time, so the caller can never claim idempotency it does
 * not have.
 */

export type RpcErrorLike =
  | { code?: string | null; message?: string | null }
  | null
  | undefined;

/** Machine-readable reason surfaced to the UI when the RPC is out of date. */
export const ORDER_RPC_OUTDATED = "order_rpc_outdated";

/**
 * Build-time opt-in for the 3-argument overload. Only for a deliberate,
 * supervised rollout where duplicate protection is knowingly unavailable.
 */
export const LEGACY_FALLBACK_FLAG = "VITE_ALLOW_LEGACY_ORDER_RPC";

/** PostgREST's "function not found in schema cache" signature. */
export function isMissingRpcOverload(error: RpcErrorLike): boolean {
  if (!error) return false;
  if (error.code === "PGRST202") return true;
  return /could not find the function|function .* does not exist/i.test(
    error.message ?? "",
  );
}

export type OrderRpcPlan =
  | { action: "accept" }
  | { action: "retry"; reason: "schema_cache" }
  | { action: "legacy"; reason: "opt_in" }
  | {
      action: "fail";
      reason: "rpc_outdated" | "error" | "idempotency_required";
    };

export type OrderRpcPlanInput = {
  error: RpcErrorLike;
  /**
   * True when the caller has an idempotency key to send. Always true for the
   * storefront (`DbOrderInput.idempotencyKey` is required); kept explicit so a
   * caller without a key fails closed here instead of quietly ordering without
   * duplicate protection.
   */
  hasIdempotencyKey: boolean;
  /** How many times the primary (key-bearing) call has already been retried. */
  retries: number;
  /** Value of the build-time opt-in. */
  allowLegacyFallback: boolean;
};

export function planOrderRpcFailure({
  error,
  hasIdempotencyKey,
  retries,
  allowLegacyFallback,
}: OrderRpcPlanInput): OrderRpcPlan {
  // The missing-key gate is evaluated *first*, before the error is inspected —
  // including before a successful response. A call that did not carry a key can
  // never proceed as though it had duplicate protection, whatever came back.
  if (!hasIdempotencyKey) {
    if (!allowLegacyFallback) {
      return { action: "fail", reason: "idempotency_required" };
    }

    // Explicit opt-in only. A call that already returned data is accepted, not
    // repeated through the 3-arg overload: replaying it would place a second
    // order, which is the very outcome this module exists to prevent.
    if (!error) return { action: "accept" };
    if (!isMissingRpcOverload(error)) return { action: "fail", reason: "error" };
    return { action: "legacy", reason: "opt_in" };
  }

  if (!error) return { action: "accept" };
  if (!isMissingRpcOverload(error)) return { action: "fail", reason: "error" };

  if (retries === 0) return { action: "retry", reason: "schema_cache" };

  if (allowLegacyFallback && retries === 1) {
    return { action: "legacy", reason: "opt_in" };
  }

  return { action: "fail", reason: "rpc_outdated" };
}
