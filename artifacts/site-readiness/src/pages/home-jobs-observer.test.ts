import { describe, it, expect } from "vitest";
import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

/**
 * Two properties of the upload screen's observer on the report-jobs list, both
 * invisible to every other test in this package.
 *
 * ## Why a source rule
 *
 * The integration tests drive refreshes with an explicit `invalidateQueries`,
 * so not one of them observes request cadence or render count. Adding
 * `refetchInterval` to the Home observer doubles the polling rate against the
 * client's API, and deleting `notifyOnChangeProps` re-renders the whole page
 * twice per three second tick for the minutes a report takes to build. Both
 * stay green across the entire suite, and both were previously guarded by
 * nothing but a comment saying they mattered.
 *
 * ## Why `notifyOnChangeProps` is load bearing rather than a nicety
 *
 * The generated hook returns `{ ...query, queryKey }`. Spreading the tracked
 * result reads every field, which defeats React Query's default of notifying
 * only about the fields actually read, so this observer subscribes to
 * `isFetching` whether or not the page ever mentions it.
 *
 * ## The positive control
 *
 * A scan nobody proved can see anything is not evidence. The control asserts
 * this scanner DOES find an interval where one really exists, in the panel that
 * legitimately owns the polling.
 */

const here = path.dirname(fileURLToPath(import.meta.url));
const HOME = path.join(here, "home.tsx");
const PANEL = path.join(here, "..", "components", "job-status-panel.tsx");

/** Comments are stripped: a comment naming a call reads as the call. */
function sourceWithoutComments(file: string): string {
  return fs
    .readFileSync(file, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");
}

/** The `useListReportJobs(...)` call's own argument text, parenthesis-balanced. */
function jobsObserverCall(source: string): string {
  const start = source.indexOf("useListReportJobs(");
  if (start === -1) throw new Error("no useListReportJobs call found");
  let depth = 0;
  for (let i = start + "useListReportJobs".length; i < source.length; i += 1) {
    const char = source[i];
    if (char === "(") depth += 1;
    if (char === ")") {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error("unterminated useListReportJobs call");
}

describe("the upload screen's observer on the jobs list", () => {
  it("declares no interval of its own", () => {
    // The panel below it polls the same key. A second interval here is a second
    // request train against one list, on a phone, on cellular.
    expect(jobsObserverCall(sourceWithoutComments(HOME))).not.toMatch(
      /refetchInterval/,
    );
  });

  it("subscribes to the data alone", () => {
    expect(jobsObserverCall(sourceWithoutComments(HOME))).toMatch(
      /notifyOnChangeProps:\s*\["data"\]/,
    );
  });

  it("finds an interval where one exists, which is the control", () => {
    // Without this, both assertions above would pass against a scanner that
    // reads nothing at all.
    expect(sourceWithoutComments(PANEL)).toMatch(/refetchInterval/);
  });
});
