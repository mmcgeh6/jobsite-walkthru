// Type-only, so it is erased at build time and creates no runtime cycle with
// the store that imports this module. One declaration of the candidate shape,
// kept where its per-field documentation already lives; a second copy here
// would have to be maintained by hand, and structural typing would not flag a
// field added to only one of them.
import type { QueueHealthReading, SyncCandidate } from "./dropbox-sync-store";
// A VALUE import, and deliberately so. This is the one column name the
// statement and this mapper must agree on, and nothing else in the repository
// compares the two spellings: the gate executes the statement without ever
// running this file, and the runner tests set the field by hand without ever
// running the statement. Sharing the constant turns a rename on one side alone
// from a sweeper that stops delivering into a compile error.
import { DELIVERY_DESCRIPTION_VOUCHED } from "./dropbox-sync-sql";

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

  // A FINITE CHECK IS NOT ENOUGH, and this repo has met the same gap before.
  // `Number` is not a decimal parser: it maps "" and "   " and "\n" to 0, and
  // accepts "0x10" and "1e3". Every one of those is finite, so a `isFinite`
  // guard alone lets an empty column through as 1970-01-01. That value does
  // not throw anywhere downstream, it just makes the sweeper's arithmetic
  // absurd in whichever direction the empty column sat: an empty `db_now`
  // makes every report ineligible for ever, and an empty `updated_at` makes
  // one instantly eligible and uploads it mid-edit.
  //
  // Same rule and same reason as `integerParams` in
  // `middlewares/validate-query.ts`, which rejects exactly this set for
  // exactly this reason. Plain decimals only, with the fraction `EXTRACT`
  // actually emits.
  if (typeof value === "string" && !/^-?\d+(\.\d+)?$/.test(value.trim())) {
    throw new TypeError(
      `${column} is not a plain decimal number of milliseconds: ${JSON.stringify(value)}`,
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
 * not run, which the runner reports rather than papers over.
 *
 * NULL AND `undefined` ARE NOT THE SAME ANSWER HERE, and treating them as one
 * reopens the hole this function claims to close. `pg` returns `null` for a
 * SQL NULL and never `undefined`; `undefined` means the COLUMN WAS NOT IN THE
 * ROW, which happens when somebody edits the statement and renames or drops
 * the alias. Folding it into null would read a missing column as "no anchor",
 * which is the one value the ceiling rule can never fire on, so the report
 * would be starved for ever by a typo. The sibling column throws in that case;
 * so does this one now.
 */
export function nullableInstantFromEpochMs(
  value: unknown,
  column: string,
): Date | null {
  if (value === undefined) {
    throw new TypeError(
      `${column} was not in the row at all; the statement no longer selects it`,
    );
  }
  return value === null ? null : instantFromEpochMs(value, column);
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

/**
 * A whole number column, checked rather than coerced.
 *
 * `Number(undefined)` is NaN, and NaN travels: `reportId` reaches
 * `store.claim`, where `WHERE report_id = NaN` matches nothing and the tick
 * reports a lost race rather than a broken statement.
 */
export function wholeNumber(value: unknown, column: string): number {
  if (typeof value !== "number" && typeof value !== "string") {
    throw new TypeError(`${column} should be a number, got ${typeof value}`);
  }
  // The same plain-decimal test the timestamps get, and for the same reason.
  // An earlier version of this function used `Number(value.trim())` plus
  // `Number.isInteger`, which exempted it from the rule its own file enforces
  // seventy lines above: "" and "   " are 0, "0x10" is 16, "1e3" is 1000, and
  // all three are integers. These are the fields that decide WHICH report is
  // uploaded and WHICH folder it lands in.
  if (typeof value === "string" && !/^-?\d+$/.test(value.trim())) {
    throw new TypeError(
      `${column} is not a plain whole number: ${JSON.stringify(value)}`,
    );
  }
  const n = Number(value);
  if (!Number.isInteger(n)) {
    throw new TypeError(`${column} is not a whole number: ${String(value)}`);
  }
  return n;
}

/**
 * A whole number column that is legitimately null.
 *
 * `pdf_revision` is the case: null means no render has ever completed for the
 * report. Same split as `nullableInstantFromEpochMs` and for the same reason,
 * so a dropped alias throws instead of reading as "never rendered".
 */
export function nullableWholeNumber(
  value: unknown,
  column: string,
): number | null {
  if (value === undefined) {
    throw new TypeError(
      `${column} was not in the row at all; the statement no longer selects it`,
    );
  }
  return value === null ? null : wholeNumber(value, column);
}

/**
 * A text column, checked rather than stringified.
 *
 * `String(undefined)` is the five characters `undefined`, and this one is not
 * cosmetic: `projectName` is half of the Dropbox folder name, so a dropped
 * alias would create a folder called `undefined-8` in the client's own
 * storage, silently, and the sweeper would report success.
 */
function text(value: unknown, column: string): string {
  if (typeof value !== "string") {
    throw new TypeError(`${column} should be text, got ${typeof value}`);
  }
  return value;
}

/**
 * A text column that is legitimately null.
 *
 * Four columns now: `synced_layout_version` and `pdf_layout_version`, where
 * null means the renderer behind those bytes is unknown, and
 * `synced_project_name` and `pdf_project_name`, where null means the jobsite
 * name printed on them is unknown. In every case the cause is the same, either
 * nothing has been uploaded or the file predates the column.
 *
 * Same undefined-versus-null split as the two numeric siblings above, and here
 * the consequence is the sharpest. These values are compared as a SET to decide
 * whether the client already holds this exact file; a dropped alias arriving as
 * undefined would compare equal to nothing and make every report look like it
 * had something new to send, for ever, which is the churn against the client's
 * own storage that these columns were added to prevent.
 */
export function nullableText(value: unknown, column: string): string | null {
  if (value === undefined) {
    throw new TypeError(
      `${column} was not in the row at all; the statement no longer selects it`,
    );
  }
  return value === null ? null : text(value, column);
}

/**
 * A boolean column, converted rather than coerced, and NULL is a fault here.
 *
 * The failure direction is what makes this the strictest converter in the file.
 * `delivery_description_vouched` gates the runner's settle branch, so anything
 * that makes it falsy makes EVERY candidate look unvouched: nothing ever
 * settles, and the sweeper renders and overwrites the general contractor's
 * entire delivered archive every thirty seconds, for ever, with a green suite.
 * `Boolean(row[...])`, `as boolean` and `?? false` all do exactly that when the
 * alias is dropped and the value arrives as `undefined`.
 *
 * NULL THROWS TOO, and that is not the usual reflex. The expression producing
 * this column is built to be TOTAL: `IS NOT NULL` and `IS NOT DISTINCT FROM`
 * are both two-valued, so the conjunction cannot be NULL. A null arriving here
 * means somebody rewrote it into a form with three-valued logic, which is a fact
 * about the statement rather than about this row, so it fails loudly instead of
 * being read as "not vouched" and silently disabling every settle.
 */
export function boolean(value: unknown, column: string): boolean {
  if (value === undefined) {
    throw new TypeError(
      `${column} was not in the row at all; the statement no longer selects it`,
    );
  }
  if (typeof value !== "boolean") {
    throw new TypeError(
      `${column} should be a boolean, got ${value === null ? "null" : typeof value}`,
    );
  }
  return value;
}

export function mapCandidateRow(row: RawCandidateRow): SyncCandidate {
  const dropboxPath = row["dropbox_path"];
  if (dropboxPath !== null && typeof dropboxPath !== "string") {
    throw new TypeError(
      `dropbox_path should be text or null, got ${typeof dropboxPath}`,
    );
  }

  return {
    reportId: wholeNumber(row["report_id"], "report_id"),
    reportRevision: wholeNumber(row["report_revision"], "report_revision"),
    projectId: wholeNumber(row["project_id"], "project_id"),
    reportUpdatedAt: instantFromEpochMs(
      row["report_updated_at_ms"],
      "report_updated_at",
    ),
    behindSince: nullableInstantFromEpochMs(
      row["behind_since_ms"],
      "behind_since",
    ),
    dropboxPath,
    projectName: text(row["project_name"], "project_name"),
    permanentFailures: wholeNumber(
      row["permanent_failures"],
      "permanent_failures",
    ),
    transientFailures: wholeNumber(
      row["transient_failures"],
      "transient_failures",
    ),
    syncedRevision: nullableWholeNumber(
      row["synced_revision"],
      "synced_revision",
    ),
    syncedLayoutVersion: nullableText(
      row["synced_layout_version"],
      "synced_layout_version",
    ),
    syncedProjectName: nullableText(
      row["synced_project_name"],
      "synced_project_name",
    ),
    deliveryDescriptionVouched: boolean(
      row[DELIVERY_DESCRIPTION_VOUCHED],
      DELIVERY_DESCRIPTION_VOUCHED,
    ),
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

/**
 * The watchdog's single row, mapped.
 *
 * Here rather than in the store for the reason the whole module exists: nothing
 * under `pnpm run test` can import `dropbox-sync-store.ts`, so a conversion
 * written inline there is a conversion no assertion reaches, and putting
 * `as Date` back into one of those is what took delivery down for a day.
 *
 * THE TWO COUNTS COME BACK AS STRINGS. `count(*)` is `bigint`, and `pg` hands
 * `bigint` over as text rather than risk a silent precision loss above 2^53. So
 * `as number` compiles, does not throw, and makes `serviceableCount + 1` read
 * `"31"`: the alarm then reports a queue depth that is a lie in a shape nothing
 * else in the pipeline would catch. `wholeNumber` converts and refuses anything
 * that is not a plain decimal.
 *
 * `row` is typed as possibly missing on purpose. The statement is written to
 * return exactly one row always, and this is the assertion of that rather than
 * a defence against it: if the statement is ever edited into one that can
 * return none, this throws with a sentence naming the cause instead of handing
 * the watchdog an object full of undefined that its own catch would swallow.
 */
export function mapQueueHealthRow(
  row: Record<string, unknown> | undefined,
): QueueHealthReading {
  if (row === undefined) {
    throw new TypeError(
      "the queue health statement returned no row; it is written to return one always, including when nothing is behind",
    );
  }
  return {
    headReportId: nullableWholeNumber(row["head_report_id"], "head_report_id"),
    headBehindSince: nullableInstantFromEpochMs(
      row["head_behind_since_ms"],
      "head_behind_since_ms",
    ),
    // Null for a report never delivered, which is an ordinary state and not an
    // error. Same split as the anchor: `undefined` still throws, because that
    // means the alias was dropped from the statement.
    headSyncedAt: nullableInstantFromEpochMs(
      row["head_synced_at_ms"],
      "head_synced_at_ms",
    ),
    oldestReportId: nullableWholeNumber(
      row["oldest_report_id"],
      "oldest_report_id",
    ),
    oldestSyncedAt: nullableInstantFromEpochMs(
      row["oldest_synced_at_ms"],
      "oldest_synced_at_ms",
    ),
    behindCount: wholeNumber(row["behind_count"], "behind_count"),
    serviceableCount: wholeNumber(
      row["serviceable_count"],
      "serviceable_count",
    ),
    undeliverableCount: wholeNumber(
      row["undeliverable_count"],
      "undeliverable_count",
    ),
    // `instantFromEpochMs`, NOT `wholeNumber`, and the difference is not style.
    // `EXTRACT(EPOCH FROM now()) * 1000` carries the sub-millisecond fraction
    // Postgres keeps, so the value arrives as "1787975643123.456" and the
    // whole-number check rejects it outright. Every read of a clock in this
    // module goes through the converter that expects that fraction; only the
    // two `count(*)` columns are whole, and those are bigint text.
    now: instantFromEpochMs(row["now_ms"], "now_ms"),
  };
}
