import { readFileSync } from "fs";
import { fileURLToPath } from "url";
import { describe, expect, it } from "vitest";

/**
 * A SOURCE SCAN, for a property no behaviour in this package can observe.
 *
 * `syncOne` refuses to upload when the jobsite name the render actually drew
 * differs from the live one, so by the time `recordSuccess` is called the two
 * are equal by construction. That refusal is the right design, and its cost is
 * that `stored.pdfProjectName` and `candidate.projectName` produce byte
 * identical arguments at that call site: substituting one for the other was
 * measured passing every test in this package, the manual PGlite gate and
 * `tsc --noEmit`.
 *
 * Which one is READ still matters, and it matters in exactly the situation
 * where nobody is looking. Every `synced_*` column on the sync row means "what
 * we uploaded", and the whole reason `synced_layout_version` reads a post-render
 * value rather than this process's constant is that recording anything else
 * tells the row the general contractor holds a document they were never sent.
 * The day somebody relaxes the guard, by letting an unknown drawn name through
 * or by moving the upload, `candidate.projectName` starts recording the live
 * name over a file that carries the old one, and the correction is suppressed
 * for ever with nothing in the logs. This scan is what makes that a red test
 * rather than a discovery from the client.
 *
 * Same instrument and same reasoning as `dropbox-sync-store-sql-shape.test.ts`,
 * which holds "this column is never assigned a value this process computed" for
 * the store. A text scan is blunt, and for a property of the source rather than
 * of a reachable behaviour it is the only honest one available.
 */

const RUNNER = fileURLToPath(
  new URL("./dropbox-sync-runner.ts", import.meta.url),
);

/**
 * The file with comments removed.
 *
 * Load bearing rather than tidy. This file's own explanation of the call names
 * both expressions, and so does the docblock above the call in the runner, so a
 * scan over raw source finds `candidate.projectName` in prose and reports a
 * violation that does not exist, or finds the correct spelling in a comment and
 * reports a pass over code that no longer has it. Block comments first, then
 * line comments, and neither pattern can reach inside a string because no
 * string in the argument list being scanned contains a slash.
 */
const code = readFileSync(RUNNER, "utf8")
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .replace(/\/\/[^\n]*/g, "");

/**
 * The one `store.recordSuccess(` call, with its argument list.
 *
 * Found by locating the call and walking to its matching parenthesis rather
 * than by a line regex, because prettier wraps this call across five lines and
 * a line-scoped pattern would see `store.recordSuccess(` followed by nothing.
 */
function recordSuccessArguments(): string {
  const marker = "store.recordSuccess(";
  const start = code.indexOf(marker);
  expect(start, "no store.recordSuccess( call in the runner").toBeGreaterThan(
    -1,
  );
  expect(
    code.indexOf(marker, start + 1),
    "more than one recordSuccess call; this scan asserts about one",
  ).toBe(-1);

  let depth = 0;
  for (let i = start + marker.length - 1; i < code.length; i++) {
    if (code[i] === "(") depth++;
    else if (code[i] === ")") {
      depth--;
      if (depth === 0) {
        return code
          .slice(start + marker.length, i)
          .replace(/\s+/g, " ")
          .trim();
      }
    }
  }
  throw new Error("unbalanced parentheses walking the recordSuccess call");
}

/**
 * The condition of the nothing-to-send branch, as one normalised string.
 *
 * THE SECOND CALL SITE THE GUARD MADE INDISTINGUISHABLE, and leaving it out was
 * a measured hole rather than a theoretical one. Rewriting
 * `stored.pdfProjectName === candidate.syncedProjectName` as
 * `candidate.projectName === candidate.syncedProjectName` passes all 1641
 * api-server tests, `tsc --noEmit` and the PGlite gate, because the guard above
 * has already proved those two expressions equal. The scan below is scoped to
 * `recordSuccess`'s arguments, so it did not see it either.
 *
 * The consequence is the mirror of the one that motivates this whole file: with
 * the guard relaxed, this branch starts asking whether the LIVE name matches
 * what the client holds, decides a report with a corrected cover page is
 * already delivered, and withholds it for ever.
 */
function nothingToSendCondition(): string {
  // Anchored on the decline discriminator rather than on the
  // `recordNothingToSend` call, because the call now sits inside an inner
  // `if (declined)` and a backwards walk from it would return THAT condition,
  // one word long, and satisfy every not-toContain below by reading nothing.
  const marker = "const declined = stored.pdfLayoutVersion !==";
  const call = code.indexOf(marker);
  expect(
    call,
    "the nothing-to-send branch no longer opens with the decline discriminator",
  ).toBeGreaterThan(-1);

  // Walk BACKWARDS to the `if (` that guards it, so this cannot drift onto some
  // other condition if the branch moves.
  const ifAt = code.lastIndexOf("if (", call);
  expect(ifAt, "recordNothingToSend is no longer inside an if").toBeGreaterThan(
    -1,
  );

  let depth = 0;
  for (let i = ifAt + 2; i < code.length; i++) {
    if (code[i] === "(") depth++;
    else if (code[i] === ")") {
      depth--;
      if (depth === 0) {
        return code
          .slice(ifAt + 3, i + 1)
          .replace(/\s+/g, " ")
          .trim();
      }
    }
  }
  throw new Error("unbalanced parentheses walking the nothing-to-send if");
}

