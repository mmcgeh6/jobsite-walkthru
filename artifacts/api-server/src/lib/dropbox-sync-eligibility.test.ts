import { describe, it, expect } from "vitest";
import {
  decideSyncEligibility,
  SYNC_QUIET_PERIOD_MS,
  SYNC_CEILING_MS,
} from "./dropbox-sync-eligibility";

/**
 * These tests are the ONLY place the sync timing guarantees are proven.
 *
 * `pnpm run test` has no Postgres (vitest.config.ts points DATABASE_URL at
 * test_unused), so nothing here can execute the sweeper's SQL. That is exactly
 * why the decision lives in this pure function instead of in a WHERE clause:
 * the timing rules are the part that has been wrong three times, and they have
 * to be assertable without a database.
 *
 * Real timers, an injected clock, no fake timers anywhere. CLAUDE.md records why
 * fake timers do not work in this suite.
 */

const t = (ms: number) => new Date(ms);
const BASE = 1_000_000_000_000;

describe("decideSyncEligibility", () => {
  describe("the quiet period, which is what collapses an edit burst", () => {
    it("says wait while the PM is still typing", () => {
      const decision = decideSyncEligibility({
        updatedAt: t(BASE),
        behindSince: t(BASE),
        now: t(BASE + SYNC_QUIET_PERIOD_MS - 1),
      });

      expect(decision).toEqual({ eligible: false, reason: "quiet-period" });
    });

    it("releases once the PM has stopped for the whole quiet period", () => {
      const decision = decideSyncEligibility({
        updatedAt: t(BASE),
        behindSince: t(BASE),
        now: t(BASE + SYNC_QUIET_PERIOD_MS + 1),
      });

      expect(decision).toEqual({
        eligible: true,
        reason: "quiet-period-elapsed",
      });
    });

    /**
     * Deliberately NOT named "five edits produce exactly one upload".
     *
     * This function cannot prove that: it decides eligibility, it does not
     * upload. Naming it after a guarantee it does not deliver is the exact
     * defect this repo keeps recording (see the hollow-test learnings). What it
     * DOES prove is the half that makes one upload possible: a burst of edits
     * never becomes eligible mid-burst, so the sweeper never has a chance to
     * pick the report up between two corrections.
     */
    it("never becomes eligible part-way through a burst of five edits", () => {
      // Five edits, 20 seconds apart, all well inside the 2 minute quiet period.
      const editTimes = [0, 20_000, 40_000, 60_000, 80_000].map(
        (offset) => BASE + offset,
      );
      const lastEdit = editTimes[editTimes.length - 1];

      // Poll every 30 seconds (the real tick) from the first edit until the
      // quiet period after the LAST edit has elapsed.
      const decisions: boolean[] = [];
      for (
        let clock = BASE;
        clock <= lastEdit + SYNC_QUIET_PERIOD_MS;
        clock += 30_000
      ) {
        const mostRecentEdit =
          editTimes.filter((e) => e <= clock).pop() ?? BASE;
        decisions.push(
          decideSyncEligibility({
            updatedAt: t(mostRecentEdit),
            behindSince: t(BASE),
            now: t(clock),
          }).eligible,
        );
      }

      // Not one tick during the burst may say yes. A single true here means a
      // half-corrected report reached the general contractor.
      expect(decisions.every((eligible) => eligible === false)).toBe(true);

      // And it must actually resolve afterwards, or the assertion above would
      // pass for a function that returns false forever.
      expect(
        decideSyncEligibility({
          updatedAt: t(lastEdit),
          behindSince: t(BASE),
          now: t(lastEdit + SYNC_QUIET_PERIOD_MS + 1),
        }).eligible,
      ).toBe(true);
    });
  });

  describe("the ceiling, which is what stops a busy report from starving", () => {
    /**
     * The defect that shipped in three consecutive design revisions.
     *
     * A PM correcting a report every 90 seconds keeps pushing `updated_at`
     * forward, so the quiet period NEVER elapses. Without a ceiling anchored on
     * when the report first went behind, that report never syncs, silently, for
     * as long as the PM keeps working. Those are precisely the reports the
     * general contractor most needs.
     *
     * A mutation that deletes the ceiling branch makes this test fail on the
     * first assertion rather than the second, which is the point.
     */
    it("syncs a report edited every 90 seconds, within the ceiling", () => {
      const EDIT_INTERVAL_MS = 90_000;
      expect(EDIT_INTERVAL_MS).toBeLessThan(SYNC_QUIET_PERIOD_MS);

      const behindSince = BASE;
      let becameEligibleAt: number | null = null;

      // Half an hour of a PM working, polled at the real 30 second tick.
      for (let clock = BASE; clock <= BASE + 30 * 60_000; clock += 30_000) {
        const editsSoFar = Math.floor((clock - BASE) / EDIT_INTERVAL_MS);
        const lastEdit = BASE + editsSoFar * EDIT_INTERVAL_MS;

        const decision = decideSyncEligibility({
          updatedAt: t(lastEdit),
          behindSince: t(behindSince),
          now: t(clock),
        });

        if (decision.eligible) {
          becameEligibleAt = clock;
          expect(decision.reason).toBe("ceiling-reached");
          break;
        }
      }

      expect(becameEligibleAt).not.toBeNull();
      expect(becameEligibleAt! - behindSince).toBeLessThanOrEqual(
        SYNC_CEILING_MS + 30_000,
      );
    });

    it("does not fire the ceiling before it is due", () => {
      const decision = decideSyncEligibility({
        // Edited one second ago, so the quiet period cannot be what answers.
        updatedAt: t(BASE + SYNC_CEILING_MS - 1_000),
        behindSince: t(BASE),
        now: t(BASE + SYNC_CEILING_MS - 1),
      });

      expect(decision).toEqual({ eligible: false, reason: "quiet-period" });
    });

    it("treats the ceiling as reached only strictly after it", () => {
      // The quiet period has an exact-boundary test; this rule did not, so `>`
      // versus `>=` was pinned on one of the two and a reader seeing the
      // asymmetry would reasonably assume both. `updatedAt` is one millisecond
      // in, so the quiet period cannot be what answers.
      // updatedAt has to sit INSIDE the quiet period, or the quiet period
      // answers first and the ceiling boundary is never reached. My first
      // version of this test put it one millisecond after BASE, which is ten
      // minutes of settling, so it asserted the wrong rule.
      const exactly = decideSyncEligibility({
        updatedAt: t(BASE + SYNC_CEILING_MS - 1),
        behindSince: t(BASE),
        now: t(BASE + SYNC_CEILING_MS),
      });

      expect(exactly).toEqual({ eligible: false, reason: "quiet-period" });
    });

    it("prefers the quiet period as the reason when both rules would allow it", () => {
      const decision = decideSyncEligibility({
        updatedAt: t(BASE),
        behindSince: t(BASE),
        now: t(BASE + SYNC_CEILING_MS + 1),
      });

      // Both are satisfied here. The reason matters because it is what the
      // runner logs, and "ceiling-reached" in the logs is a signal that someone
      // is editing a report faster than it can be delivered.
      expect(decision).toEqual({
        eligible: true,
        reason: "quiet-period-elapsed",
      });
    });
  });

  describe("a missing behind_since anchor", () => {
    /**
     * The marking statement is supposed to make this impossible: it stamps
     * behind_since before the claim ever selects the row. If it is null anyway,
     * something upstream is broken, and the dangerous failure is doing the
     * quiet-period arithmetic anyway and pretending everything is fine, because
     * that silently reinstates the starvation hole for that row.
     */
    it("still allows the quiet period, and says the anchor is missing", () => {
      const decision = decideSyncEligibility({
        updatedAt: t(BASE),
        behindSince: null,
        now: t(BASE + SYNC_QUIET_PERIOD_MS + 1),
      });

      expect(decision).toEqual({
        eligible: true,
        reason: "quiet-period-elapsed-without-anchor",
      });
    });

    it("cannot reach the ceiling without an anchor, and says so", () => {
      const decision = decideSyncEligibility({
        updatedAt: t(BASE + SYNC_CEILING_MS),
        behindSince: null,
        now: t(BASE + SYNC_CEILING_MS + 1),
      });

      expect(decision).toEqual({
        eligible: false,
        reason: "quiet-period-without-anchor",
      });
    });
  });

  describe("boundaries", () => {
    it("treats the quiet period as elapsed only strictly after it", () => {
      const exactly = decideSyncEligibility({
        updatedAt: t(BASE),
        behindSince: t(BASE),
        now: t(BASE + SYNC_QUIET_PERIOD_MS),
      });

      expect(exactly.eligible).toBe(false);
    });

    it("handles a clock that has gone backwards without becoming eligible", () => {
      // NTP correction, or a row written by a database whose clock jumped.
      // Nothing here may turn a negative elapsed time into "overdue".
      //
      // The skew MUST exceed both windows, or this test is hollow: with a skew
      // smaller than the quiet period, an implementation using Math.abs() gives
      // the identical answer and the assertion proves nothing. Mutation-tested,
      // and the first version of this test (60s of skew against a 120s quiet
      // period) let exactly that mutant survive.
      const skew = SYNC_CEILING_MS + 60_000;
      expect(skew).toBeGreaterThan(SYNC_QUIET_PERIOD_MS);
      expect(skew).toBeGreaterThan(SYNC_CEILING_MS);

      const decision = decideSyncEligibility({
        updatedAt: t(BASE + skew),
        behindSince: t(BASE + skew),
        now: t(BASE),
      });

      expect(decision).toEqual({ eligible: false, reason: "quiet-period" });
    });
  });
});

