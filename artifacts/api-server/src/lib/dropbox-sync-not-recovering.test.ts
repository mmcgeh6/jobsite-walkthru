import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAX_PERMANENT_SYNC_FAILURES,
  SYNC_FAILURES_BEFORE_NOT_RECOVERING,
} from "@workspace/db";
import { DropboxSyncState as WIRE_STATES } from "@workspace/api-zod";
import { BACKOFF_CEILING_MS, transientBackoffMs } from "./dropbox-sync-runner";
import {
  canRequestDropboxPush,
  deriveDropboxSyncStatus,
  pushUnavailableReason,
  type DropboxSyncRow,
  type DropboxSyncState,
} from "./dropbox-sync-state";

/**
 * The state that says a delivery has stopped recovering on its own.
 *
 * Everything here is driven from `SYNC_FAILURES_BEFORE_NOT_RECOVERING` rather
 * than from the number 6. A pin written as `toBe(6)` dies with the same edit
 * that breaks the product, which this repo has already paid for once.
 */

/**
 * EVERY state, in a form the compiler forces.
 *
 * `satisfies Record<DropboxSyncState, true>` is what makes this a guard: a
 * missing key and an extra key are both compile errors, so a state added to
 * the union has to be classified here before anything below runs. The version
 * of this that shipped before was a hand-written `DropboxSyncState[]` literal,
 * which TypeScript happily accepts while NARROWER than the union: adding
 * `failing` to the union left both lists silently five-sevenths complete, and
 * the mutation those lists exist to kill (opening `can_push` for a new state)
 * survived them.
 */
const EVERY_STATE = {
  off: true,
  excluded: true,
  synced: true,
  pending: true,
  retrying: true,
  stuck: true,
  failing: true,
} satisfies Record<DropboxSyncState, true>;

const ALL_STATES = Object.keys(EVERY_STATE) as DropboxSyncState[];

const REVISION = 4;
const RETRY_AT = new Date("2026-08-28T13:00:00.000Z");
const BEHIND_AT = new Date("2026-08-28T11:00:00.000Z");

const behindRow = (over: Partial<DropboxSyncRow> = {}): DropboxSyncRow => ({
  syncedRevision: null,
  syncedAt: null,
  retryAfter: RETRY_AT,
  permanentFailures: 0,
  transientFailures: SYNC_FAILURES_BEFORE_NOT_RECOVERING,
  behindSince: BEHIND_AT,
  ...over,
});

describe("the threshold is derived from the curve, not chosen", () => {
  it("is the first count whose PRECEDING wait was already the ceiling", () => {
    // The off-by-one is the whole subtlety and it is easy to get backwards.
    // The runner passes the count from BEFORE the failure being recorded
    // (`transientBackoffMs(candidate.transientFailures)`) while the store
    // writes `transient_failures + 1`, and this module reads the STORED value.
    // So the rule is about `N - 1`, and a test written against `N` computes a
    // different number and tempts the next reader to paper over it with a
    // bare `+ 1`.
    expect(transientBackoffMs(SYNC_FAILURES_BEFORE_NOT_RECOVERING - 1)).toBe(
      BACKOFF_CEILING_MS,
    );
  });

  it("is the FIRST such count, so the constant cannot drift upward either", () => {
    // Without this half, raising the constant to any larger number still
    // passes the assertion above, because the curve stays saturated for ever.
    // Both sides together pin the boundary: neither the constant nor the curve
    // can move without the other.
    expect(
      transientBackoffMs(SYNC_FAILURES_BEFORE_NOT_RECOVERING - 2),
    ).toBeLessThan(BACKOFF_CEILING_MS);
  });

  it("costs about half an hour on the ordinary path", () => {
    // Documented rather than asserted loosely: this is what the state MEANS in
    // wall-clock terms when nothing bypasses the curve, and it is the number
    // the card and the panel copy are written against. Summed from the real
    // function so it moves if the curve does.
    let elapsedMs = 0;
    for (let n = 0; n < SYNC_FAILURES_BEFORE_NOT_RECOVERING - 1; n++) {
      elapsedMs += transientBackoffMs(n);
    }
    expect(Math.round(elapsedMs / 60_000)).toBe(31);
  });
});

describe("the wire contract and the union cannot drift", () => {
  it("carries exactly the states this module can produce", () => {
    // The gap this closes, and it is a real one rather than a formality:
    // nothing validates a response against the spec on the server, and adding
    // a member to the TS union without touching `openapi.yaml` compiles AND
    // passes the codegen-drift gate, because an unchanged spec regenerates
    // unchanged output. That ships a contract violation with every check
    // green. Comparing the compiler-forced key set against the GENERATED
    // values fails in both directions.
    expect([...ALL_STATES].sort()).toEqual(Object.values(WIRE_STATES).sort());
  });
});

