import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { describe, expect, it } from "vitest";

/**
 * A SOURCE SCAN, because the module it guards cannot be imported.
 *
 * `dropbox-sync-store.ts` pulls in `@workspace/db`, which opens a Postgres pool
 * at module load, so nothing under `pnpm run test` can execute a line of it.
 * That is not a small gap: it is exactly where the last outage lived. A cast
 * that turned out not to be a conversion shipped from that file, ran in
 * production for a day, and left the type checker, all 939 api-server tests and
 * the manual PGlite gate green while the sweeper delivered nothing.
 *
 * This file exists because the same hole reopened in the fix for that outage.
 * Review proved by mutation that putting `retryAfter: new Date(Date.now() + ms)`
 * back into the store, a literal restoration of the defect the fix removed,
 * passed `tsc --noEmit` and every test in the api-server package. The only thing
 * that caught it was the manual gate's own source grep, which needs PGlite
 * installed, is not in CI, and exits before reaching the grep when PGlite is
 * absent.
 *
 * So the guard moves to where CI runs it. A text scan is a blunt instrument and
 * it is the right one here: the property being held is "this column is never
 * assigned a value computed by this process", which is a property of the source
 * rather than of any behaviour a fake store could exercise.
 */

const STORE = fileURLToPath(
  new URL("./dropbox-sync-store.ts", import.meta.url),
);
const source = readFileSync(STORE, "utf8");

/**
 * Every `retryAfter:` assignment in the file, with its value expression.
 *
 * Deliberately naive: it takes the rest of the line. No assignment in the store
 * wraps today, so the continuation lookahead is defensive rather than exercised;
 * an earlier version of this comment justified it by naming a ternary in
 * `release` that had already been removed, which is precisely the class of
 * wrong-comment this diff fixes elsewhere. A parser would be more precise and
 * would also be a second thing to keep correct; the count assertion below is
 * what stops the regex silently matching nothing.
 */
function retryAfterAssignments(): string[] {
  const lines = source.split("\n");
  const found: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const match = /^\s*retryAfter:\s*(.*)$/.exec(lines[i]);
    if (!match) continue;
    let value = match[1];
    // Prettier wraps a long value onto the following line, leaving `retryAfter:`
    // alone on its own. Take what follows so the scan sees the expression rather
    // than an empty string, which would pass every assertion below.
    if (value.trim() === "") value = lines[i + 1] ?? "";
    found.push(value.trim().replace(/,$/, ""));
  }
  return found;
}

/**
 * Every RAW SQL write to the column, which the object-literal scan cannot see.
 *
 * Not hypothetical: `claim` already writes `SET retry_after = ...` in a raw
 * statement, so that spelling is established precedent in this very file. A red
 * team proved by mutation that adding a `db.execute(sql`UPDATE ... SET
 * retry_after = ${new Date(...)}`)` to `release`, a literal restoration of the
 * defect this card removes, left the scan below at 4/4 green and `tsc` clean.
 */
function rawRetryAfterWrites(): string[] {
  return source
    .split("\n")
    .filter((line) => /SET\s+retry_after\s*=/.test(line))
    .map((line) => line.trim());
}

