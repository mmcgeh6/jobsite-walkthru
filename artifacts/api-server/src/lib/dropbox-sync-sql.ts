import { sql } from "drizzle-orm";

/**
 * The database clock, and the one expression allowed to name it.
 *
 * `timestamp without time zone` columns in this schema hold UTC instants with
 * no zone attached, so a bare `now()` (which is `timestamptz`) assigned to one
 * of them is converted using the SESSION timezone and lands as a wall clock
 * reading. `AT TIME ZONE 'UTC'` is what makes it the instant it claims to be.
 *
 * Exported from here rather than declared in the store because
 * `dropbox-sync-store.ts` cannot be imported by the suite: it opens a Postgres
 * pool at module load. Anything about a raw statement that a test could check
 * has to live in a module the suite can reach, which is the lesson from the
 * driver defect that stopped delivery for a day.
 */
export const DB_NOW_NAIVE = sql`(now() AT TIME ZONE 'UTC')`;

/**
 * The upper bound this module will accept for a wait, as a guard rather than a
 * policy. The caller owns the curve and its ceiling; this only refuses a value
 * so large it can only be a bug, before it becomes a row a human has to find.
 *
 * A year, because the longest legitimate wait in this system is thirty minutes
 * and the shape of the mistake being caught is a `Retry-After` in seconds read
 * as milliseconds, or a unit conversion applied twice.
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
 * REFUSES rather than coerces, and both directions matter. `NaN` and
 * `Infinity` reach Postgres as an interval it will not build, and the call site
 * is inside a catch block, so the throw escapes the whole pass and the poller
 * reports a crashed tick while the lease parks the row for five minutes. A
 * negative wait is worse than useless: it is a retry time in the past, which is
 * the exact defect this module exists to remove.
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
      `retryAfterMs of ${retryAfterMs} is beyond the ${MAX_RETRY_AFTER_MS}ms sanity bound; a client deliverable would be parked past any horizon anyone will look at`,
    );
  }

  // `secs` rather than `mins` or a literal interval string, because it is the
  // one unit that survives the conversion without rounding: every wait in this
  // system is a whole number of milliseconds, and milliseconds divide into
  // seconds exactly as a double. make_interval's `secs` parameter is
  // `double precision`, so the fractional part is carried rather than truncated.
  return sql`${DB_NOW_NAIVE} + make_interval(secs => ${retryAfterMs / 1000})`;
}
