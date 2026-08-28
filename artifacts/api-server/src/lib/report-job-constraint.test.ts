import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { describe, it, expect } from "vitest";
import { PgDialect, getTableConfig } from "drizzle-orm/pg-core";
import {
  reportJobsTable,
  REPORT_JOB_FAILED_HOLDS_NO_REPORT,
} from "@workspace/db";

/**
 * The check that says a row recorded as failed holds no report, as SQL, and the
 * migration that installs it.
 *
 * THIS IS THE ONLY THING IN CI THAT SEES THIS CONSTRAINT AT ALL, which is why
 * it exists rather than leaving the whole rule to the manual gate. `pnpm test`
 * runs against a recording fake that renders no SQL and refuses nothing, and
 * the gate that really executes the refusal needs a database this repository
 * deliberately does not carry, so nobody is required to run it. Without this
 * file every one of these merges green: `AND` where `OR` was meant, a
 * biconditional in place of the implication, a migration whose statement does
 * not match the declaration, a declaration deleted without regenerating, and a
 * migration that lost its repair. Render's `preDeployCommand` is otherwise the
 * first mandatory execution against a real database, and that is production.
 *
 * Neither half needs a database. `PgDialect.sqlToQuery` renders, and the
 * migration is read off disk, which is the criterion CLAUDE.md gives for
 * putting a guarantee in vitest rather than in a manual gate.
 *
 * ASSERTING THE RENDERED TEXT WHOLE, not a substring of it. `toContain` cannot
 * tell an implication from a biconditional, and the biconditional is the exact
 * mistake available here: the rotation pair two tables over is written that
 * way, so a reader copying the nearest example reaches for `=` between the two
 * halves. That predicate forbids every queued and running row and, worse,
 * forbids `running` WITH a report, which is the state every successful report
 * passes through. It would refuse all of them rather than the bad one.
 *
 * What this file cannot do is prove the database ENFORCES it. Only the SQL gate
 * executes the refusal, and section 15 there is what does it.
 */

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../../..",
);
const DRIZZLE = path.join(REPO_ROOT, "lib/db/drizzle");

/**
 * The migration, found through the JOURNAL rather than by name.
 *
 * drizzle picks migrations by journal entry and never by scanning the
 * directory, so a file present but unlisted is a file that never runs. Reading
 * it this way means a test that finds the statement has also proved the
 * migration is one production will apply. It also refuses rather than skipping:
 * a lookup that quietly found nothing would report green about a rule that had
 * been deleted, which is the failure this whole file exists to prevent.
 */
function constraintMigration(): string {
  const journal = JSON.parse(
    fs.readFileSync(path.join(DRIZZLE, "meta/_journal.json"), "utf8"),
  ) as { entries: { tag: string }[] };
  const listed = journal.entries.map((e) => e.tag);
  const tag = listed.find((t) =>
    t.endsWith("report_job_failed_holds_no_report"),
  );
  if (tag === undefined) {
    throw new Error(
      `no migration for this constraint is listed in the journal; listed: ${listed.join(", ")}`,
    );
  }
  return fs.readFileSync(path.join(DRIZZLE, `${tag}.sql`), "utf8");
}

/**
 * The migration with its comments removed.
 *
 * Every claim below is about a STATEMENT, and this file's comments quote the
 * statements they explain. Searching the raw text would let a rule pass on the
 * strength of the paragraph describing it, which is a green test measuring
 * prose.
 */
function statements(): string {
  return constraintMigration()
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("--"))
    .join("\n");
}