describe("what the runner records as delivered", () => {
  it("reads every delivered value from the post-render read", () => {
    const args = recordSuccessArguments();

    // The whole list, not one member of it. Each of these has exactly one
    // correct source and the same wrong one available on the candidate row:
    // `candidate.reportRevision`, `candidate.syncedLayoutVersion` and
    // `candidate.projectName` are all in scope, all type-check, and all record
    // something other than what was uploaded.
    //
    // Compared as a normalised list rather than as one byte-exact string. An
    // earlier version pinned the prettier output including its trailing comma,
    // which made a reformat fail this file for a reason that has nothing to do
    // with what it guards.
    expect(
      args
        .replace(/,\s*$/, "")
        .split(",")
        .map((a) => a.trim()),
    ).toEqual([
      "reportId",
      "pdfRevision",
      "stored?.pdfLayoutVersion ?? null",
      "stored?.pdfProjectName ?? null",
      // The FENCE, and it belongs in this list for the same reason the three
      // above do: `dropboxPath` (the joined, absolute form) is in scope, type
      // checks, and is the wrong value. The column stores the relative path, so
      // fencing on the joined one would match zero rows on every delivery and
      // report every successful upload as an orphan.
      "relativePath",
    ]);
  });

  it("decides nothing-to-send from the two FILES, never from the live name", () => {
    const condition = nothingToSendCondition();

    // The delivered halves legitimately come from the candidate row; the disk
    // halves must come from the post-render read. `candidate.projectName` is
    // the LIVE name and is the one expression that must not appear here.
    expect(condition).toContain("stored.pdfProjectName");
    expect(condition).toContain("candidate.syncedProjectName");
    expect(condition).not.toContain("candidate.projectName");
    expect(condition).not.toContain("PDF_LAYOUT_VERSION");
  });

  it("refuses to settle a description nothing can vouch for", () => {
    // A POSITIVE assertion, and it is here because every other assertion about
    // this condition is a `not.toContain`. A negative check cannot see a term
    // being DELETED, and this is the one term whose deletion is silent and
    // catastrophic: without it an unvouched row settles through a writer that
    // records no stamp, stays unvouched, is re-marked on the next pass, and the
    // sweeper re-renders and overwrites the general contractor's file every
    // thirty seconds, for ever.
    //
    // The runner tests drive the behaviour; this pins that the guard is still
    // written in the branch, because the fixture and the source can drift.
    const condition = nothingToSendCondition();

    expect(
      condition,
      "the settle branch no longer requires a vouched delivery description; an unvouched row will settle without stamping and re-mark on every tick",
    ).toContain("candidate.deliveryDescriptionVouched");
  });

  it("never records a delivered value taken from the candidate row", () => {
    const args = recordSuccessArguments();

    expect(args).not.toContain("candidate.");
  });

  it("stamps the decline with the process constant, never the stored version", () => {
    // The stamp records what the RUNNING BUILD declined to draw. Recording
    // `stored.pdfLayoutVersion` instead would compare the delivered digest
    // against itself in the predicate's fourth clause and never settle, which
    // is the every-thirty-seconds re-render this stamp exists to stop.
    const call = code.indexOf("recordRendererDecline(");
    expect(call, "no recordRendererDecline call in the runner").toBeGreaterThan(
      -1,
    );
    const close = code.indexOf(")", call);
    const args = code.slice(call + "recordRendererDecline(".length, close);
    expect(
      args
        .replace(/,\s*$/, "")
        .split(",")
        .map((a) => a.trim()),
    ).toEqual(["reportId", "PDF_LAYOUT_VERSION"]);
  });

  // THE SCAN HAS TO BE ABLE TO FAIL, and a scan over a file it cannot find
  // passes every assertion above by throwing nowhere useful. This is the
  // "a skipped check reads as a pass" rule applied to a source scan: prove the
  // instrument read real code before believing what it says about it.
  it("read the runner, rather than an empty string", () => {
    expect(code.length).toBeGreaterThan(10_000);
    expect(code).toContain("export async function runDropboxSyncTick");
    // And prove the comment stripper did not eat the code with the comments.
    expect(code).toContain("store.recordSuccess(");
    // The second walker needs its own control, for the same reason: a condition
    // it could not locate would satisfy every `not.toContain` above.
    expect(nothingToSendCondition().length).toBeGreaterThan(60);
    expect(nothingToSendCondition()).toContain("pdfRevision");
  });
});
