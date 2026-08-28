import {
  MAX_PERMANENT_SYNC_FAILURES,
  SYNC_FAILURES_BEFORE_NOT_RECOVERING,
} from "@workspace/db";

/**
 * What a project manager is told about a report's delivery to TME's Dropbox.
 *
 * PURE, and separated from the store for the reason the sweeper's rules already
 * are: `pnpm run test` has no Postgres, so a rule written into SQL is a rule no
 * assertion can reach, and this repo's recorded recurring defect is a test whose
 * name promises what its assertions never check.
 *
 * The vocabulary is deliberately about the DELIVERABLE rather than about the
 * machinery. A PM does not know what a revision is and should not have to: the
 * question they are actually asking is "does the general contractor have the
 * version I am looking at".
 */
export type DropboxSyncState =
  /**
   * Delivery is not switched on for this server at all.
   *
   * NOT a variant invented for completeness, and NOT dead code. It is the
   * state of any deployment where `startDropboxSync` refused: a missing
   * credential, root folder or `DROPBOX_SYNC_EPOCH`. Production has been
   * delivering since 2026-08-11, so this is no longer the normal case, and
   * this comment said it was for a day afterwards.
   *
   * With any other vocabulary every report on such a deployment would read as
   * "waiting", which is a promise the product is not keeping. A screen that
   * says a report is on its way when nothing is moving it is worse than a
   * screen that says nothing.
   */
  | "off"
  /**
   * Delivery is running, but this report is older than its cutoff.
   *
   * Also not a variant invented for completeness. The sweeper's own marking
   * statement filters on `reports.updated_at >= epoch`, so a report from before
   * go-live is never picked up, has no sync row, and would otherwise derive as
   * `pending`: "queued" for a delivery that will never happen, for ever. That is
   * the `off` lie again, wearing a date instead of a switch.
   *
   * It is honestly recoverable and the wording says how: editing the report
   * moves `updated_at` past the cutoff and brings it into scope. A push button
   * would not, because the sweeper's SQL would still not list it.
   */
  | "excluded"
  /** Dropbox holds the version the PM is looking at. */
  | "synced"
  /** Behind, and waiting its turn. Nothing has gone wrong. */
  | "pending"
  /** Behind, and the last attempt failed on something outside this report. */
  | "retrying"
  /**
   * Behind, still being retried, and no longer recovering on its own.
   *
   * The difference from `retrying` is repetition, not kind: the same faults,
   * `SYNC_FAILURES_BEFORE_NOT_RECOVERING` times in a row with no success in
   * between. Before this existed the panel told a project manager the last
   * attempt "did not go through" and named the next one, in muted grey, for
   * ever, because `transient_failures` caps nowhere: `listCandidates` gates on
   * `permanent_failures` alone and the backoff only ceilings the WAIT. A
   * revoked token or an account over quota answers the same way for months and
   * every sentence the product offered was reassuring.
   *
   * NOTHING ABOUT THE SWEEPER CHANGES HERE. This report is still listed, still
   * claimed and still tried on the sweeper's own timer, and its own next
   * success clears the counter and takes it straight back to `synced`. That
   * self-healing is the whole reason a threshold on THIS counter is safe where
   * one on `permanent_failures` would dead-letter the population.
   *
   * ITS OWN success, precisely. An earlier version of this said "one success
   * anywhere", which is wrong and wrong in the reassuring direction: another
   * report delivering runs the recovery sweep, and that clears deep WAITS
   * while deliberately leaving `transient_failures` alone. Only
   * `recordSuccess` on this row resets it.
   *
   * It is therefore not a quieter `stuck`. `stuck` has been given up on and
   * only a push revives it; this one is still coming, it has simply stopped
   * being reasonable to describe as a wait.
   */
  | "failing"
  /**
   * Given up on. Only an explicit push revives it.
   *
   * This is the state the whole card exists for: before it, a report that
   * exhausted its attempts was visible only to somebody willing to run SQL.
   */
  | "stuck";

/** The columns this derivation reads. A subset of `report_dropbox_syncs`. */
export interface DropboxSyncRow {
  syncedRevision: number | null;
  syncedAt: Date | null;
  retryAfter: Date | null;
  permanentFailures: number;
  transientFailures: number;
  /**
   * The sweeper's OWN answer to "is this report behind", set by the marking
   * statement and cleared by whatever ends that behind-life.
   *
   * Read here rather than re-deriving the predicate, which is the whole point:
   * the sweeper decides on three axes and this module is given one of them, so
   * any comparison written here would be a fourth copy of a question that
   * already exists in three places and would drift from them.
   *
   * Both call sites already select the whole sync row, so this costs no new
   * plumbing.
   */
  behindSince: Date | null;
}

