/**
 * A deadline for work a request is waiting on.
 *
 * Express hands a handler no `AbortSignal`, and this repo's own generated client
 * applies no default timeout, so anything a route awaits from a third party runs
 * unbounded unless the route bounds it. Two things end it: a timer, and the
 * client going away.
 *
 * EXTRACTED RATHER THAN INLINED, and the reason is testability rather than
 * tidiness. Driving the timer through the route means fake timers inside
 * supertest, which freezes the real sockets supertest needs; this project has
 * already recorded that trap once, for a debounce. So the untestable half is
 * separated from the route and tested here with a fake response object, which is
 * this project's own recorded lesson: inject the untestable half, not the whole.
 *
 * Without a separate unit, a route test that asserts "the signal is aborted
 * after the response" is satisfied by the close handler ALONE, so deleting the
 * timer leaves it green. That was measured.
 */
export interface DeadlineTarget {
  /** `res`, narrowed to the one thing this needs. */
  on(event: "close", listener: () => void): unknown;
}

export interface RequestDeadline {
  signal: AbortSignal;
  /** Always call this, or the timer keeps the event loop reference alive. */
  done(): void;
  /** True when the TIMER fired, as opposed to the client going away. */
  expired(): boolean;
  /** True when the client went away before the work finished. */
  clientGone(): boolean;
}

/**
 * Bound one request's wait on something outside this process.
 *
 * Returns a signal to hand to that work, plus the two questions the caller has to
 * be able to answer afterwards. `done()` must be called on every path, including
 * a throw, or the timer holds a reference to the controller for the whole budget
 * on every request.
 *
 * The module comment above says WHY this is a separate unit; this is WHAT it
 * gives you. Both were attached to the interface before, so a reader who jumped
 * to the function found nothing.
 */
export function requestDeadline(
  res: DeadlineTarget,
  ms: number,
): RequestDeadline {
  const controller = new AbortController();
  // WHICH of the two ends fired has to be answerable, or the caller cannot tell
  // its own timeout from a phone walking out of signal. Those want opposite
  // handling: a timeout is a bounded wait on a third party and belongs in the
  // response and the log, while a disconnect is ordinary navigation and belongs
  // in neither. Without this the abort reached the route as a bare error, was
  // classified as a server fault, and every PM who left a report while the
  // lookup was still running wrote an ERROR line plus a doomed write to a closed
  // socket. On a jobsite connection that is most of them, in the log that is the
  // only place the delivery pipeline's real faults surface.
  let timedOut = false;
  let closed = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, ms);
  // A response that finishes normally also fires `close`, which is harmless: the
  // work is already done and aborting a settled operation is a no-op. `done()`
  // is what distinguishes the two, by clearing the timer first.
  res.on("close", () => {
    closed = true;
    clearTimeout(timer);
    controller.abort();
  });
  let finished = false;
  return {
    signal: controller.signal,
    done() {
      finished = true;
      clearTimeout(timer);
    },
    expired: () => timedOut,
    // Only if the client went away BEFORE the work finished. After `done()` the
    // close event is just the response ending.
    clientGone: () => closed && !finished,
  };
}

/**
 * What a failure on a deadline-bounded request path actually IS.
 *
 * A pure function, and extracted for the reason this project keeps relearning:
 * the route's own branches cannot be driven from a supertest test. The timer
 * needs fake timers, which freeze the sockets supertest depends on, and the
 * disconnect branch deliberately writes no response, so the request simply hangs
 * and the test times out. A first attempt spied on this module's namespace to
 * force each verdict; ESM namespace spying leaked between tests and hung the
 * ones after it, which is a worse outcome than no test.
 *
 * So the decision lives here where it can be called directly, and the route
 * dispatches on it.
 */
export type FailureVerdict =
  /** The client went away first. Nothing to say, nobody to say it to. */
  | "abandoned"
  /** Our own budget ran out waiting on a third party. */
  | "timeout"
  /** The request cannot be satisfied and no retry helps. */
  | "unusable"
  /** The third party failed. */
  | "upstream"
  /** Our fault. */
  | "server";

/**
 * Decide which of the five things a failure on this path actually was.
 *
 * The two predicates are injected rather than imported so this stays free of any
 * particular third party's error type: the caller says what "upstream" and
 * "unusable" mean for it. The ORDER the checks run in is the substance of the
 * function and is argued for inline.
 */
export function classifyDeadlineFailure(
  err: unknown,
  deadline: Pick<RequestDeadline, "expired" | "clientGone">,
  isUpstreamError: (err: unknown) => boolean,
  isUnusable: (err: unknown) => boolean,
): FailureVerdict {
  // ORDER MATTERS, and this is the order the outcomes have to be read in.
  //
  // The client leaving is checked FIRST because it is the only one where there
  // is no response to write: checking it later means a doomed write to a closed
  // socket and an error line for ordinary navigation.
  if (deadline.clientGone()) return "abandoned";
  // Then our own timer, because an abort carries no reason and would otherwise
  // be indistinguishable from a server fault.
  if (deadline.expired()) return "timeout";
  // Then the two error kinds, unusable before upstream: a stored value this
  // product cannot use is not the third party's failure even though it is
  // reported through the third party's error type.
  if (isUnusable(err)) return "unusable";
  if (isUpstreamError(err)) return "upstream";
  return "server";
}
