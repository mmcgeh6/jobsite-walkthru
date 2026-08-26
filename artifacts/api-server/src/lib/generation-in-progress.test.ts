import { describe, it, expect } from "vitest";
import {
  anyUnfinished,
  unfinishedJobCountQuery,
} from "./generation-in-progress";

/**
 * The predicate that AUTHORISES DELETION, and it had no test at all.
 *
 * Two disk reclaimers ask it before removing a client's jobsite media, and both
 * proceed when it answers no. Review measured `> 0` rewritten as `> 1`
 * surviving the entire api-server suite: exactly one report generating would
 * then answer "nothing is generating". Every sweep test injects this as a
 * fixture, which measures the reaction and never the answer.
 */
describe("whether anything is being generated", () => {
  it("one unfinished job is busy", () => {
    // The mutation that survived 1790 tests. `> 1` makes this false and both
    // sweeps delete out from under a live pipeline.
    expect(anyUnfinished(1)).toBe(true);
  });

  it("no unfinished job is not busy", () => {
    expect(anyUnfinished(0)).toBe(false);
  });

  it("many is busy", () => {
    expect(anyUnfinished(4)).toBe(true);
  });

  it("a count that arrived as a STRING is still busy", () => {
    // drizzle hands a Postgres `count()` back as a string on some paths. A
    // comparison that lost the coercion would read a busy queue as idle.
    expect(anyUnfinished("1")).toBe(true);
    expect(anyUnfinished("0")).toBe(false);
  });

  it("a missing row is not busy, rather than NaN", () => {
    // `Number(undefined)` is NaN and every comparison against NaN is false, so
    // this happens to answer correctly either way. Pinned because the safe
    // answer here is the one that ALLOWS deletion, so arriving at it by
    // accident is not the same as arriving at it on purpose.
    expect(anyUnfinished(undefined)).toBe(false);
    expect(anyUnfinished(null)).toBe(false);
  });
});

describe("the statement it asks", () => {
  it("counts BOTH queued and running", () => {
    // Whole statement, not a substring: `toContain` cannot see a dropped
    // status. Dropping `queued` matters because the runner is kicked at boot
    // and a queued job can be claimed and start writing while a pass is still
    // walking the tree, so a queue about to move has to read as busy.
    const { sql: text, params } = unfinishedJobCountQuery().toSQL();
    expect(text).toBe(
      `select count(*) from "report_jobs" where "report_jobs"."status" in ($1, $2)`,
    );
    expect(params).toEqual(["queued", "running"]);
  });
});