export interface DropboxSyncStatus {
  state: DropboxSyncState;
  /** When Dropbox last received this report, or null if it never has. */
  syncedAt: Date | null;
  /**
   * True when Dropbox holds an OLDER version rather than none at all.
   *
   * The difference matters to the person reading it: "the contractor has last
   * week's copy" and "the contractor has nothing" are different problems, and
   * both are `pending` here.
   */
  hasStaleCopy: boolean;
  /** Earliest the sweeper may try again, when it is waiting on a clock. */
  nextAttemptAt: Date | null;
}

/**
 * Decide what to tell a PM about one report.
 *
 * `enabled` is whether this server can deliver at all, which is a property of
 * the deployment rather than of the report, and it is checked FIRST. Reporting
 * `stuck` on a server that was never going to try anything would send somebody
 * to look at Dropbox for a problem that is a missing setting.
 *
 * NOTHING FROM `last_error` REACHES THIS. That column is operator-facing by its
 * own doc comment: it carries whatever Dropbox said, which is a third party's
 * prose about a client's account, and the rest of this API is deliberately
 * generic about failure for the same reason. A PM needs to know that delivery
 * stopped and that a button restarts it, not what an HTTP 409 said.
 */
export function deriveDropboxSyncStatus(
  reportRevision: number,
  row: DropboxSyncRow | null,
  enabled: boolean,
  /**
   * When the report last changed, and the cutoff the running sweeper uses.
   *
   * Both or neither. They are only meaningful together, and passing them as one
   * argument is what stops a caller supplying the cutoff and forgetting the date
   * it has to be compared against.
   */
  scope?: { reportUpdatedAt: Date; syncEpoch: Date | null },
): DropboxSyncStatus {
  const syncedAt = row?.syncedAt ?? null;
  const syncedRevision = row?.syncedRevision ?? null;
  // The sweeper's own verdict, and it is what stops this function answering a
  // narrower question than the one the reader is asking. See the field's
  // docblock: the content test below can only see one of three axes.
  const sweeperSaysBehind = (row?.behindSince ?? null) !== null;
  const contentDelivered = syncedRevision === reportRevision;
  const inSync = contentDelivered && !sweeperSaysBehind;
  // A stale copy, not merely "has ever synced". `syncedAt` survives the report
  // going behind again, which is exactly the case this describes.
  //
  // `!inSync` rather than a revision comparison, because a rename leaves the
  // revisions equal while the contractor holds a document naming a jobsite that
  // no longer exists. That is the definition of an older copy, and reading it
  // off the revision alone would tell a PM the contractor has NOTHING.
  const hasStaleCopy = syncedRevision !== null && !inSync;

  if (!enabled) {
    return { state: "off", syncedAt, hasStaleCopy, nextAttemptAt: null };
  }

  // After `off` and before everything else. A report can be both out of scope
  // and dead-lettered, from an earlier run with a different cutoff, and the
  // useful thing to say is the one the reader can act on: the sweeper is not
  // going to look at this until somebody edits it.
  //
  // `<` and not `<=`, matching `r.updated_at >= epoch` in the marking statement.
  // A report updated at exactly the cutoff IS in scope, and the two comparisons
  // have to agree or a report sits in a state nothing can move it out of.
  if (
    scope?.syncEpoch &&
    scope.reportUpdatedAt.getTime() < scope.syncEpoch.getTime()
  ) {
    return { state: "excluded", syncedAt, hasStaleCopy, nextAttemptAt: null };
  }

  // Checked BEFORE the up-to-date comparison, and the order is now load-bearing
  // in both directions rather than one.
  //
  // It used to say a dead-lettered report is by definition behind, so the two
  // could not both be true, and that stopped being true when the sweeper gained
  // a second reason to consider a report behind. A report can now be behind on
  // the RENDERER while `synced_revision` equals `revision`, so both branches can
  // match one row and this order is what decides. `stuck` first is still the
  // right answer: a report nothing will pick up again is the more urgent thing
  // to say.
  if (row && row.permanentFailures >= MAX_PERMANENT_SYNC_FAILURES) {
    return {
      state: "stuck",
      syncedAt,
      hasStaleCopy,
      // Deliberately null. The sweeper will not pick this up again whatever the
      // clock says, so offering a time would be an invented promise.
      nextAttemptAt: null,
    };
  }

  // IN SYNC MEANS BOTH: the content the client holds is current, AND the sweeper
  // does not consider this report behind for some other reason.
  //
  // The second half was missing and it mattered. The sweeper decides on three
  // axes, the delivered revision, the renderer that drew the delivered file, and
  // the jobsite name printed on it, and this function used to be given only the
  // first. So a report whose renderer had improved, or whose jobsite had been
  // renamed, read as `synced` here while the sweeper had it queued. Both of
  // those leave the revisions equal by construction, which is exactly why the
  // content test cannot see them.
  //
  // Worse than a stale label: this branch returns BEFORE the failure branch, so
  // a report failing that delivery over and over reported `synced` with no next
  // attempt and no reason, and `canRequestDropboxPush` offers a button only in
  // `stuck`, so there was no way back either. Four independent reviewers raised
  // it, which is the reason it is closed here rather than carded.
  //
  // `behind_since` rather than a comparison of our own. It is the sweeper's own
  // answer, written by the marking statement, so this cannot drift from the
  // predicate the way a fourth hand-written copy of it would.
  //
  // ONE WINDOW REMAINS, bounded and self-correcting: between the edit or rename
  // and the tick that anchors it, at most one tick, this still reads `synced`.
  // Closing that would mean re-deriving the predicate here, which is the thing
  // this deliberately does not do.
  if (inSync) {
    return {
      state: "synced",
      syncedAt,
      hasStaleCopy: false,
      nextAttemptAt: null,
    };
  }

  // `transientFailures`, not `retryAfter`, decides whether anything has gone
  // wrong. `retry_after` carries four meanings on one column, and one of them
  // is the lease held while a sync is in flight, so a healthy report mid-upload
  // has a future `retry_after` and no failure at all.
  // ONE READ of the counter for both the state and the wait. Two reads is how
  // a report comes back saying it is not recovering and then names a next
  // attempt derived from a different number.
  const failures = row?.transientFailures ?? 0;
  const hasFailed = failures > 0;
  // LAST, after `inSync`, and the position is load-bearing in both directions.
  //
  // Above the permanent cap it would take `can_push` away from the only state
  // a push revives, for a row carrying both counters, which is reachable
  // because neither counter touches the other. Above `inSync` it would report
  // a delivered report as failing on the strength of a counter its own
  // delivery has not yet cleared.
  const state: DropboxSyncState = !hasFailed
    ? "pending"
    : failures >= SYNC_FAILURES_BEFORE_NOT_RECOVERING
      ? "failing"
      : "retrying";
  return {
    state,
    syncedAt,
    hasStaleCopy,
    // SAME RULE AS `retrying`, INCLUDING THE NULL, and the null is reachable
    // rather than theoretical, though it is NOT the common case. Two earlier
    // versions of this comment overstated it in both directions, so here is
    // the measured shape.
    //
    // `clearDeepTransientBackoff` nulls `retry_after` for rows more than a
    // lease further out with a transient count AND NO PERMANENT ONE, and it
    // runs only after some report delivers successfully in that tick. A
    // `failing` row at the thirty minute ceiling satisfies the wait clause,
    // but not necessarily the permanent clause, and the sweep does not run at
    // all while nothing is succeeding. So for the causes this state exists for,
    // a revoked token or an account over quota, every report fails, the sweep
    // never fires, and the wait is always populated.
    //
    // The null arrives when this report has a fault of its own while others
    // are delivering. Rare, real, and the reason nothing may render a
    // countdown from this field without handling it.
    nextAttemptAt: hasFailed ? (row?.retryAfter ?? null) : null,
  };
}