describe("the input guard", () => {
  const valid = {
    updatedAt: new Date("2026-08-12T20:00:00Z"),
    behindSince: new Date("2026-08-12T19:00:00Z"),
    now: new Date("2026-08-12T20:05:00Z"),
  };

  it("names the field and the type when a raw SQL string arrives", () => {
    // The production shape: drizzle's driver returns a timestamp as text and
    // the store used to cast it. The old failure was
    // `input.now.getTime is not a function`, from inside the arithmetic.
    expect(() =>
      decideSyncEligibility({
        ...valid,
        now: "2026-08-12 20:05:00+00" as unknown as Date,
      }),
    ).toThrow(/needs a valid Date for now, got string/);
  });

  it("rejects an Invalid Date, which does answer getTime", () => {
    // The dangerous half. NaN compares false against everything, so this would
    // make every report ineligible for ever rather than raising anything.
    expect(() =>
      decideSyncEligibility({ ...valid, updatedAt: new Date("nonsense") }),
    ).toThrow(/needs a valid Date for updatedAt, got an Invalid Date/);
  });

  it("checks behindSince too, but still allows a real null", () => {
    expect(() =>
      decideSyncEligibility({
        ...valid,
        behindSince: 0 as unknown as Date,
      }),
    ).toThrow(/needs a valid Date for behindSince/);

    expect(() =>
      decideSyncEligibility({ ...valid, behindSince: null }),
    ).not.toThrow();
  });
});
