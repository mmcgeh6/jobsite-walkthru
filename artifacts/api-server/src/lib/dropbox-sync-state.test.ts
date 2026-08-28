import { describe, it, expect } from "vitest";
import { MAX_PERMANENT_SYNC_FAILURES } from "@workspace/db";
import {
  canRequestDropboxPush,
  deriveDropboxSyncStatus,
  pushUnavailableReason,
  type DropboxSyncRow,
  type DropboxSyncState,
} from "./dropbox-sync-state";

// The derivation is pure, so every one of these is a real assertion rather than
// a stub agreeing with itself. What none of them can prove is that the COLUMNS
// mean what this file thinks they mean; that is the sweeper's own suite, and the
// one place the two could drift is `MAX_PERMANENT_SYNC_FAILURES`, which is
// imported from the schema here rather than repeated.

const SYNCED_AT = new Date("2026-08-11T12:00:00.000Z");
const RETRY_AT = new Date("2026-08-11T13:00:00.000Z");

const row = (over: Partial<DropboxSyncRow> = {}): DropboxSyncRow => ({
  syncedRevision: null,
  syncedAt: null,
  retryAfter: null,
  permanentFailures: 0,
  transientFailures: 0,
  // NOT BEHIND by default, which is the honest pairing with a row that has
  // never synced anything: the marking statement writes this, and a fixture
  // that carried an anchor would put every test below down the behind path.
  behindSince: null,
  ...over,
});

const BEHIND_AT = new Date("2026-08-11T11:00:00.000Z");

