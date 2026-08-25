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

describe("what the runner records as delivered", () => {
  it("reads every delivered value from the post-render read", () => {
    const args = recordSuccessArguments();

    // The whole list, not one member of it. Each of these has exactly one
    // correct source and the same wrong one available on the candidate row:
    // `candidate.reportRevision`, `candidate.syncedLayoutVersion` and
    // `candidate.projectName` are all in scope, all type-check, and all record
    // something other than what was uploaded.
    expect(args).toBe(
      "reportId, pdfRevision, stored?.pdfLayoutVersion ?? null, stored?.pdfProjectName ?? null,",
    );
  });

  it("never records a delivered value taken from the candidate row", () => {
    const args = recordSuccessArguments();

    expect(args).not.toContain("candidate.");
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
  });
});