describe("the check that a failed report job holds no report", () => {
  const checks = getTableConfig(reportJobsTable).checks;
  const declared = checks.find(
    (c) => c.name === REPORT_JOB_FAILED_HOLDS_NO_REPORT,
  );

  it("is declared on the table, under the name both readers match on", () => {
    // The runner recognises the violation by name and the gate asserts by name,
    // so a rename that reached only the schema would leave both of them looking
    // for something nothing raises, silently.
    expect(declared).toBeDefined();
    expect(REPORT_JOB_FAILED_HOLDS_NO_REPORT).toBe(
      "report_jobs_failed_holds_no_report",
    );
  });

  it("is an implication, and admits `running` holding a report", () => {
    const { sql: text } = new PgDialect().sqlToQuery(declared!.value);
    expect(text).toBe(
      `"report_jobs"."status" <> 'failed' OR "report_jobs"."report_id" IS NULL`,
    );
  });

  it("is installed by a migration the journal lists, with the same predicate", () => {
    const sql = statements();
    // The name, and the whole predicate. A migration carrying a DIFFERENT
    // predicate from the declaration is the drift nothing else can see: the
    // snapshot would agree with the schema while production ran the other one.
    expect(sql).toContain(
      `ALTER TABLE "report_jobs" ADD CONSTRAINT "${REPORT_JOB_FAILED_HOLDS_NO_REPORT}"` +
        ` CHECK ("report_jobs"."status" <> 'failed' OR "report_jobs"."report_id" IS NULL);`,
    );
  });

  it("repairs any violating row, WHOLE, before it adds the constraint", () => {
    const sql = statements();
    // THE STATEMENT WHOLE, not its prefix. Pinning only
    // `SET "status" = 'succeeded'` let the repair lose the other three columns
    // with every test still green: measured, dropping `"error" = NULL` left
    // 5 of 5 passing while a repaired row would go on telling the PM to upload
    // the walkthrough again. Each column is here because the running code's two
    // promotion arms write it, and a repair that writes a subset is a repair
    // that leaves rows unlike every other row in that state.
    expect(sql).toContain(
      `UPDATE "report_jobs"\n` +
        `   SET "status" = 'succeeded',\n` +
        `       "stage" = NULL,\n` +
        `       "error" = NULL,\n` +
        `       "updated_at" = (clock_timestamp() AT TIME ZONE 'UTC')\n` +
        ` WHERE "status" = 'failed' AND "report_id" IS NOT NULL;`,
    );
    // ORDER, separately. The repair after the constraint is a repair that never
    // runs: the ALTER fails first and rolls the migration back, which fails the
    // deploy and leaves production on the old image.
    const repair = sql.indexOf(`UPDATE "report_jobs"`);
    const add = sql.indexOf("ADD CONSTRAINT");
    expect(repair).toBeGreaterThan(-1);
    expect(add).toBeGreaterThan(-1);
    expect(repair).toBeLessThan(add);
  });

  it("bounds the lock BEFORE taking it, at a timeout that is not zero", () => {
    const sql = statements();
    // PRESENCE IS NOT THE CLAIM, and asserting only presence is how this test
    // measured nothing. Two mutations were run against the earlier version and
    // both left 5 of 5 green: moving the SET LOCAL after the ALTER, which
    // bounds nothing because the lock is already taken, and setting it to '0',
    // which is Postgres for wait for ever while still containing the substring.
    const setLocal = sql.indexOf("SET LOCAL lock_timeout");
    const lockTable = sql.indexOf(`LOCK TABLE "report_jobs"`);
    const repair = sql.indexOf(`UPDATE "report_jobs"`);
    expect(setLocal).toBeGreaterThan(-1);
    expect(setLocal).toBeLessThan(lockTable);
    expect(setLocal).toBeLessThan(repair);
    expect(sql).toContain(`SET LOCAL lock_timeout = '5s';`);
  });

  it("hands the timeout back, so a migration applied after it does not inherit one", () => {
    const sql = statements();
    // Every pending migration shares one transaction, so `SET LOCAL` outlives
    // this file. A 0022 in the same release, or any fresh-database replay, would
    // otherwise run its own DDL under a five second bound it never declared and
    // fail naming the wrong file. The lock cannot be handed back the same way,
    // which the migration says rather than works around.
    const reset = sql.indexOf("SET LOCAL lock_timeout = DEFAULT;");
    const add = sql.indexOf("ADD CONSTRAINT");
    expect(reset).toBeGreaterThan(-1);
    expect(reset).toBeGreaterThan(add);
  });

  it("takes the table lock before the repair, so no row can slip between them", () => {
    const sql = statements();
    // The transaction is READ COMMITTED, so the repair and the constraint's
    // validation scan read two different snapshots. A violating row committed
    // between them is unrepaired and fails the ALTER, which is the exact
    // outcome the repair exists to prevent. Holding ACCESS EXCLUSIVE from
    // before the repair closes the window.
    const lockTable = sql.indexOf(
      `LOCK TABLE "report_jobs" IN ACCESS EXCLUSIVE MODE;`,
    );
    const repair = sql.indexOf(`UPDATE "report_jobs"`);
    expect(lockTable).toBeGreaterThan(-1);
    expect(lockTable).toBeLessThan(repair);
  });
});