describe("deriveDropboxSyncStatus, the not-recovering state", () => {
  it("still calls it retrying one failure below the threshold", () => {
    const status = deriveDropboxSyncStatus(
      REVISION,
      behindRow({
        transientFailures: SYNC_FAILURES_BEFORE_NOT_RECOVERING - 1,
      }),
      true,
    );
    expect(status.state).toBe("retrying");
  });

  it("says it has stopped recovering AT the threshold", () => {
    const status = deriveDropboxSyncStatus(REVISION, behindRow(), true);
    expect(status.state).toBe("failing");
  });

  it("stays there as the count climbs past it", () => {
    const status = deriveDropboxSyncStatus(
      REVISION,
      behindRow({
        transientFailures: SYNC_FAILURES_BEFORE_NOT_RECOVERING + 40,
      }),
      true,
    );
    expect(status.state).toBe("failing");
  });

  it("names the next attempt when there is one", () => {
    const status = deriveDropboxSyncStatus(REVISION, behindRow(), true);
    expect(status.nextAttemptAt).toEqual(RETRY_AT);
  });

  it("reports no next attempt when the recovery sweep cleared the wait", () => {
    // NOT an edge case, which is why it is asserted rather than assumed.
    // `clearDeepTransientBackoff` nulls `retry_after` for every row further
    // out than a lease with a transient count and no permanent one, and a
    // report at the backoff ceiling qualifies by construction. It deliberately
    // does not reset the counter, so this exact shape, failing with no wait,
    // is the common one after any other report delivers successfully. Anything
    // rendering a countdown from this field has to survive it.
    const status = deriveDropboxSyncStatus(
      REVISION,
      behindRow({ retryAfter: null }),
      true,
    );
    expect(status.state).toBe("failing");
    expect(status.nextAttemptAt).toBeNull();
  });

  it("says whether the contractor is holding an older copy or nothing", () => {
    // The panel branches its sentence on this and the two branches send a PM
    // to do different things, so a `failing` return that hard-coded either
    // answer would be a lie in one of the two cases.
    const nothing = deriveDropboxSyncStatus(REVISION, behindRow(), true);
    expect(nothing.state).toBe("failing");
    expect(nothing.hasStaleCopy).toBe(false);

    const older = deriveDropboxSyncStatus(
      REVISION,
      behindRow({ syncedRevision: REVISION - 1, syncedAt: BEHIND_AT }),
      true,
    );
    expect(older.state).toBe("failing");
    expect(older.hasStaleCopy).toBe(true);
  });
});

describe("precedence: what beats not-recovering, and what it beats", () => {
  it("says off first, because the site was never going to try", () => {
    const status = deriveDropboxSyncStatus(REVISION, behindRow(), false);
    expect(status.state).toBe("off");
  });

  it("says excluded first, because the sweeper will never list it", () => {
    const status = deriveDropboxSyncStatus(REVISION, behindRow(), true, {
      reportUpdatedAt: new Date("2026-01-01T00:00:00.000Z"),
      syncEpoch: new Date("2026-08-11T00:00:00.000Z"),
    });
    expect(status.state).toBe("excluded");
  });

  it("says stuck first, and that is what keeps the push button reachable", () => {
    // Both counters can be high at once: nothing resets one when the other
    // moves. Answering `failing` here would take `can_push` away from the ONLY
    // state a push revives, and would name a next attempt taken from the
    // permanent spacing for a report `listCandidates` no longer lists, which
    // is the invented promise the stuck branch nulls the field to avoid.
    const status = deriveDropboxSyncStatus(
      REVISION,
      behindRow({ permanentFailures: MAX_PERMANENT_SYNC_FAILURES }),
      true,
    );
    expect(status.state).toBe("stuck");
    expect(status.nextAttemptAt).toBeNull();
    expect(canRequestDropboxPush(status.state)).toBe(true);
  });

  it("says synced for a delivered report, whatever the counter says", () => {
    // Deliberately constructed rather than reachable: `recordSuccess` and
    // `recordNothingToSend` both zero the counter, so the sweeper cannot
    // produce this row. That is exactly why it needs a fixture. Without one,
    // moving the new branch above the `inSync` check passes every other test
    // in this file while telling a PM that a report the contractor already has
    // is failing to reach them.
    const status = deriveDropboxSyncStatus(
      REVISION,
      behindRow({
        syncedRevision: REVISION,
        syncedAt: BEHIND_AT,
        behindSince: null,
      }),
      true,
    );
    expect(status.state).toBe("synced");
  });
});

describe("the push control", () => {
  it("stays refused, and the whole set is still exactly one state", () => {
    // Driven from the compiler-forced key set above, so a state added later
    // cannot slip through as pushable by default.
    expect(ALL_STATES.filter(canRequestDropboxPush)).toEqual(["stuck"]);
  });

  it("explains itself in words that are not another state's words", () => {
    // The mutation this exists to kill: DELETE the `failing` case from
    // `pushUnavailableReason`. It falls through to the catch-all, which
    // returns a perfectly non-null generic sentence, so every assertion that
    // only checks truthiness stays green while the acceptance criterion
    // "the reason is specific rather than generic" is gone.
    const reasons = ALL_STATES.filter((s) => !canRequestDropboxPush(s)).map(
      (s) => pushUnavailableReason(s),
    );
    expect(new Set(reasons).size).toBe(reasons.length);
    expect(pushUnavailableReason("failing")).toContain("Dropbox connection");
  });

  it("tells a PM what to have looked at, not that it is being handled", () => {
    // The failure to avoid is a sentence that reads like `retrying`'s. A PM
    // cannot repair a connection, so the only thing this sentence can buy is a
    // message they can forward to somebody who can.
    const failing = pushUnavailableReason("failing") ?? "";
    expect(failing).not.toBe(pushUnavailableReason("retrying"));
    expect(failing).toContain("needs checking");
  });
});