describe("deriveDropboxSyncStatus", () => {
  it("says delivery is off before it says anything about the report", () => {
    // The state production is actually in: nothing starts the sweeper. Every
    // other vocabulary would render "waiting", which promises a delivery that
    // nothing is performing.
    const status = deriveDropboxSyncStatus(3, null, false);
    expect(status.state).toBe("off");
  });

  it("says off even for a report that has exhausted its attempts", () => {
    // Order matters here and nowhere else. A dead letter on a server that was
    // never going to try sends somebody to look at Dropbox for what is a
    // missing setting.
    const status = deriveDropboxSyncStatus(
      3,
      row({ permanentFailures: MAX_PERMANENT_SYNC_FAILURES }),
      false,
    );
    expect(status.state).toBe("off");
  });

  it("says a pre-cutoff report will not be sent, rather than calling it queued", () => {
    // The bug this state exists for. The sweeper filters on
    // `reports.updated_at >= epoch`, so a report from before go-live is never
    // picked up and has no sync row. Without this it derives as "pending":
    // queued, for ever, for a delivery that will never happen. That is the
    // `off` lie again, wearing a date instead of a switch.
    const status = deriveDropboxSyncStatus(2, null, true, {
      reportUpdatedAt: new Date("2026-07-01T00:00:00Z"),
      syncEpoch: new Date("2026-08-11T00:00:00Z"),
    });
    expect(status.state).toBe("excluded");
  });

  it("puts a report edited exactly at the cutoff IN scope", () => {
    // The marking statement is `>=`, so this must be `<`. If the two
    // comparisons disagree the report sits in a state nothing can move it out
    // of: the API says excluded, the sweeper says eligible, or the reverse.
    const epoch = new Date("2026-08-11T00:00:00Z");
    const status = deriveDropboxSyncStatus(2, null, true, {
      reportUpdatedAt: new Date(epoch),
      syncEpoch: epoch,
    });
    expect(status.state).toBe("pending");
  });

  it("is off, not excluded, when nothing is running at all", () => {
    // Order between the two. A report can be both, and "nobody is delivering
    // anything" is the more useful thing to say.
    const status = deriveDropboxSyncStatus(2, null, false, {
      reportUpdatedAt: new Date("2026-07-01T00:00:00Z"),
      syncEpoch: new Date("2026-08-11T00:00:00Z"),
    });
    expect(status.state).toBe("off");
  });

  it("says nothing about scope when no cutoff is known", () => {
    // A caller that does not know the epoch must not have every report
    // classified as in scope OR out of it by accident.
    const status = deriveDropboxSyncStatus(2, null, true, {
      reportUpdatedAt: new Date("2026-07-01T00:00:00Z"),
      syncEpoch: null,
    });
    expect(status.state).toBe("pending");
  });

  it("is synced when Dropbox holds the revision on screen", () => {
    const status = deriveDropboxSyncStatus(
      4,
      row({ syncedRevision: 4, syncedAt: SYNCED_AT }),
      true,
    );
    expect(status.state).toBe("synced");
    expect(status.syncedAt).toBe(SYNCED_AT);
    expect(status.hasStaleCopy).toBe(false);
  });

  it("is pending, not synced, one revision later", () => {
    // The whole point of the feature. `syncedAt` is still set, so a check that
    // asked "has it ever synced" would call this delivered.
    const status = deriveDropboxSyncStatus(
      5,
      row({ syncedRevision: 4, syncedAt: SYNCED_AT }),
      true,
    );
    expect(status.state).toBe("pending");
    expect(status.hasStaleCopy).toBe(true);
    expect(status.syncedAt).toBe(SYNCED_AT);
  });

  it("distinguishes a stale copy from nothing at all", () => {
    // Both are pending, and they are different problems for the person reading:
    // the contractor holding last week's report, against holding none.
    expect(deriveDropboxSyncStatus(2, null, true).hasStaleCopy).toBe(false);
    expect(
      deriveDropboxSyncStatus(2, row({ syncedRevision: 1 }), true).hasStaleCopy,
    ).toBe(true);
  });

  it("is retrying only once something has actually failed", () => {
    const status = deriveDropboxSyncStatus(
      2,
      row({ transientFailures: 1, retryAfter: RETRY_AT }),
      true,
    );
    expect(status.state).toBe("retrying");
    expect(status.nextAttemptAt).toBe(RETRY_AT);
  });

  it("does not call a healthy report mid-upload a failure", () => {
    // `retry_after` carries three meanings on one column, and one is the lease
    // held WHILE a sync is in flight. Reading it as evidence of a failure would
    // make every report flicker through "retrying" on its way to delivered.
    const status = deriveDropboxSyncStatus(
      2,
      row({ retryAfter: RETRY_AT, transientFailures: 0 }),
      true,
    );
    expect(status.state).toBe("pending");
    expect(status.nextAttemptAt).toBeNull();
  });

  it("is stuck at the cap, and not one attempt before it", () => {
    // Asserted on both sides of the boundary. A test that only checked the cap
    // passes against an off-by-one that dead-letters a report early, and early
    // is the expensive direction: it stops a deliverable that would have gone.
    const under = deriveDropboxSyncStatus(
      2,
      row({ permanentFailures: MAX_PERMANENT_SYNC_FAILURES - 1 }),
      true,
    );
    expect(under.state).toBe("pending");

    const at = deriveDropboxSyncStatus(
      2,
      row({ permanentFailures: MAX_PERMANENT_SYNC_FAILURES }),
      true,
    );
    expect(at.state).toBe("stuck");
  });

  it("offers no next attempt for a stuck report", () => {
    // The sweeper will not pick it up whatever the clock says, so a time here
    // would be an invented promise that it is coming back on its own.
    const status = deriveDropboxSyncStatus(
      2,
      row({
        permanentFailures: MAX_PERMANENT_SYNC_FAILURES,
        retryAfter: RETRY_AT,
      }),
      true,
    );
    expect(status.nextAttemptAt).toBeNull();
  });

  it("treats a report with no sync row as never delivered", () => {
    const status = deriveDropboxSyncStatus(1, null, true);
    expect(status.state).toBe("pending");
    expect(status.syncedAt).toBeNull();
    expect(status.hasStaleCopy).toBe(false);
  });

  it("does not say synced while the sweeper still has the report queued", () => {
    // THE RENAME AND RENDERER AXES, from this module's side. Both leave the
    // revisions equal by construction, so the content test alone reports the
    // contractor as holding the current copy while the sweeper is actively
    // trying to replace it. `behind_since` is the sweeper's own answer and the
    // only signal here that can see either axis.
    const status = deriveDropboxSyncStatus(
      4,
      row({ syncedRevision: 4, syncedAt: SYNCED_AT, behindSince: BEHIND_AT }),
      true,
    );

    expect(status.state).toBe("pending");
    // They hold a document, it is just the wrong one. Read off the revision
    // alone this said false, which tells a PM the contractor has nothing.
    expect(status.hasStaleCopy).toBe(true);
    expect(status.syncedAt).toBe(SYNCED_AT);
  });

  it("reports a repeatedly failing rename delivery as retrying, with its next attempt", () => {
    // The case that made this worth closing rather than carding. The name arm
    // now records a transient failure, and before this change that failure was
    // unreachable from here: the synced branch returned first, so the panel
    // showed a delivered report with no reason and no next attempt, and
    // `canRequestDropboxPush` offers a button only in `stuck`.
    const status = deriveDropboxSyncStatus(
      4,
      row({
        syncedRevision: 4,
        syncedAt: SYNCED_AT,
        behindSince: BEHIND_AT,
        transientFailures: 3,
        retryAfter: RETRY_AT,
      }),
      true,
    );

    expect(status.state).toBe("retrying");
    expect(status.nextAttemptAt).toBe(RETRY_AT);
  });

  it("still says synced when the content is current and the sweeper agrees", () => {
    // The control. Without it the two assertions above pass on an
    // implementation that never says `synced` at all.
    const status = deriveDropboxSyncStatus(
      4,
      row({ syncedRevision: 4, syncedAt: SYNCED_AT, behindSince: null }),
      true,
    );

    expect(status.state).toBe("synced");
    expect(status.hasStaleCopy).toBe(false);
    expect(status.nextAttemptAt).toBe(null);
  });
});

