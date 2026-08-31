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

/**
 * The `.set({...})` object of `recordSuccess`, as one normalised string.
 *
 * A SECOND PROPERTY IN THE SAME FILE, and it is here for the same reason the
 * first one is: nothing under `pnpm run test` can execute a line of the store,
 * and the manual PGlite gate never calls `recordSuccess` at all, so this write
 * is reachable by no assertion anywhere in the repository.
 *
 * MEASURED, not feared. Deleting the bare `syncedProjectName,` line from that
 * object, while leaving the parameter in the signature so it is still declared
 * and still passed, exits `tsc --noEmit` clean and passes all 1641 api-server
 * tests and the gate. In production that is the exact loop the runner's guard
 * exists to prevent: the row keeps the name it was delivered under, the
 * eligibility clause stays true for ever, and the general contractor's document
 * is re-rendered and overwritten every thirty seconds.
 *
 * The runner has a source scan of its own and it cannot see this: it reads the
 * CALL SITE, and a value that is declared, passed and then dropped on the floor
 * is indistinguishable from one that is stored. A declaration is not a write.
 */
function recordSuccessSetObject(): string {
  const marker = "async function recordSuccess(";
  const start = source.indexOf(marker);
  expect(start, "recordSuccess is gone from the store").toBeGreaterThan(-1);

  const setAt = source.indexOf(".set({", start);
  expect(
    setAt,
    "recordSuccess no longer writes through .set({...})",
  ).toBeGreaterThan(-1);

  // Walk to the matching brace rather than to the next `}`, because the object
  // contains nested calls with braces of their own.
  let depth = 0;
  for (let i = source.indexOf("{", setAt); i < source.length; i++) {
    if (source[i] === "{") depth++;
    else if (source[i] === "}") {
      depth--;
      if (depth === 0) {
        return source
          .slice(setAt, i + 1)
          .replace(/\/\*[\s\S]*?\*\//g, "")
          .replace(/\/\/[^\n]*/g, "")
          .replace(/\s+/g, " ");
      }
    }
  }
  throw new Error("unbalanced braces walking recordSuccess's .set object");
}

/**
 * The KEYS of that object, as exact identifiers.
 *
 * A `toContain` over the raw text is not good enough here and that is MEASURED,
 * not fastidious. Every described column now has a stamp whose name STARTS WITH
 * the column's own name, so `syncedProjectNameAt: deliveredAt,` contains the
 * string `syncedProjectName`. A substring check therefore passes for an object
 * that has stopped writing the value entirely and writes only its stamp, which
 * is the worst state this mechanism has: the row reads VOUCHED FOR A STALE
 * VALUE, which is strictly worse than the defect the stamps were added to fix.
 *
 * A mutation battery found exactly that. Deleting the bare `syncedProjectName,`
 * line left every assertion below green; the matching deletion on the layout
 * axis was caught only by an unrelated test next door, which is luck rather
 * than coverage.
 */
function recordSuccessSetKeys(): Set<string> {
  const setObject = recordSuccessSetObject();
  const keys = new Set<string>();
  for (const match of setObject.matchAll(
    /(?:[{,])\s*([A-Za-z_$][\w$]*)\s*(?=[:,}])/g,
  )) {
    keys.add(match[1]);
  }
  return keys;
}

describe("what the store records as delivered", () => {
  it("writes every part of the delivered set, not just the ones with a test", () => {
    const keys = recordSuccessSetKeys();

    // Each of these is a column whose absence is silent: the row simply keeps
    // its previous value, which reads as a truthful record of a delivery that
    // never carried it.
    for (const column of [
      "syncedRevision",
      "syncedLayoutVersion",
      "syncedProjectName",
      // The STAMPS, and they are in this list rather than only in the one
      // below because the omission is silent in the OPPOSITE direction and is
      // strictly worse than the defect they were added to fix. A value written
      // without its stamp reads as unvouched, which is loud and heals. A stamp
      // written without its value reads as VOUCHED FOR A STALE VALUE, which is
      // the wrong answer this whole mechanism exists to make impossible,
      // shipped as its own fix.
      "syncedLayoutVersionAt",
      "syncedProjectNameAt",
    ]) {
      expect(
        [...keys].sort(),
        `recordSuccess no longer writes ${column}; the row will keep its old value and the eligibility clause will stay true for ever`,
      ).toContain(column);
    }
  });

  it("reads the keys as identifiers, so a longer name cannot stand in for a shorter one", () => {
    // The instrument check for the parser above. If the regex matched nothing,
    // or matched whole lines, every assertion in this describe would pass by
    // finding nothing to contradict it.
    const keys = recordSuccessSetKeys();

    expect(keys.size).toBeGreaterThan(8);
    expect(keys.has("syncedProjectName")).toBe(true);
    expect(keys.has("syncedProjectNameAt")).toBe(true);
    // Both present AND distinct: the pair is what the substring form conflated.
    expect(keys.has("syncedLayoutVersion")).toBe(true);
    expect(keys.has("syncedLayoutVersionAt")).toBe(true);
    // And it is not simply accepting anything it is asked about.
    expect(keys.has("syncedProjectNameAtAt")).toBe(false);
    expect(keys.has("deliveredAt")).toBe(false);
  });

  it("derives its answer from the rows the UPDATE touched, not from a constant", () => {
    // THE ORPHAN DETECTOR'S ONLY INPUT.
    //
    // `syncOne` decides that an upload landed in a folder the report has left
    // purely from this boolean, so a `recordSuccess` that always answered true
    // would silently switch the whole detection off. A mutation battery proved
    // it: replacing the return with `return true` survived every behavioural
    // test in the suite, because the runner tests mock the store and the route
    // tests run against a recording fake that cannot count rows.
    //
    // A source rule rather than a behavioural one, for the reason this whole
    // file exists: exercising it needs a real engine, the manual PGlite gate
    // does not call `recordSuccess`, and the gate DOES execute the equivalent
    // statement (section 19) to prove that an UPDATE against a deleted row
    // reports zero rather than raising. This assertion is the other half: that
    // the function still reads that count instead of asserting an answer.
    const marker = "async function recordSuccess(";
    const start = source.indexOf(marker);
    expect(start, "recordSuccess is gone from the store").toBeGreaterThan(-1);
    const end = source.indexOf("\nasync function", start + marker.length);
    const withComments = source.slice(start, end === -1 ? undefined : end);
    // COMMENTS STRIPPED, the way `recordSuccessSetObject` above already does
    // it. This slice is over five thousand characters and more than fifty of
    // its lines are comments, several of them quoting the very expressions
    // asserted below. Without stripping, a body whose code said
    // `return updated.length >= 0` (always true, the detector switched off)
    // passes as long as the correct line survives anywhere in the prose.
    const body = withComments
      .replace(/\/\*[\s\S]*?\*\//g, " ")
      .replace(/(^|[^:])\/\/[^\n]*/g, "$1");
    // The stripper removed something and not everything. Without this the
    // assertions below could be running over an empty string, where every
    // `toContain` fails loudly, or over an unstripped one, where several pass
    // vacuously.
    expect(body.length).toBeLessThan(withComments.length);
    expect(body.length).toBeGreaterThan(200);
    // The slice stopped where it should. `end` is found by "\nasync function",
    // so a neighbour rewritten as `const x = async (...)` would be swallowed
    // into this body and could satisfy the assertions on its own.
    expect(body).not.toContain("recordAbandonedDelivery");

    // The statement has to ASK for rows back. Without `.returning`, drizzle's
    // update resolves to something with no length and the comparison below is
    // meaningless whatever it says.
    expect(body).toContain(".returning({");
    // And the return has to be computed from them. `toContain` on the whole
    // expression rather than on "updated", which also appears in the
    // declaration and would pass for a body that declared the variable and
    // then ignored it.
    expect(body).toContain("return updated.length > 0;");
    // A literal return is the mutant this rule exists to refuse. Checked
    // explicitly rather than left to the positive assertion above, because a
    // body containing BOTH would satisfy it while the literal one ran first.
    expect(body).not.toMatch(/return\s+(true|false)\s*;/);

    // THE FENCE, which is the whole reason this function takes a path at all.
    //
    // Deleting the path term from the WHERE leaves the parameter declared, the
    // call site unchanged, `tsc` clean, the runner's source-shape rule green
    // (it reads the CALL SITE), and the PGlite gate green (it executes a
    // hand-typed copy of the statement, not this one). Every instrument in the
    // repo passes while the stale-worker race reopens: a worker whose lease
    // expired stamps the REPLACEMENT row as delivered and the bytes it wrote
    // to the previous jobsite's folder go unrecorded.
    //
    // This file's own docblock names that shape: a declaration is not a write.
    expect(body).toContain(
      "eq(reportDropboxSyncsTable.dropboxPath, dropboxPath)",
    );
  });

  it("read the real object, rather than an empty string", () => {
    // The instrument check the rest of this file already insists on. A scan
    // that walked to the wrong brace, or over a renamed function, would pass
    // every assertion above by finding nothing to contradict them.
    const setObject = recordSuccessSetObject();

    expect(setObject.startsWith(".set({")).toBe(true);
    expect(setObject.length).toBeGreaterThan(80);
    expect(setObject).toContain("behindSince");
  });
});

/**
 * Every `syncedAt:` assignment in the file, with its value expression.
 *
 * THE INVARIANT THE WHOLE VOUCHING MECHANISM RESTS ON, and nothing else holds
 * it. A description is trusted when its stamp equals `synced_at`, so a SECOND
 * writer of `synced_at` that does not also write both stamps makes every row it
 * touches permanently unvouched: permanently behind, re-rendered and
 * re-uploaded into the general contractor's folder every thirty seconds, for
 * ever, with a green suite and nothing in the logs.
 *
 * Measured at the time of writing: exactly one assignment exists, in
 * `recordSuccess`. `recordNothingToSend`, `recordRendererDecline`, `release`,
 * `recordTransientFailure`, `recordPermanentFailure`, `deadLetter` and
 * `clearDeepTransientBackoff` all leave the column alone, which is what makes
 * the comparison mean anything at all.
 */
function allSetObjects(): string[] {
  // EVERY `.set({...})` in the file, brace-walked, comments stripped.
  //
  // Scoped to the write objects rather than to the whole file, because a
  // whole-file scan for `field:` also matches the interface declarations and
  // the function signatures, where `syncedLayoutVersion: string | null` is a
  // TYPE and not a writer.
  //
  // NOT LINE-ANCHORED, and that is the correction this helper exists for. A
  // line-anchored scan only sees writers prettier has exploded onto their own
  // line, and this file already carries `.set({ dropboxPath, updatedAt: new
  // Date() })` on ONE line, so the escaping spelling is established precedent
  // rather than a hypothetical. A battery proved it: adding a `synced_at` write
  // to that one-line object left the count at 1 and every assertion here green,
  // while every path write moved `synced_at` without its stamps and made that
  // row permanently unvouched, permanently behind, and re-uploaded to the
  // client every thirty seconds.
  const objects: string[] = [];
  let from = 0;
  for (;;) {
    const setAt = source.indexOf(".set({", from);
    if (setAt === -1) break;
    let depth = 0;
    let end = -1;
    for (let i = source.indexOf("{", setAt); i < source.length; i++) {
      if (source[i] === "{") depth++;
      else if (source[i] === "}") {
        depth--;
        if (depth === 0) {
          end = i;
          break;
        }
      }
    }
    if (end === -1) throw new Error("unbalanced braces walking a .set object");
    objects.push(
      source
        .slice(setAt, end + 1)
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/\/\/[^\n]*/g, "")
        .replace(/\s+/g, " "),
    );
    from = end + 1;
  }
  return objects;
}

function assignmentsOf(field: string): string[] {
  const found: string[] = [];
  const pattern = new RegExp(`[{,]\\s*${field}\\s*(?=[:,}])`);
  for (const object of allSetObjects()) {
    if (pattern.test(object)) found.push(object);
  }
  return found;
}

function rawColumnWrites(column: string): string[] {
  const flattened = source.replace(/\s+/g, " ");
  const pattern = new RegExp(`\\b${column}\\s*=`, "g");
  return [...flattened.matchAll(pattern)].map((m) => m[0]);
}

describe("a delivery and its description are stamped by one writer", () => {
  it("has exactly ONE writer of each delivery column, and the count is the instrument", () => {
    // Exact rather than a floor, for the reason the retryAfter scan below
    // gives: a floor leaves the NEWEST writer, the one most likely to be
    // wrong, as the one member the instrument does not require.
    //
    // ALL SIX, not just `synced_at`. The schema header claims application
    // writers of these columns are held by a source rule in this file, and
    // until this test existed that claim was FALSE: only `synced_at` was
    // counted. A `.set` appended to any other writer that stamped the two
    // stamp columns from `synced_at` would vouch for a description no delivery
    // wrote, which the schema calls strictly worse than the defect the stamps
    // were added to fix.
    for (const field of [
      "syncedAt",
      "syncedLayoutVersion",
      "syncedProjectName",
      "syncedLayoutVersionAt",
      "syncedProjectNameAt",
      "syncedRevision",
    ]) {
      expect(
        assignmentsOf(field),
        `${field} has more than one writer; unless every writer also writes the whole delivery set in the same statement, the rows it touches are vouched for a description no delivery wrote, or permanently unvouched and re-uploading on every tick`,
      ).toHaveLength(1);
    }
  });

  it("finds the writers it is looking for, so the count above cannot pass by matching nothing", () => {
    // The instrument check. Every assertion above is a count, and a regex that
    // matched nothing would report zero rather than one and fail loudly, but a
    // regex that matched the WRONG thing could report one by accident. This
    // pins the value it found.
    const objects = allSetObjects();
    expect(objects.length, "no .set objects were found at all").toBeGreaterThan(
      5,
    );
    // The one-line object, which is the spelling the previous line-anchored
    // version of this scan was blind to. Finding it is what proves the scan
    // covers the shape a second `synced_at` writer would most easily hide in.
    expect(
      objects.some((o) => o.includes("dropboxPath") && o.includes("updatedAt")),
      "the one-line .set object was not seen, so the counts above are blind to that spelling",
    ).toBe(true);
    // And the delivery writer's own object carries all three bound to one Date.
    const delivery = assignmentsOf("syncedAt")[0];
    expect(delivery).toContain("syncedAt: deliveredAt");
    expect(delivery).toContain("syncedLayoutVersionAt: deliveredAt");
    expect(delivery).toContain("syncedProjectNameAt: deliveredAt");
  });

  it("finds no raw SQL write to synced_at or to either stamp", () => {
    // A ZERO-ASSERTION NEEDS A POSITIVE CONTROL. `[]` is what a working scan
    // returns for a clean file and what a broken one returns for any file, so
    // the control comes first: `retry_after` has two known raw writers, and a
    // scanner that cannot find those two is not trusted to report zero here.
    expect(
      rawColumnWrites("retry_after").length,
      "the raw-column scanner found neither known retry_after writer, so its zero below means nothing",
    ).toBeGreaterThanOrEqual(2);

    for (const column of [
      "synced_at",
      "synced_layout_version_at",
      "synced_project_name_at",
    ]) {
      expect(
        rawColumnWrites(column),
        `${column} gained a raw SQL writer`,
      ).toEqual([]);
    }
  });

  it("binds synced_at and BOTH stamps to the same identifier, never to a call", () => {
    // THE MILLISECOND TRAP. Three separate `new Date()` calls typecheck, pass
    // every behavioural test in the repository, and produce values that are
    // equal often enough to look correct. A stamp one millisecond from its own
    // `synced_at` is permanently unvouched, which is the same re-upload loop
    // as above arriving through a door the fix itself opened.
    //
    // ALL THREE, and never satisfiable by two of three: a half-bound version,
    // one stamp on the shared identifier and one on a fresh call, is exactly
    // the shape a partial check would wave through.
    const setObject = recordSuccessSetObject();
    const bound = /const deliveredAt = new Date\(\)/.test(source);

    expect(
      bound,
      "recordSuccess no longer binds one Date for the delivery",
    ).toBe(true);
    for (const field of [
      "syncedAt: deliveredAt",
      "syncedLayoutVersionAt: deliveredAt",
      "syncedProjectNameAt: deliveredAt",
    ]) {
      expect(
        setObject,
        `${field} is not bound to the one delivery Date; a stamp that can differ from synced_at by a millisecond is permanently unvouched`,
      ).toContain(field);
    }
    // And no fresh clock read reaches any of the three. `updatedAt: new Date()`
    // legitimately remains in the same object, so this asserts the absence of
    // the pairing rather than the absence of the call.
    expect(setObject).not.toMatch(/syncedAt:\s*new Date\(\)/);
    expect(setObject).not.toMatch(/syncedLayoutVersionAt:\s*new Date\(\)/);
    expect(setObject).not.toMatch(/syncedProjectNameAt:\s*new Date\(\)/);
  });

  it("applies the vouching CASE to EXACTLY the two described columns", () => {
    // THE PIN THAT STOPS THE NEXT COLUMN INHERITING A RULE THAT DOES NOT FIT.
    // `vouchedText` expresses "trustworthy when written alongside a delivery",
    // which is true of these two and FALSE of `declined_layout_version`:
    // `recordRendererDecline` writes that one without a delivery, so applying
    // this rule to it builds a re-offer loop that renders every thirty seconds
    // for ever. Adding a third column here goes red on purpose.
    const sqlSource = readFileSync(
      fileURLToPath(new URL("./dropbox-sync-sql.ts", import.meta.url)),
      "utf8",
    ).replace(/\/\*[\s\S]*?\*\//g, "");

    const vouched = [
      ...sqlSource.matchAll(
        /vouchedText\(\s*[^,]+,\s*sql\.raw\("([a-z_]+)"\)/g,
      ),
    ].map((m) => m[1]);

    expect(
      vouched.length,
      "the vouchedText scan matched nothing",
    ).toBeGreaterThan(0);
    expect(new Set(vouched)).toEqual(
      new Set(["synced_layout_version", "synced_project_name"]),
    );
  });

  it("selects the vouched flag onto the candidate row", () => {
    // The seam. The runner requires `deliveryDescriptionVouched`; if the SELECT
    // stops producing it the mapper throws on every batch, which is loud, but
    // this says so at the layer that can be read.
    expect(source).toContain('deliveryDescriptionVouched(sql.raw("s"))');
    // Through the SHARED CONSTANT, which is what makes a rename a compile error
    // rather than a sweeper that stops delivering. Asserting the literal string
    // would defeat that, so this asserts the constant reaches the statement.
    expect(source).toContain("AS ${sql.raw(DELIVERY_DESCRIPTION_VOUCHED)}");
    expect(source).not.toContain("AS delivery_description_vouched");
  });
});

describe("the sweeper's store never computes a retry time in this process", () => {
  it("finds every retryAfter assignment, so the scan cannot pass by matching nothing", () => {
    // The count is the instrument check. A rename, a reformat or a bad regex
    // would otherwise make this whole file a green no-op, which is the failure
    // mode a source scan is most prone to.
    //
    // EXACT, not a floor, and the floor is why. It sat at five while a sixth
    // writer was added by the change that introduced `recordRenderAttempt`, so
    // the newest member of the population, the one most likely to be wrong, was
    // the one member the instrument did not require. Deleting its
    // `retryAfter: null` left the count at five and every assertion green,
    // while the lease it should release stayed held until it expired.
    //
    // An exact count means adding a writer fails here until somebody looks at
    // it, which is the point: this file's whole job is to notice a new writer
    // of a column no test can execute.
    // The seventh writer is `recordRendererDecline`, which releases the lease
    // the same way `recordNothingToSend` does: both end a behind-life in which
    // nothing failed.
    const assignments = retryAfterAssignments();
    expect(assignments.length).toBe(7);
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
    // The count is the instrument check again, and exact for the same reason
    // as its sibling above: a rename of the column, or a reformat that splits
    // the SET onto its own line, would otherwise silently reduce this whole
    // scan to nothing, and a floor cannot notice a writer being ADDED.
    expect(rawRetryAfterWrites().length).toBe(2);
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
  /**
   * `recordSuccess`'s body, bounded by the next function.
   *
   * A slice rather than a pattern over the whole file, because the properties
   * below are about WHERE a value is written, and a file-wide scan cannot tell
   * an assignment from a type annotation that happens to share the name.
   */
  /**
   * Comments removed, because this file's own prose is written in the same
   * words as the code it guards.
   *
   * Measured, not anticipated: the first version of the assertion below failed
   * on `recordSuccess` because that function's docblock SAYS
   * "Never PDF_LAYOUT_VERSION", and a scan for that identifier cannot tell the
   * warning from the mistake. A source scan that counts its own documentation
   * is the sibling failure to a source scan that counts type annotations, and
   * this file has now shipped one of each.
   *
   * Deliberately naive: block comments and line comments, no string-literal
   * awareness. The store contains no string literal carrying either identifier,
   * and a scan that tried to parse TypeScript here would be a bigger thing to
   * get wrong than the thing it guards.
   */
  const stripComments = (text: string) =>
    text.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/[^\n]*/g, "");

  /**
   * The source between two function markers, with both boundaries CHECKED.
   *
   * `indexOf` answers -1 for a marker it cannot find, and `slice(-1, n)` is not
   * an error: it returns the last character, or an empty string, and every
   * assertion over it then passes or fails for a reason that has nothing to do
   * with the property. A rename of either function would silently turn this
   * whole file into a scan of one character. Raised by review, and it is the
   * third instrument failure this one file has produced, so it fails loudly
   * rather than narrowing.
   */
  const bodyBetween = (startMarker: string, endMarker: string) => {
    const start = source.indexOf(startMarker);
    const end = source.indexOf(endMarker);
    expect(
      start,
      `the store no longer contains ${startMarker}`,
    ).toBeGreaterThan(-1);
    expect(end, `the store no longer contains ${endMarker}`).toBeGreaterThan(
      start,
    );
    return stripComments(source.slice(start, end));
  };

  const recordSuccessBody = () =>
    bodyBetween(
      "async function recordSuccess(",
      "async function recordNothingToSend(",
    );

  /**
   * The `.set({...})` object alone, which is the only place a COLUMN is
   * written.
   *
   * The third hollow instrument this one property has produced, and each was
   * narrower than the last. A file-wide pattern for the colon form matched only
   * type annotations. Scanning the whole function body fixed that and was still
   * satisfied by the function's own PARAMETER declaration, which carries the
   * same name and a colon: deleting the write from the update object left the
   * assertion green because `syncedLayoutVersion: string | null` is in scope
   * four lines above it.
   *
   * A declaration is not a write, and a parameter list is not a column list.
   * Only the update object can answer the question this file is asking, so it
   * is the only thing scanned.
   */
  const recordSuccessColumns = () => {
    const body = recordSuccessBody();
    const open = body.indexOf(".set({");
    expect(
      open,
      "recordSuccess no longer writes through .set({...})",
    ).toBeGreaterThan(-1);
    return body.slice(open, body.indexOf("})", open));
  };

  it("closes the behind-life cleanly on the terminal path", () => {
    // Three writes, one meaning: this life is over. The lease is released so
    // the row comes straight back rather than waiting out a claim, the anchor
    // goes so the ceiling cannot fire on it in the next life, and the transient
    // counter goes so that life does not start reading as `retrying` with a
    // backoff curve already part-way up. Asserted here because nothing under
    // `pnpm run test` can execute this module.
    const body = bodyBetween(
      "async function recordNothingToSend(",
      "async function recordRendererDecline(",
    );
    for (const write of [
      "retryAfter: null,",
      "behindSince: null,",
      "transientFailures: 0,",
    ]) {
      expect(body, `the terminal path no longer writes ${write}`).toContain(
        write,
      );
    }
  });

  it("releases the lease on the terminal path, so the row comes straight back", () => {
    // The lease is the exclusion, so a terminal path that does not release it
    // parks the row until the lease expires instead of freeing it at once. It
    // is covered by the retryAfter scan above as a value, and here as a
    // presence, because that scan checks WHAT every write assigns and cannot
    // notice a write being deleted.
    const body = bodyBetween(
      "async function recordNothingToSend(",
      "async function recordRendererDecline(",
    );
    expect(body).toContain("retryAfter: null,");
  });

  it("records the delivered renderer from the file, never from this process", () => {
    // The whole value of `synced_layout_version` is that it describes the bytes
    // the general contractor received. A declined rebuild uploads the OLDER
    // file, so stamping `PDF_LAYOUT_VERSION` here would record a rendering
    // nobody was ever sent, and the next genuine improvement would then be
    // suppressed as already delivered.
    //
    // SCANNED AS A BODY SLICE, NOT AS A PATTERN OVER THE WHOLE FILE, and the
    // first version of this test is why. It matched `syncedLayoutVersion:` and
    // the write is ES shorthand with no colon, so the only three things it ever
    // found were the two type annotations and the parameter, all of them the
    // text `string | null`. Its own anti-hollow guard, a count of at least one,
    // was satisfied entirely by declarations. Deleting the write from
    // `recordSuccess` left every assertion in this file green while the column
    // was never written at all, which makes clause 2 of the eligibility
    // predicate true for ever and re-uploads every delivered report into the
    // client's folder every thirty seconds. Two reviewers found it
    // independently in one pass.
    const columns = recordSuccessColumns();

    // REQUIRE THE PASS-THROUGH SPELLING, not merely the absence of one bad
    // identifier. Asserting `not PDF_LAYOUT_VERSION` names the mistake that was
    // made once and accepts every other invented value: a mutation replacing
    // the shorthand with any string literal at all passed it. What has to be
    // true is that the value CAME FROM the argument, and shorthand (or the
    // explicit self-assignment prettier would collapse) is the only spelling
    // that can express that.
    expect(
      /syncedLayoutVersion\s*(,|:\s*syncedLayoutVersion\s*,)/.test(columns),
      "recordSuccess assigns synced_layout_version from something other than the value read back off the file",
    ).toBe(true);
  });

  it("reads the delivered renderer out of the row, never out of this process", () => {
    // The READ side of the same property, and it had no guard at all. Replacing
    // the column read with `PDF_LAYOUT_VERSION` typechecks, because `string`
    // fits `string | null`, and leaves the whole package green: the runner
    // tests inject a fake store so this function never executes, and the PGlite
    // gate never runs it either. The write being honest is worth nothing if the
    // value handed to it was invented one function earlier.
    const body = bodyBetween(
      "async function readStoredPdfRender(",
      "async function recordDropboxPath(",
    );
    expect(body).toContain("async function readStoredPdfRender(");
    expect(body).toMatch(
      /pdfLayoutVersion:\s*nullableText\(\s*row\["pdf_layout_version"\]/,
    );
    expect(
      body,
      "readStoredPdfRender invents the renderer instead of reading it",
    ).not.toMatch(/PDF_LAYOUT_VERSION/);
  });

  it("clears the behind anchor on EVERY way a behind-life can end", () => {
    // The invariant, not the call sites. `markReportsBehind` only ever
    // offers rows whose anchor is null, so an anchor left standing by any
    // terminal write survives for ever, and the ceiling rule reads it on the
    // report's next life and fires on the first tick. The quiet period is then
    // skipped and a half-edited document goes to the general contractor.
    //
    // The terminal path shipped without this for one review round, found by two
    // independent reviewers in the same pass, so the guard is over every writer
    // rather than over the one that was missing. The decline settle joined the
    // list when the renderer clause shipped: it too ends a behind-life.
    for (const [name, body] of [
      ["recordSuccess", recordSuccessColumns()],
      [
        "recordNothingToSend",
        bodyBetween(
          "async function recordNothingToSend(",
          "async function recordRendererDecline(",
        ),
      ],
      [
        "recordRendererDecline",
        bodyBetween(
          "async function recordRendererDecline(",
          "async function recordActiveRenderer(",
        ),
      ],
    ] as const) {
      expect(
        body,
        `${name} resolves a report's behind-life without clearing behind_since`,
      ).toContain("behindSince: null,");
    }
  });

  it("settles a decline exactly the way nothing-to-send settles", () => {
    // `recordRendererDecline` is `recordNothingToSend` plus the stamp, and the
    // plus must not become instead-of: each of these writes ends the
    // behind-life cleanly for that function's own documented reason (the lease
    // comes back at once, the anchor cannot arm the ceiling on the next life,
    // and a life in which nothing failed must not read as `retrying`).
    const body = bodyBetween(
      "async function recordRendererDecline(",
      "async function recordActiveRenderer(",
    );
    for (const write of [
      "retryAfter: null,",
      "behindSince: null,",
      "transientFailures: 0,",
    ]) {
      expect(body, `the decline settle no longer writes ${write}`).toContain(
        write,
      );
    }
    // The stamp itself, written from the caller's value (shorthand), which the
    // runner's own scan pins to the process constant at the call site.
    expect(body).toContain("declinedLayoutVersion,");
  });

  it("moves the decline stamp on every delivery, derived beside the write", () => {
    // Delivered bytes drawn by this build CLEAR the stamp (a standing stamp is
    // what would suppress a rollback's re-delivery for ever); bytes drawn by
    // anything else SET it (without it the proactive clause re-marks the row on
    // the very next tick). Derived inside recordSuccess rather than passed, so
    // no caller can desynchronise the stamp from the delivery it describes.
    const recordSuccess = bodyBetween(
      "async function recordSuccess(",
      "async function recordNothingToSend(",
    );
    expect(recordSuccess.replace(/\s+/g, " ")).toContain(
      "syncedLayoutVersion === PDF_LAYOUT_VERSION ? null : PDF_LAYOUT_VERSION",
    );
    expect(recordSuccessColumns()).toContain("declinedLayoutVersion");
  });
});

describe("the queue watchdog's read delegates its mapping", () => {
  /**
   * A CI-RUNNABLE GUARD, which the manual gate is not.
   *
   * `readQueueHealth` returns through `mapQueueHealthRow`, and nothing else can
   * see that it still does. Replacing the call with
   * `as unknown as QueueHealthReading` leaves `typecheck` clean, the whole
   * suite green, and the SQL gate green, because none of them executes this
   * module. In production `reading.now.getTime` would then throw inside
   * `decideQueueHealth`, the watchdog's own catch would swallow it, and the
   * monitor would report itself broken for ever.
   *
   * That is a literal restoration of the defect this file exists for: the same
   * cast, on the same driver values, took delivery down for a day.
   */
  const readQueueHealthBody = (): string => {
    const from = source.indexOf("async function readQueueHealth");
    const to = source.indexOf("export const dropboxSyncStore", from);
    // Both ends asserted. An indexOf that moved would hand every check below an
    // empty string, and an empty string contains no cast either.
    expect(from).toBeGreaterThan(-1);
    expect(to).toBeGreaterThan(from);
    const body = source.slice(from, to);
    expect(body.length).toBeGreaterThan(400);
    return body;
  };

  it("returns through the tested mapper", () => {
    expect(readQueueHealthBody()).toContain("return mapQueueHealthRow(");
  });

  it("casts the rows to unknown records only, never to the reading itself", () => {
    // The narrow cast on `result.rows` is expected and unavoidable: hand
    // written SQL has no schema to trust. What must never appear is a cast to
    // the RESULT type, which is the one that skips every conversion.
    const body = readQueueHealthBody();

    expect(body).not.toContain("as QueueHealthReading");
    expect(body).not.toContain("as unknown as");
  });

  it("takes the epoch as its only argument, so the population stays scoped", () => {
    expect(readQueueHealthBody()).toContain(
      "AND r.updated_at >= (${epoch}::timestamptz AT TIME ZONE 'UTC')",
    );
  });
});