/**
 * Whether a PM may ask for this report to be pushed again.
 *
 * EXACTLY ONE STATE, and the reason recorded here was WRONG until `failing`
 * was added, which is worth keeping rather than quietly replacing. It said a
 * push on a retrying report could clear a LEASE out from under a live upload,
 * because `retry_after` carries four meanings on one column. That is true of
 * the column and false of the route: the push deliberately does not clear
 * `retry_after` at all, and says so at its own write. Anyone reasoning from
 * the old paragraph would refuse a push for a hazard the code had already
 * closed, and would miss the one it actually has.
 *
 * THE REAL REASON, measured at the route: a push zeroes BOTH counters. So
 * pushing anything waiting out a backoff leaves the clock untouched and moves
 * the state to `pending`, whose panel copy promises delivery a few minutes
 * after the last edit, for a report parked for up to thirty. That is the same
 * reassuring lie `failing` exists to stop telling, and a button that produces
 * it is worse than a button that explains itself. The case gets STRONGER with
 * the wait, so `failing` is refused for the same reason as `retrying` rather
 * than a weaker version of it.
 *
 * A discriminator does exist, and refusing is a choice rather than a limit.
 * The route runs inside a transaction holding the row, with the database
 * clock, where the store's own arithmetic separator (further out than a lease
 * cannot BE a lease) is directly runnable. Widening this signature to take a
 * clock is a card, not a line, and it buys a button for a report that is
 * already coming back on its own.
 *
 * `pending` is refused on purpose rather than made a no-op. It already means
 * queued, so a button there does nothing while looking like it did something,
 * and a control that lies about having worked is worse than one that explains
 * why it is unavailable.
 */