describe("canRequestDropboxPush", () => {
  it.each([
    ["stuck", true],
    // Refused, and the reason written here was wrong until `failing` landed.
    // It said reviving a retrying report risks clearing a lease; the route
    // does not clear `retry_after` at all. What it clears is both failure
    // counters, which reports the row as `pending`, whose copy promises
    // delivery in minutes while the wait still has up to half an hour to run.
    // See the docblock on canRequestDropboxPush.
    ["retrying", false],
    ["pending", false],
    ["synced", false],
    ["off", false],
  ] as Array<[DropboxSyncState, boolean]>)("%s -> %s", (state, allowed) => {
    expect(canRequestDropboxPush(state)).toBe(allowed);
  });

  it("allows exactly the one state nothing else can recover", () => {
    // MOVED to dropbox-sync-not-recovering.test.ts, where the list is driven
    // from a `satisfies Record<DropboxSyncState, true>` instead of the
    // hand-written array that used to sit here. That array claimed a new state
    // "has to be a decision" and enforced nothing: TypeScript accepts an array
    // literal NARROWER than the union it is annotated with, so when `failing`
    // was added this list stayed six long, silently, and the mutation it
    // exists to kill went on passing. Kept as a pointer rather than deleted,
    // because the claim was the load-bearing part and it was false.
    expect(canRequestDropboxPush("stuck")).toBe(true);
  });
});

describe("pushUnavailableReason", () => {
  it("gives a reason for every state where the control is unavailable", () => {
    // A disabled control with no reason is the failure this repo's own UI rules
    // call out by name. The pairing is asserted rather than the strings, so the
    // two functions cannot drift apart.
    // Same correction as above: the key set comes from a record the compiler
    // forces, so a state added to the union cannot quietly skip this loop.
    const everyState = {
      off: true,
      excluded: true,
      synced: true,
      pending: true,
      retrying: true,
      stuck: true,
      failing: true,
    } satisfies Record<DropboxSyncState, true>;
    for (const state of Object.keys(everyState) as DropboxSyncState[]) {
      const reason = pushUnavailableReason(state);
      if (canRequestDropboxPush(state)) {
        expect(reason).toBeNull();
      } else {
        expect(reason).toBeTruthy();
      }
    }
  });

  it("still gives a reason for a state nobody has written a sentence for", () => {
    // An EIGHTH state added on the server is not pushable, so without a catch-all
    // a PM gets a dead button and no explanation. Asserted with a value outside
    // the union on purpose: the point is what happens when this file is older
    // than the server.
    const future = "quarantined" as DropboxSyncState;
    expect(canRequestDropboxPush(future)).toBe(false);
    expect(pushUnavailableReason(future)).toBeTruthy();
  });

  it("explains the off case in terms of the site, not the report", () => {
    // The PM has done nothing wrong and nothing they do to this report will
    // help, so the sentence has to point away from it.
    expect(pushUnavailableReason("off")).toContain("not switched on");
  });
});
