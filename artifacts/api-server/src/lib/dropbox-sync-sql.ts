import { sql } from "drizzle-orm";

/**
 * Every SQL expression the Dropbox sweeper uses to talk about TIME.
 *
 * These live here rather than in `dropbox-sync-store.ts` for one reason:
 * `pnpm run test` cannot import that module. It pulls in `@workspace/db`, which
 * opens a Postgres pool at module load. So nothing in the store is reachable by
 * an assertion, and the repo's recorded lesson from the outage that stopped
 * delivery for a day is that anything a test COULD check has to sit somewhere it
 * can reach. `dropbox-sync-sql.test.ts` renders every expression below through
 * drizzle's real dialect and pins the exact statement text.
 *
 * The full rationale for the convention, and the two production incidents behind
 * it, is the TIMEZONE CONVENTION header in `dropbox-sync-store.ts`. Read that
 * before changing anything here.
 */

/**
 * The database clock, as a value safe to WRITE into a naive column.
 *
 * Every timestamp column in this schema is `timestamp` without a zone. A bare
 * `now()` is `timestamptz`, and assigning one to a naive column converts it
 * using the SESSION timezone, so it lands as a wall clock reading rather than
 * an instant. `AT TIME ZONE 'UTC'` is what makes it the instant it claims to be.
 */
export const DB_NOW_NAIVE = sql`(now() AT TIME ZONE 'UTC')`;

/** The database clock as epoch milliseconds, for sending to the process. */
export const DB_NOW_EPOCH_MS = sql`(EXTRACT(EPOCH FROM now()) * 1000)`;

/**
 * READ a naive column as epoch milliseconds.
 *
 * A number, not a timestamp, and that is the shape of the fix for the outage:
 * drizzle's node-postgres driver returns every temporal column from
 * `db.execute()` as a raw string, so a hand written statement that selects a
 * timestamp hands the caller text under whatever cast the code wrote. A number
 * has nothing to parse and carries no timezone.
 *
 * The inner `AT TIME ZONE 'UTC'` is load bearing: `EXTRACT(EPOCH FROM ...)` on
 * a naive `timestamp` reads it in the SESSION timezone, so without the cast the
 * number is a wall clock reading rather than an instant.
 */
export const epochMs = (column: ReturnType<typeof sql.raw>) =>
  sql`(EXTRACT(EPOCH FROM (${column} AT TIME ZONE 'UTC')) * 1000)`;

/**
 * The largest wait this module will accept, as a TYPE GUARD rather than policy.
 *
 * The callers own the backoff curve and its thirty minute ceiling, and both of
 * them clamp before they get here, so nothing in production can reach this
 * bound today. It is not therefore decoration. `recordTransientFailure` and
 * `release` take a plain `number`, and TypeScript cannot tell a DURATION from
 * an epoch-milliseconds INSTANT: both are `number`. This bound is the only
 * runtime barrier between the two, and an instant is around 1.7e12 ms, some
 * fifty times above it. Passing one is exactly the defect this module was
 * written to remove, so it fails loudly instead of parking a client deliverable
 * in the year 58000.
 */
export const MAX_RETRY_AFTER_MS = 365 * 24 * 60 * 60 * 1000;

/**
 * When to next consider a report, expressed as an offset from the DATABASE's
 * clock rather than as an instant computed here.
 *
 * This is the whole point of the module, so it is worth being explicit about
 * what it fixes. The sweeper reads one clock reading at the top of a pass and
 * uses it to decide eligibility, which is correct: the row timestamps it
 * compares against come from that same clock. Reusing that reading to schedule
 * a RETRY is not correct, because a retry is scheduled after the work, and the
 * work is allowed to take two minutes. A one minute backoff computed from the
 * start of a pass that has already spent two minutes is written into the past,
 * so the row is immediately claimable again and the curve does nothing until
 * its third step.
 *
 * Sending an interval instead of an instant removes the comparison between two
 * clocks entirely. There is no reading to be stale, and no skew between this
 * process and the database to reason about, because only one of them is ever
 * consulted. `recordPermanentFailure` already worked this way; this brings the
 * transient half in line with it.
 *
 * ZERO IS ACCEPTED, and that is a layering decision rather than an oversight.
 * Zero means "as soon as anything looks at this again", which is a coherent
 * instruction. Whether that is safe depends on the sweeper's tick, and this
 * module does not know the tick, so the floor that keeps a retry off the very
 * next pass is a property of EACH CALL SITE rather than of this function.
 * `failTransiently` carries one, at `BACKOFF_BASE_MS`. `release` does not: its
 * only caller passes the constant `RENDER_RACE_RETRY_MS`, which is already
 * above the tick. A second caller of `release` has to bring its own floor.
 *
 * A NEGATIVE wait is refused, because it is not an instruction, it is the
 * defect: a retry time already in the past, which the claim's exclusion admits
 * immediately.
 *
 * NON-FINITE is refused too. The honest statement of why is that there is no
 * correct interval for `NaN` or `Infinity` and this module declines to find out
 * what Postgres would do with one. The call site is inside a catch block in the
 * runner, so a throw from the driver there would escape the whole pass; the
 * runner now catches around this write for that reason, and refusing here keeps
 * the fault attached to the value that caused it.
 */
export function retryAfterFromDbNow(retryAfterMs: number) {
  if (!Number.isFinite(retryAfterMs)) {
    throw new TypeError(
      `retryAfterMs must be a finite number of milliseconds, got ${String(retryAfterMs)}`,
    );
  }
  if (retryAfterMs < 0) {
    throw new RangeError(
      `retryAfterMs must not be negative; a retry time in the past is instantly claimable, got ${retryAfterMs}`,
    );
  }
  if (retryAfterMs > MAX_RETRY_AFTER_MS) {
    throw new RangeError(
      `retryAfterMs of ${retryAfterMs} is beyond the ${MAX_RETRY_AFTER_MS}ms sanity bound; this is the shape of an epoch-milliseconds instant passed as a duration`,
    );
  }

  // `secs` rather than `mins` or a literal interval string, because it is the
  // one unit that survives the conversion without rounding: every wait in this
  // system is a whole number of milliseconds, and milliseconds divide into
  // seconds exactly as a double. make_interval's `secs` parameter is
  // `double precision`, so the fractional part is carried rather than truncated.
  return sql`${DB_NOW_NAIVE} + make_interval(secs => ${retryAfterMs / 1000})`;
}

/**
 * Refuse a lease or a row limit that would make the recovery statement unsafe.
 *
 * Lives HERE rather than beside the statement it guards, for the reason the
 * whole module exists: nothing under `pnpm run test` can import
 * `dropbox-sync-store.ts`, so a check written there is a check no assertion
 * reaches, and the only thing that would notice it breaking is a manual gate.
 *
 * `leaseSeconds` is the discriminator that separates a transient backoff from a
 * LIVE LEASE, so a zero, a negative or a fractional value is not a slightly
 * wrong wait: it makes the comparison admit leases and lets a second worker
 * upload a report that is already being uploaded. Refused rather than clamped,
 * because a caller that has lost track of its own lease has a worse bug than
 * this throw.
 */
export function assertRecoveryBounds(
  leaseSeconds: number,
  limit: number,
): void {
  if (!Number.isInteger(leaseSeconds) || leaseSeconds <= 0) {
    throw new RangeError(
      `the recovery statement needs a positive whole number of lease seconds, got ${leaseSeconds}`,
    );
  }
  if (!Number.isInteger(limit) || limit <= 0) {
    throw new RangeError(
      `the recovery statement needs a positive whole row limit, got ${limit}`,
    );
  }
}
