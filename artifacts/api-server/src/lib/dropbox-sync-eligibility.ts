/**
 * When may a report's PDF be pushed to Dropbox?
 *
 * This is a pure function on purpose, and the reason is the whole shape of the
 * feature.
 *
 * `pnpm run test` has no Postgres: `vitest.config.ts` points `DATABASE_URL` at
 * `test_unused` and the route tests stub drizzle wholesale. An earlier design
 * put these timing rules in the sweeper's SQL `WHERE` clause with hard-coded
 * interval literals, which made the one part that has been wrong three times
 * the one part no test in this repo could execute. In a codebase whose recorded
 * recurring defect is a test whose name promises what its assertions never
 * check, that is the same failure with extra steps.
 *
 * So the SQL does coarse filtering (is this report behind, is it under the
 * failure cap, is a backoff pending, which one is oldest) and the decision that
 * carries the guarantees lives here, behind an injected clock.
 *
 *
 *  TIMELINE OF ONE REPORT
 *
 *  behind_since                                          behind_since + CEILING
 *  |                                                                          |
 *  v                                                                          v
 *  +--------------------------------------------------------------------------+
 *  ^        ^         ^                                                        ^
 *  edit     edit      edit ... each one moves updated_at forward               |
 *           |                                                                  |
 *           +-- updated_at + QUIET -----> eligible, if the PM ever stops       |
 *                                                                              |
 *                        and if they never stop, the ceiling fires here -------+
 *
 * Two rules, and the second exists only because the first one starves.
 *
 *  1. QUIET PERIOD, anchored on `updated_at`. Every revision bump stamps that
 *     column with the database clock (`routes/reports.ts:761`, `:932`, `:1069`),
 *     so a burst of corrections keeps pushing it forward and collapses into one
 *     upload. This is the rule that stops the general contractor's folder
 *     churning while a PM works.
 *
 *  2. CEILING, anchored on `behind_since`. A PM correcting a report more often
 *     than the quiet period would otherwise keep it out of Dropbox for ever,
 *     silently, and those are exactly the reports the GC most needs. The anchor
 *     MUST be the moment the report went behind, written by the sweeper on the
 *     first tick that observes it. Three earlier designs anchored it on
 *     something the edit itself moved (`not_before`) or on the last SUCCESS
 *     (`synced_at`), and both are the same bug: a deadline reset by the event it
 *     is timing.
 */

/**
 * How long the PM has to stop typing before a report is considered settled.
 *
 * Five minutes rather than the two it began as, and the reason is the client's
 * rather than ours: a report generates, the PM notices several small things
 * and fixes them one at a time, and two minutes was short enough that some of
 * those corrections landed after the contractor already had the document. The
 * mechanism did not change, only how long it waits.
 *
 * Nothing bypasses this window, and that is the cost of lengthening it. The
 * push control on the report screen answers `stuck` alone: a report waiting
 * here is `pending`, and `openapi.yaml` says why a control there is refused
 * rather than merely absent, which is that queued already means queued and a
 * button would do nothing while appearing to work. So five minutes is five
 * minutes for everybody, including a PM who has finished and wants it gone.
 */
export const SYNC_QUIET_PERIOD_MS = 5 * 60 * 1000;

/**
 * The longest a report may stay behind while somebody keeps editing it.
 *
 * Not a target, a backstop. A report that reaches this has been under
 * continuous edit for the whole window, and shipping the GC a slightly-mid-edit
 * document beats shipping them nothing at all.
 *
 * IT DID NOT MOVE WHEN THE QUIET PERIOD DID, and resisting the urge to scale
 * it is the point. These two numbers look like a pair with a ratio and are
 * not: the quiet period is a preference about churn, this one is a promise to
 * the general contractor. `dropbox-sync-store.ts` states it in those words,
 * that a report under continuous edit is delivered at least every ten minutes,
 * and calls it a success criterion rather than a compromise. Raising this to
 * keep some multiple of the quiet period would have renegotiated that promise
 * to twenty five minutes, silently, for exactly the reports a contractor is
 * most waiting on.
 *
 * What lengthening the quiet period really costs is that this rule answers for
 * a much larger population, and be careful stating the example, because the
 * obvious one is impossible. A PM who edits once at minute six is NOT rescued
 * by this rule: the quiet period already elapsed at minute five, the report was
 * delivered, and `recordSuccess` cleared the anchor, so minute six opens a
 * fresh behind-life. Reaching the ceiling takes at least one edit inside the
 * settling window, every time.
 *
 * The real cost, driven through this function at the 30 second tick: a PM
 * correcting a report every three or four minutes used to be delivered by the
 * quiet period once per correction, and is now delivered by this rule about
 * every 11 minutes. Over an hour at a three minute cadence that is 20 uploads
 * before and 5 after. Fewer deliveries of a half-corrected report is exactly
 * what the longer window was asked for; the wait is what it costs.
 *
 * `dropbox-sync-eligibility.test.ts` pins both values, because every other
 * test in the repository reads them as symbols and so stays green whatever
 * they say, including zero.
 */