export function canRequestDropboxPush(state: DropboxSyncState): boolean {
  return state === "stuck";
}

/**
 * Why the push control is unavailable, in words a PM can act on.
 *
 * Null EXACTLY when a push is allowed, and that pairing is enforced here rather
 * than left to the six cases below lining up with `canRequestDropboxPush` by
 * hand. The two functions answer the same question from opposite sides, and the
 * failure mode of letting them drift is a disabled control that explains
 * nothing, which this repo's UI rules name outright.
 *
 * The catch-all is not padding. Add an EIGHTH state on the server and it is
 * not pushable, so without a sentence here a PM would get a dead button and no
 * reason; a vague reason is worse than a specific one and far better than none.
 */
export function pushUnavailableReason(state: DropboxSyncState): string | null {
  if (canRequestDropboxPush(state)) return null;
  switch (state) {
    case "off":
      return "Dropbox delivery is not switched on for this site.";
    case "synced":
      return "Dropbox already has this version.";
    case "pending":
      return "This report is already queued to be sent.";
    case "excluded":
      // Actionable, which is why it is worded around the edit rather than
      // around the cutoff. Sending it again would not help: the sweeper's own
      // query would still not list it.
      return "This report is older than the delivery cutoff. Editing it will put it back in the queue.";
    case "retrying":
      // Not a refusal a PM should try to work around. It is coming back on its
      // own, and the panel shows when.
      return "This report is already being retried automatically.";
    case "failing":
      // NAMES THE THING TO CHECK, and that is the whole difference from the
      // line above it. A PM cannot repair a Dropbox connection, so their only
      // move is telling whoever administers it, and a message they can forward
      // without diagnosing anything has to say what to look at. "Being retried
      // automatically" is true here too, and would explain nothing new about
      // why this particular button is dead.
      //
      // Says nothing about WHY it failed, like every other string in this
      // file: `last_error` is a third party's prose about the client's own
      // account. "The connection needs checking" names a thing to inspect, not
      // a diagnosis.
      return "Sending again would fail the same way. The Dropbox connection itself needs checking.";
    default:
      return "This report cannot be sent again right now.";
  }
}

/**
 * The wire shape, built in ONE place.
 *
 * Both the report read path and the push endpoint answer with this. Returning a
 * hand-rolled object from each is the shape of bug this codebase already names
 * on `buildReportResponse` and on `loadReportDocument`: two mappings that have
 * to agree, and nothing able to see the day they stop.
 *
 * Dates go out as ISO instants rather than as calendar days, unlike a finding's
 * added date. A delivery is a moment and the client renders it relative, so the
 * timezone question the calendar-day helper exists to settle does not arise.
 */
export function dropboxSyncResponse(status: DropboxSyncStatus) {
  return {
    state: status.state,
    synced_at: status.syncedAt?.toISOString() ?? null,
    has_stale_copy: status.hasStaleCopy,
    next_attempt_at: status.nextAttemptAt?.toISOString() ?? null,
    can_push: canRequestDropboxPush(status.state),
    push_unavailable_reason: pushUnavailableReason(status.state),
  };
}
