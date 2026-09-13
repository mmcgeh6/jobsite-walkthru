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

/** A named call's own argument text, parenthesis-balanced. */
function callText(source: string, callee: string): string {
  const start = source.indexOf(`${callee}(`);
  if (start === -1) throw new Error(`no ${callee} call found`);
  let depth = 0;
  for (let i = start + callee.length; i < source.length; i += 1) {
    const char = source[i];
    if (char === "(") depth += 1;
    if (char === ")") {
      depth -= 1;
      if (depth === 0) return source.slice(start, i + 1);
    }
  }
  throw new Error(`unterminated ${callee} call`);
}

function jobsObserverCall(source: string): string {
  return callText(source, "useListReportJobs");
}

/** The probe on the one accepted job, which owns an interval of its own. */
function acceptedJobProbeCall(source: string): string {
  return callText(source, "useGetReportJob");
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

  it("probes the accepted job on an interval that can stop itself", () => {
    // The list cannot answer this question: it omits succeeded jobs by
    // construction. An interval that never stops asks for ever about a job id
    // the server has deleted, on a phone, which is what a bare number here
    // would do.
    //
    // The rule itself is `shouldKeepProbing`, driven directly in
    // `accepted-banner.test.ts` where every branch of it can be killed. What
    // this scan protects is that the interval is still WIRED to it, reading
    // both halves: the answered status, and the error that says the server
    // answered about the job rather than the link dropping.
    const probe = acceptedJobProbeCall(sourceWithoutComments(HOME));
    expect(probe).toMatch(/refetchInterval:\s*\(query\)\s*=>/);
    expect(probe).toMatch(
      /shouldKeepProbing\(\s*query\.state\.data\?\.status,\s*query\.state\.error,?\s*\)/,
    );
    expect(probe).toMatch(/:\s*false/);
  });

  it("subscribes the probe to one field, and renders one thing from it", () => {
    // Without the select, every stage advance re-renders this whole page for a
    // banner that did not change. "error" is deliberately NOT tracked: nothing
    // renders from it, and the interval is recomputed by the observer on every
    // query update regardless of what the component subscribes to, so tracking
    // it buys a whole-page render per failed attempt and nothing else.
    const probe = acceptedJobProbeCall(sourceWithoutComments(HOME));
    expect(probe).toMatch(/notifyOnChangeProps:\s*\["data"\]/);
    // A named selector, never an inline arrow: the observer re-runs `select`
    // whenever its identity changes, which an arrow does on every render.
    expect(probe).toMatch(/select:\s*selectProbedJob/);
  });

  it("bounds each request, so a stalled one cannot end the asking", () => {
    // `customFetch` applies no deadline unless it is given one, and an
    // interval tick does not replace a request that is still in flight: it
    // joins it. One response that never arrives would leave the interval
    // ticking into the same dead promise for as long as the tab is open, with
    // the building sentence standing and nothing left that could revise it.
    // The three other requests on this screen that must not stall are bounded
    // the same way.
    const probe = acceptedJobProbeCall(sourceWithoutComments(HOME));
    expect(probe).toMatch(/request:\s*\{\s*timeoutMs:/);
  });

  it("finds an interval where one exists, which is the control", () => {
    // Without this, both assertions above would pass against a scanner that
    // reads nothing at all.
    expect(sourceWithoutComments(PANEL)).toMatch(/refetchInterval/);
  });
});