export const SYNC_CEILING_MS = 10 * 60 * 1000;

export interface SyncEligibilityInput {
  /** `reports.updated_at`. Moves on every revision bump. */
  updatedAt: Date;
  /**
   * `report_dropbox_syncs.behind_since`. The sweeper's marking statement sets
   * this before the claim can select the row, so null here means that statement
   * did not run and something upstream is broken.
   */
  behindSince: Date | null;
  /** Injected. Never `new Date()` inside this module. */
  now: Date;
}

export type SyncEligibilityReason =
  /** Settled long enough. The normal path. */
  | "quiet-period-elapsed"
  /** Still being edited, and the ceiling has not been reached. */
  | "quiet-period"
  /** Edited continuously past the ceiling. Ship it anyway. */
  | "ceiling-reached"
  /** Settled, but with no anchor. Eligible, and worth a log line. */
  | "quiet-period-elapsed-without-anchor"
  /** Not settled, and with no anchor the ceiling cannot rescue it. */
  | "quiet-period-without-anchor";

export interface SyncEligibilityDecision {
  eligible: boolean;
  reason: SyncEligibilityReason;
}

/**
 * An Invalid Date is rejected as well as a non-Date, and that half matters
 * more. `new Date("nonsense")` IS a Date and does answer `.getTime()`, with
 * NaN, and every comparison against NaN is false: the quiet period would never
 * elapse and the ceiling would never fire, for ever, with no error. That is the
 * silent starvation this whole module exists to prevent, so it has to be loud.
 */
function assertDate(value: Date, field: string): void {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new TypeError(
      `decideSyncEligibility needs a valid Date for ${field}, got ${
        value instanceof Date ? "an Invalid Date" : typeof value
      }`,
    );
  }
}

/**
 * Returns a reason as well as a boolean, and that is not decoration.
 *
 * `ceiling-reached` appearing in the logs means somebody is editing a report
 * faster than it can be delivered, which is a real operational signal and is
 * invisible if this returns a bare boolean. It also makes the tests able to
 * assert WHICH rule fired, so a mutation that always returns true fails on the
 * reason rather than sneaking past a truthy assertion.
 */
export function decideSyncEligibility(
  input: SyncEligibilityInput,
): SyncEligibilityDecision {
  // Named, at the boundary, the way calendarDayAt does it. Not belt and braces
  // over the conversion in dropbox-sync-row.ts: that one is what makes these
  // Dates, and this one is what makes a future caller's mistake legible. The
  // production failure arrived as `input.now.getTime is not a function` from
  // inside the arithmetic, which says nothing about which value or which
  // statement produced it, and the store's SQL is hand written so a new column
  // read is a normal edit here.
  assertDate(input.now, "now");
  assertDate(input.updatedAt, "updatedAt");
  if (input.behindSince !== null) assertDate(input.behindSince, "behindSince");

  const now = input.now.getTime();

  // Subtraction rather than comparing against `now + QUIET`, so a clock that
  // has gone backwards (NTP correction, a restored database) yields a negative
  // elapsed time and reads as "not settled" rather than wrapping into "overdue".
  const settledFor = now - input.updatedAt.getTime();
  const quietElapsed = settledFor > SYNC_QUIET_PERIOD_MS;

  if (input.behindSince === null) {
    // The marking statement should have made this unreachable. Answer the quiet
    // period honestly rather than inventing an anchor, and name it so the runner
    // can log a row that should not exist. Silently doing the arithmetic anyway
    // would reinstate the starvation hole for exactly this row.
    return quietElapsed
      ? { eligible: true, reason: "quiet-period-elapsed-without-anchor" }
      : { eligible: false, reason: "quiet-period-without-anchor" };
  }

  if (quietElapsed) {
    return { eligible: true, reason: "quiet-period-elapsed" };
  }

  const behindFor = now - input.behindSince.getTime();
  if (behindFor > SYNC_CEILING_MS) {
    return { eligible: true, reason: "ceiling-reached" };
  }

  return { eligible: false, reason: "quiet-period" };
}
