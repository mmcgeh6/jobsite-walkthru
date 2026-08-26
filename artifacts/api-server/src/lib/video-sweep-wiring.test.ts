import { describe, expect, it } from "vitest";
import fs from "node:fs";
import path from "node:path";

const INDEX = path.join(__dirname, "..", "index.ts");

/**
 * THE RECLAIMER HAS TO BE ARMED, AND ARMED ON EVERY PATH OUT OF BOOT.
 *
 * `job-runner.ts` keeps the project manager's walkthrough on every terminal
 * failure, and the whole argument for that is that the reclaimer bounds the
 * cost. If the timer is not started, the keeping stays and the bound does not,
 * which is worse than either half alone: the disk fills with files nothing will
 * remove until somebody deploys.
 *
 * This is a source scan because the hole it guards is a WIRING hole, and no
 * behavioural test can see it. `video-sweep-boot.test.ts` proves the function
 * schedules correctly when called; it cannot prove anything calls it, and the
 * first version of this change did call it, from inside the boot reconcile's
 * `.then()`. A reconcile that rejected took the `.catch` and the timer was
 * never armed, silently restoring the boot-only behaviour this card exists to
 * remove, with every test in the repository still green.
 */
describe("the video reclaimer's wiring", () => {
  const source = fs.readFileSync(INDEX, "utf8");

  it("is started by the entry point at all", () => {
    expect(source).toContain("startVideoSweep(");
    expect(source).toContain('from "./lib/video-sweep-boot"');
  });

  /**
   * The specific shape that failed. `reconcileInterruptedJobs()` opens a
   * promise chain with a `.catch`, and anything armed inside it is skipped on
   * the failure path. The call has to sit before that chain, where no rejection
   * can skip it.
   */
  it("is armed before the boot chain that can reject", () => {
    const armedAt = source.indexOf("startVideoSweep()");
    const chainAt = source.indexOf("void reconcileInterruptedJobs()");
    expect(armedAt).toBeGreaterThan(-1);
    expect(chainAt).toBeGreaterThan(-1);
    expect(armedAt).toBeLessThan(chainAt);
  });

  /**
   * And the immediate pass keeps the opposite requirement, which is why the two
   * cannot simply be merged. It must run AFTER the reconcile, so a job the
   * reconcile put back in `queued` has its video protected before anything
   * sweeps. Pinning both directions is the point: a future tidy-up that moves
   * one is likely to move the other with it.
   */
  it("still runs the immediate pass after the reconcile", () => {
    const chainAt = source.indexOf("void reconcileInterruptedJobs()");
    const bootPassAt = source.indexOf("sweepOrphanedVideos()");
    expect(bootPassAt).toBeGreaterThan(chainAt);
  });
});
