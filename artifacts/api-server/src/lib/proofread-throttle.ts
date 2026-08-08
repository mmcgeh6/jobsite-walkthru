/**
 * A per-user call budget for the proofread endpoint. Card 86bb0vkb3.
 *
 * **Why this exists, given the endpoint is already behind requireAuth.** The
 * card's threat model says a hostile client is out of scope, on the grounds
 * that an authenticated PM may write any finding they like anyway. That
 * reasoning is right about report CONTENT and wrong about this: a PM being
 * allowed to write a finding does not imply being allowed to issue unbounded
 * calls to a paid API. And the blast radius is not this feature. `proofread.ts`
 * shares the `ai` client, the API key and the model with `analyzeVideo`, so a
 * loop here exhausts the same per-model quota that report generation depends
 * on. The failure mode is the core product stopping, caused by a feature that
 * is supposed to be optional.
 *
 * Modelled on the failed-login throttle in `routes/auth.ts`, deliberately,
 * including its limits: in-memory, per-instance, bounded map, right-sized for a
 * single-instance pilot. If this API is ever scaled out, both move to a shared
 * store together.
 *
 * Keyed by user id rather than by email or IP. Behind Render's proxy every
 * request carries the proxy's address, so an IP key would let one PM throttle
 * the whole company.
 */

/** Calls one user may make in a window. Generous: a PM adding several findings
 * in a row is normal, and a run of one-tap checks with no suggestions is the
 * expected shape of a good day. */
export const MAX_CALLS = 60;

export const WINDOW_MS = 10 * 60 * 1000;

/** Bound on tracked users, so a large workspace cannot grow the map forever. */
const MAX_TRACKED = 5000;

const calls = new Map<number, { count: number; resetAt: number }>();

function pruneExpired(now: number): void {
  for (const [key, entry] of calls) {
    if (now > entry.resetAt) calls.delete(key);
  }
}

/**
 * Record one call and report whether the caller has now exceeded their budget.
 *
 * Counts the ATTEMPT rather than the success. A call that ends in a Gemini
 * timeout still cost a request to a metered API, so a caller who only ever
 * times out must not get an unlimited supply of them.
 */
export function overProofreadBudget(userId: number): boolean {
  const now = Date.now();
  const entry = calls.get(userId);

  if (entry && now <= entry.resetAt) {
    entry.count += 1;
    return entry.count > MAX_CALLS;
  }

  if (calls.size >= MAX_TRACKED) {
    pruneExpired(now);
    if (calls.size >= MAX_TRACKED) {
      const oldest = calls.keys().next();
      if (!oldest.done) calls.delete(oldest.value);
    }
  }

  calls.set(userId, { count: 1, resetAt: now + WINDOW_MS });
  return false;
}

/** Test-only. Module state outlives a test file otherwise, and the second test
 * to run would inherit the first one's counter. */
export function resetProofreadBudget(): void {
  calls.clear();
}