describe("the sweeper's store never computes a retry time in this process", () => {
  it("finds every retryAfter assignment, so the scan cannot pass by matching nothing", () => {
    // The count is the instrument check. A rename, a reformat or a bad regex
    // would otherwise make this whole file a green no-op, which is the failure
    // mode a source scan is most prone to.
    const assignments = retryAfterAssignments();
    expect(assignments.length).toBeGreaterThanOrEqual(5);
  });

  it("assigns retryAfter only from the database clock, or null", () => {
    for (const value of retryAfterAssignments()) {
      const clearsIt = value === "null";
      const anchoredByHelper = value.includes("retryAfterFromDbNow(");
      const anchoredInline = value.includes("DB_NOW_NAIVE");
      expect(
        clearsIt || anchoredByHelper || anchoredInline,
        `retry_after is being written from an expression that is neither null nor anchored on the database clock: ${value}`,
      ).toBe(true);
    }
  });

  it("never builds a retry time from this process's clock", () => {
    // The mutation this file was written for. `new Date(Date.now() + ms)` and
    // `new Date(now.getTime() + ms)` are both instants computed here, and both
    // are already stale by the time the write lands.
    for (const value of retryAfterAssignments()) {
      expect(value).not.toMatch(/new Date|Date\.now|getTime\(\)/);
    }
  });

  it("finds the raw-SQL writes too, so that spelling is not a way around this", () => {
    // Two today: `claim` takes the lease, and `clearDeepTransientBackoff`
    // clears one. The count is the instrument check again: a rename of the
    // column or a reformat that splits the SET onto its own line would
    // otherwise silently reduce this whole scan to nothing.
    expect(rawRetryAfterWrites().length).toBeGreaterThanOrEqual(2);
  });

  it("anchors every raw-SQL write on the database clock, or clears it outright", () => {
    for (const line of rawRetryAfterWrites()) {
      // `NULL` is admitted for exactly the reason the object-literal scan above
      // admits `null`, and the two arms saying different things was an
      // inconsistency rather than a rule: the property being held is "this
      // column is never assigned an instant COMPUTED BY THIS PROCESS", and
      // clearing the column computes nothing. Anything that is not a clear
      // still has to name the database clock.
      const clearsIt = /=\s*NULL\b/i.test(line);
      expect(
        clearsIt ||
          line.includes("DB_NOW_NAIVE") ||
          line.includes("retryAfterFromDbNow"),
        `a raw statement writes retry_after from something other than the database clock: ${line}`,
      ).toBe(true);
      expect(line).not.toMatch(/new Date|Date\.now|getTime\(\)/);
    }
  });

  it("takes a duration at both write boundaries, never a Date", () => {
    // The signatures are the structural half of the guarantee: a caller cannot
    // pass a stale clock reading because it cannot pass a clock reading.
    // Whitespace-insensitive, because prettier decides on its own whether a
    // signature fits on one line, and a reformat must not be able to disarm
    // this. The first version of these two patterns assumed the wrapped shape
    // and went red the moment prettier collapsed `release` onto one line.
    const flat = source.replace(/\s+/g, " ");
    expect(flat).toContain(
      "async function recordTransientFailure( reportId: number, message: string, retryAfterMs: number, )",
    );
    expect(flat).toContain(
      "async function release(reportId: number, retryAfterMs: number)",
    );
    expect(source).not.toMatch(/retryAfter(Ms)?[:?]* *: *Date/);
  });
});

/**
 * The two renderer columns, held to their separate jobs.
 *
 * Same instrument and same reason as the scan above: this module cannot be
 * imported, so the only reachable question is what its source says. Both of
 * these were found unguarded by a mutation battery, one of them silently.
 */
describe("the renderer columns keep their separate jobs", () => {
  it("records the delivered renderer from the file, never from this process", () => {
    // The whole value of `synced_layout_version` is that it describes the bytes
    // the general contractor received. A declined rebuild uploads the OLDER
    // file, so stamping `PDF_LAYOUT_VERSION` here would record a rendering
    // nobody was ever sent, and the next genuine improvement would then be
    // suppressed as already delivered.
    const assignment = /syncedLayoutVersion:\s*([^\n,]*)/g;
    const values = [...source.matchAll(assignment)].map((m) => m[1].trim());

    // The scan finding nothing must not read as a pass. This is the failure
    // mode the sibling scan above already carries a guard for.
    expect(values.length).toBeGreaterThanOrEqual(1);
    for (const value of values) {
      expect(
        value,
        `synced_layout_version is assigned ${value}, which is not the value read back from the file`,
      ).not.toMatch(/PDF_LAYOUT_VERSION/);
    }
  });

  it("clears the attempted-build memo on every success", () => {
    // A memo that outlives the question it answered can only suppress an
    // attempt, and the thing it would suppress is a client deliverable. The
    // mutant is deleting this one line: it changes nothing any behaviour test
    // in this package can observe, because none of them can execute this
    // module.
    const body = source.slice(
      source.indexOf("async function recordSuccess("),
      source.indexOf("async function recordRenderAttempt("),
    );
    expect(body).toContain("async function recordSuccess(");
    expect(body).toContain("renderAttemptedLayoutVersion: null,");
  });

  it("writes the attempted-build memo from this process, which is the one place that is right", () => {
    // The mirror of the first assertion, and the pair is what makes either of
    // them mean anything. This column records WHO LOOKED, so the running build
    // is the correct value here and the wrong value ten lines earlier.
    const body = source.slice(
      source.indexOf("async function recordRenderAttempt("),
    );
    expect(body).toMatch(/renderAttemptedLayoutVersion:\s*layoutVersion,/);
  });
});