describe("the mocked copies of these constants cannot drift from the real ones", () => {
  /**
   * Seventeen test files mock `@workspace/db` wholesale, because importing it
   * for real throws without `DATABASE_URL` and opens a pool. Each one hands
   * back its own hand-written copy of these two numbers, and nothing checked
   * them against the schema: one of those files already carries the comment
   * "nothing typechecks a mock factory, so nothing would have said so".
   *
   * WHAT DRIFT COSTS, in the direction that does not announce itself. A stale
   * copy does not crash; every route test in that file goes on passing against
   * a threshold the product no longer uses, which is a suite agreeing with
   * itself. The direction that DOES crash is worth naming too, because it is
   * how this test came to exist: a mock that omits an export throws only when
   * the missing name is READ, so adding the second constant turned exactly one
   * test in one file into an unexplained 500 while sixteen other files sat on
   * the same landmine, waiting for a fixture that reached the same line.
   *
   * Reads the SOURCE rather than importing the mocks, which is this
   * repository's existing idiom for a fact a compiler cannot see, and is the
   * only option here: a mock factory is hoisted and cannot be inspected from
   * outside the file it lives in.
   */
  const REAL: Record<string, number> = {
    MAX_PERMANENT_SYNC_FAILURES,
    SYNC_FAILURES_BEFORE_NOT_RECOVERING,
  };

  // BOTH halves are relative to the REPOSITORY, not to this file's directory,
  // and that is not pedantry: `git grep` reports paths relative to the CURRENT
  // DIRECTORY by default, so the first version of this listed the right files
  // under the wrong names and every read failed with ENOENT. `--full-name`
  // fixes the listing and `--show-toplevel` gives the root to resolve them
  // against, instead of counting `..` segments that a file move would silently
  // invalidate.
  const repoRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], {
    encoding: "utf8",
    cwd: dirname(fileURLToPath(import.meta.url)),
  }).trim();

  // FILTERED TO FILES THAT ACTUALLY MOCK THE MODULE, because the first
  // spelling matched THIS file: naming the constant in an assertion looks
  // identical to mocking it when the instrument is a substring. That is the
  // scan-counts-its-own-source trap, and the fix is to describe the real
  // population, "files that replace @workspace/db", rather than "files
  // containing a word".
  const sources = new Map<string, string>(
    execFileSync(
      "git",
      [
        "grep",
        "-l",
        "--full-name",
        "MAX_PERMANENT_SYNC_FAILURES:",
        "--",
        "*.test.ts",
      ],
      { encoding: "utf8", cwd: repoRoot },
    )
      .split("\n")
      .filter(Boolean)
      .map((file) => [file, readFileSync(resolve(repoRoot, file), "utf8")]),
  );

  // THE NEEDLE IS ASSEMBLED, and that is load-bearing rather than clever. A
  // literal here would appear in THIS file's own source, so the filter would
  // match the file doing the filtering, which is what the previous two
  // attempts did: first on the constant's name, then on the mock call itself.
  // A scan whose instrument is a substring of its own text always finds one
  // false member, and the member it finds is the scanner.
  const MOCK_CALL = ["vi", ".mock(", '"@workspace/db"'].join("");
  const mockingFiles = [...sources]
    .filter(([, source]) => source.includes(MOCK_CALL))
    .map(([file]) => file);

  it("finds the files at all, so a rename cannot make this pass vacuously", () => {
    // A scan that reads nothing exits clean, which is the failure mode this
    // repository has paid for more than once. The count is asserted as a floor
    // rather than an exact number so adding a test file is not a chore.
    expect(mockingFiles.length).toBeGreaterThanOrEqual(17);
  });

  it.each(Object.keys(REAL))("%s matches the schema everywhere", (name) => {
    const wrong: string[] = [];
    let seen = 0;
    for (const file of mockingFiles) {
      const source = sources.get(file) ?? "";
      const found = source.match(new RegExp(`${name}:\\s*(\\d+)`));
      if (!found) {
        wrong.push(`${file}: does not mock ${name} at all`);
        continue;
      }
      seen++;
      if (Number(found[1]) !== REAL[name]) {
        wrong.push(`${file}: mocks ${found[1]}, schema says ${REAL[name]}`);
      }
    }
    expect(wrong).toEqual([]);
    // Counted rather than trusted: a regex that matched nothing would leave
    // `wrong` empty too, and this assertion is what tells those two apart.
    expect(seen).toBe(mockingFiles.length);
  });
});
