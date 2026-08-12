/**
 * Reading a timestamp out of a raw `db.execute()` row, safely.
 *
 * THIS EXISTS BECAUSE OF A PRODUCTION OUTAGE, and the mechanism is not the one
 * the store's header used to describe.
 *
 * drizzle-orm's node-postgres driver installs its own `types.getTypeParser` on
 * the query config it hands to `pg`, and for `date`, `timestamp`, `timestamptz`
 * and `interval` that parser is the identity function: it returns the raw
 * string. drizzle does that because its own column mappers convert afterwards.
 * `db.execute()` with hand written SQL has no column mappers, so every
 * timestamp reaches the caller as a STRING while the surrounding code says
 * `as Date`. A cast is not a conversion and TypeScript checks neither at run
 * time.
 *
 * The result, live from 2026-08-11 to 2026-08-12: `decideSyncEligibility` threw
 * `input.now.getTime is not a function` on the first candidate the sweeper ever
 * had, every thirty seconds, and not one report was delivered. Nothing was
 * attributed to the report, because the throw happens before the claim, so the
 * failure counters stayed at zero and the report page told a project manager
 * "queued" for a delivery that could not happen.
 * `drizzle-raw-sql-types.test.ts` pins the driver behaviour itself, so a
 * dependency bump that changes it fails rather than silently restoring this.
 *
 * SO THE WIRE FORMAT IS A NUMBER, NOT A DATE AND NOT A STRING. The statements
 * select `EXTRACT(EPOCH FROM ...) * 1000` and this converts. Two reasons, and
 * the second is the one that matters:
 *
 *  - There is nothing to parse. Handing `new Date()` a string like
 *    `2026-08-12 20:39:15.064+00` relies on V8's tolerance for a format that is
 *    not ISO 8601, which the spec leaves implementation defined.
 *  - There is no timezone left in the value. A naive `timestamp` rendered as
 *    text carries no offset, and `new Date("2026-08-12 20:39:15.064")` is read
 *    as LOCAL time. West of UTC that makes the sweeper's arithmetic negative,
 *    the quiet period never elapses, the ceiling never fires and NOT ONE REPORT
 *    EVER SYNCS, silently. The client is in Houston, so `TZ=America/Chicago` is
 *    exactly the value somebody eventually sets, and it is the failure this
 *    whole area has now met twice.
 *
 * `AT TIME ZONE 'UTC'` on the column is still load bearing, and now for a
 * reason that is actually true: `EXTRACT(EPOCH FROM ...)` on a naive
 * `timestamp` reads it in the SESSION timezone, so the cast is what makes the
 * number an absolute instant rather than a wall clock reading.
 */

/**
 * Turn one `EXTRACT(EPOCH FROM ...) * 1000` column into a `Date`.
 *
 * Throws rather than returning an Invalid Date, and that is the whole point of
 * the function. An Invalid Date compares false against everything, so a bad
 * value would not stop the sweeper: it would make every report ineligible for
 * ever, with no error and no log line. That is the silent starvation this
 * module's header describes, and the loud version is strictly better.
 *
 * `pg` returns `numeric` (which is what multiplying a double by an integer
 * yields here) as a STRING to avoid losing precision, so `Number` is the
 * conversion rather than a defensive extra. Milliseconds since the epoch are
 * far inside the range a double represents exactly.
 *
 * @param value the raw column, whatever the driver handed back
 * @param column the column name, so a failure names the statement that produced it
 */
export function instantFromEpochMs(value: unknown, column: string): Date {
  if (typeof value !== "number" && typeof value !== "string") {
    throw new TypeError(
      `${column} should be epoch milliseconds from the database, got ${typeof value}`,
    );
  }

  const ms = Number(value);
  if (!Number.isFinite(ms)) {
    throw new TypeError(
      `${column} is not a finite number of milliseconds: ${String(value)}`,
    );
  }

  const instant = new Date(ms);
  if (Number.isNaN(instant.getTime())) {
    throw new TypeError(`${column} is outside the range of a Date: ${ms}`);
  }
  return instant;
}

/**
 * The same, for a column that is legitimately null.
 *
 * `behind_since` is the only one: null there means the marking statement did
 * not run, which the runner reports rather than papers over. Null is passed
 * through; anything else goes through the checks above, so a null-tolerant
 * column does not become a hole where a bad value is read as "absent".
 */
export function nullableInstantFromEpochMs(
  value: unknown,
  column: string,
): Date | null {
  return value === null || value === undefined
    ? null
    : instantFromEpochMs(value, column);
}

/**
 * One raw candidate row, mapped.
 *
 * IT LIVES HERE RATHER THAN INSIDE `listCandidates` SO THAT A TEST CAN REACH
 * IT, which is the store's own stated principle applied to the one part of it
 * that does not need a database. Nothing in `pnpm run test` imports
 * `dropbox-sync-store.ts`, so while this mapping lived there, putting `as Date`
 * back compiled, shipped, and reproduced the outage with all 900 api-server
 * tests green. Measured by mutation on 2026-08-12, not assumed: only the manual
 * PGlite gate caught it, and a manual gate is not a gate on a Tuesday.
 *
 * Typed against `unknown` values on purpose. The row comes from hand written
 * SQL, so there is no schema to trust and every field is checked or converted
 * rather than asserted into shape.
 */
export interface RawCandidateRow {
  [column: string]: unknown;
}

export interface MappedCandidate {
  reportId: number;
  reportRevision: number;
  projectId: number;
  reportUpdatedAt: Date;
  behindSince: Date | null;
  dropboxPath: string | null;
  projectName: string;
  permanentFailures: number;
  transientFailures: number;
}

export function mapCandidateRow(row: RawCandidateRow): MappedCandidate {
  return {
    reportId: Number(row["report_id"]),
    reportRevision: Number(row["report_revision"]),
    projectId: Number(row["project_id"]),
    reportUpdatedAt: instantFromEpochMs(
      row["report_updated_at_ms"],
      "report_updated_at",
    ),
    behindSince: nullableInstantFromEpochMs(
      row["behind_since_ms"],
      "behind_since",
    ),
    dropboxPath: (row["dropbox_path"] as string | null) ?? null,
    projectName: String(row["project_name"]),
    permanentFailures: Number(row["permanent_failures"]),
    transientFailures: Number(row["transient_failures"]),
  };
}

/**
 * The clock the runner measures everything against.
 *
 * Separate from the rows because the empty case is not an error: an empty batch
 * is the idle path and the runner returns before reading this, so falling back
 * to the process clock there is honest rather than a guess. With rows present
 * there is a database clock and using anything else would compare two clocks.
 */
export function candidateBatchNow(rows: RawCandidateRow[]): Date {
  const first = rows[0];
  return first === undefined
    ? new Date()
    : instantFromEpochMs(first["db_now_ms"], "db_now");
}
