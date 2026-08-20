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
}

export function requestDeadline(
  res: DeadlineTarget,
  ms: number,
): RequestDeadline {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  // The client hanging up ends it too. A response that finishes normally also
  // fires `close`, which is harmless: the work is already done by then and
  // aborting a settled operation is a no-op.
  res.on("close", () => {
    clearTimeout(timer);
    controller.abort();
  });
  return {
    signal: controller.signal,
    done() {
      clearTimeout(timer);
    },
  };
}
