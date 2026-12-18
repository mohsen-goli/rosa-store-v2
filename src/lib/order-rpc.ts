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
 * and it is **off by default**:
 *
 *   attempt 1 (no key support)  -> wait and retry once   (stale schema cache)
 *   attempt 2 (still missing)   -> fail with `order_rpc_outdated` unless the
 *                                  build explicitly opts into the legacy
 *                                  overload via VITE_ALLOW_LEGACY_ORDER_RPC
 *
 * The legacy path is therefore an explicit, visible decision, never a silent
 * degradation, and the caller can never claim idempotency it does not have.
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
  | { action: "legacy"; reason: "opt_in" | "no_key" }
  | { action: "fail"; reason: "rpc_outdated" | "error" };

export type OrderRpcPlanInput = {
  error: RpcErrorLike;
  /** True when the caller has an idempotency key to send. */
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
  if (!error) return { action: "accept" };
  if (!isMissingRpcOverload(error)) return { action: "fail", reason: "error" };

  if (retries === 0) return { action: "retry", reason: "schema_cache" };

  if (!hasIdempotencyKey) return { action: "legacy", reason: "no_key" };

  if (allowLegacyFallback && retries === 1) {
    return { action: "legacy", reason: "opt_in" };
  }

  return { action: "fail", reason: "rpc_outdated" };
}
