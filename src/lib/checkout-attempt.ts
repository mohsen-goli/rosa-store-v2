/**
 * Persistent checkout attempts (idempotency keys that survive a reload).
 *
 * A key identifies one *checkout attempt*, not one page view, so it has to live
 * somewhere shared and durable: `localStorage` survives reloads and is shared
 * by every tab of the same origin.
 *
 * Rules this module implements:
 *   - same cart + same market  -> same key (reload, second tab, retry)
 *   - cart or market changes   -> different slot -> different key
 *   - confirmed success        -> the slot is cleared, so the same cart ordered
 *                                 again is a new purchase with a new key
 *   - failed / ambiguous reply -> the slot is untouched, so the retry reuses the
 *                                 key and the database returns the original
 *                                 order instead of creating a second one
 *   - different signed-in user -> different slot (the database index is
 *                                 per-user, so keys must never cross accounts)
 *
 * Storage is treated as hostile: a corrupt entry, a quota error or a disabled
 * `localStorage` must never break checkout, so every access is guarded and the
 * module degrades to an in-memory store (single-tab durability only).
 */

/** Signature of one checkout attempt: the cart in a market. */
export type CheckoutAttemptInput = {
  signature: string;
  userId: string | null;
};

export type KeyValueStore = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};

export const CHECKOUT_ATTEMPT_STORAGE_KEY = "rosa:v2:checkout-attempt";

/**
 * A pending attempt older than this is treated as abandoned. Long enough to
 * survive a tab that was closed mid-payment, short enough that a forgotten cart
 * cannot resurrect a months-old key.
 */
export const CHECKOUT_ATTEMPT_TTL_MS = 24 * 60 * 60 * 1000;

const STORAGE_VERSION = 1;
const MAX_STORED_ATTEMPTS = 5;

type StoredAttempt = { key: string; userId: string | null; createdAt: number };

type StoredState = {
  version: number;
  attempts: Record<string, StoredAttempt>;
};

export type ResolveResult = { key: string; reused: boolean };

// ---------------------------------------------------------------------------
// Storage backends
// ---------------------------------------------------------------------------

/** Pass a `Map` to let two instances share one backing store (two tabs). */
export function createMemoryStore(
  seed?: Record<string, string> | Map<string, string>,
): KeyValueStore {
  const map = seed instanceof Map ? seed : new Map<string, string>(Object.entries(seed ?? {}));
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, value) => {
      map.set(key, value);
    },
    removeItem: (key) => {
      map.delete(key);
    },
  };
}

let memoryFallback: KeyValueStore | null = null;

/**
 * `localStorage` when the browser allows it, otherwise a module-level memory
 * store so the checkout page still works (e.g. Safari private mode, quota).
 */
export function browserStore(): KeyValueStore {
  try {
    if (typeof globalThis.localStorage !== "undefined" && globalThis.localStorage) {
      const probe = `${CHECKOUT_ATTEMPT_STORAGE_KEY}:probe`;
      globalThis.localStorage.setItem(probe, "1");
      globalThis.localStorage.removeItem(probe);
      return globalThis.localStorage;
    }
  } catch {
    // fall through to memory
  }

  memoryFallback ??= createMemoryStore();
  return memoryFallback;
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

function slotId(signature: string, userId: string | null): string {
  return `${userId ?? "anonymous"}::${signature}`;
}

function emptyState(): StoredState {
  return { version: STORAGE_VERSION, attempts: {} };
}

/** Drops expired entries and caps the number of slots kept. */
function prune(state: StoredState, now: number): StoredState {
  const kept = Object.entries(state.attempts)
    .filter(([, attempt]) => {
      if (!attempt || typeof attempt.key !== "string" || typeof attempt.createdAt !== "number") {
        return false;
      }
      return now - attempt.createdAt < CHECKOUT_ATTEMPT_TTL_MS;
    })
    .sort((left, right) => right[1].createdAt - left[1].createdAt)
    .slice(0, MAX_STORED_ATTEMPTS);

  return { version: STORAGE_VERSION, attempts: Object.fromEntries(kept) };
}

function readState(store: KeyValueStore, now: number): StoredState {
  let raw: string | null = null;

  try {
    raw = store.getItem(CHECKOUT_ATTEMPT_STORAGE_KEY);
  } catch {
    return emptyState();
  }

  if (!raw) return emptyState();

  try {
    const parsed = JSON.parse(raw) as StoredState | null;
    if (
      !parsed ||
      parsed.version !== STORAGE_VERSION ||
      typeof parsed.attempts !== "object" ||
      parsed.attempts === null
    ) {
      throw new Error("unexpected checkout-attempt payload");
    }
    return prune(parsed, now);
  } catch {
    // Corrupt or foreign payload: drop it rather than fail the checkout.
    try {
      store.removeItem(CHECKOUT_ATTEMPT_STORAGE_KEY);
    } catch {
      // ignore
    }
    return emptyState();
  }
}

function writeState(store: KeyValueStore, state: StoredState): void {
  try {
    store.setItem(CHECKOUT_ATTEMPT_STORAGE_KEY, JSON.stringify(state));
  } catch {
    // Quota or privacy mode: the in-flight key is still returned to the caller.
  }
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/** The stored key for this exact attempt, or null. */
export function readCheckoutAttempt(
  store: KeyValueStore,
  signature: string,
  userId: string | null,
  now: number = Date.now(),
): string | null {
  const state = readState(store, now);
  const attempt = state.attempts[slotId(signature, userId)];
  if (!attempt) return null;
  if (attempt.userId !== userId) return null;
  return attempt.key;
}

/**
 * Returns the key for this attempt: the stored one when the signature matches,
 * otherwise a fresh one that is immediately persisted.
 *
 * The write is followed by a re-read so that, if a second tab wrote between our
 * read and our write, both tabs submit the same key (last writer wins, and both
 * adopt it).
 */
export function resolveCheckoutAttempt(
  store: KeyValueStore,
  signature: string,
  userId: string | null,
  options: { generate: () => string; now?: number },
): ResolveResult {
  const now = options.now ?? Date.now();
  const { generate } = options;
  const slot = slotId(signature, userId);

  const state = readState(store, now);
  const existing = state.attempts[slot];
  if (existing && existing.userId === userId) {
    return { key: existing.key, reused: true };
  }

  const key = generate();
  const next = prune(
    {
      version: STORAGE_VERSION,
      attempts: { ...state.attempts, [slot]: { key, userId, createdAt: now } },
    },
    now,
  );
  writeState(store, next);

  const confirmed = readState(store, now).attempts[slot];
  if (confirmed && confirmed.userId === userId && confirmed.key !== key) {
    return { key: confirmed.key, reused: true };
  }

  return { key, reused: false };
}

/**
 * Clears the attempt after a confirmed order. When `key` is supplied the slot is
 * only removed if it still holds that key, so a slower tab cannot wipe a newer
 * attempt that another tab just created for a changed cart.
 */
export function clearCheckoutAttempt(
  store: KeyValueStore,
  signature: string,
  userId: string | null,
  options: { key?: string; now?: number } = {},
): boolean {
  const now = options.now ?? Date.now();
  const state = readState(store, now);
  const slot = slotId(signature, userId);
  const existing = state.attempts[slot];

  if (!existing) return false;
  if (options.key !== undefined && existing.key !== options.key) return false;

  delete state.attempts[slot];
  writeState(store, state);
  return true;
}

/** Test/diagnostics helper: number of live attempts for this browser. */
export function countCheckoutAttempts(store: KeyValueStore, now: number = Date.now()): number {
  return Object.keys(readState(store, now).attempts).length;
}
