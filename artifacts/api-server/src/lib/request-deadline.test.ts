import { describe, it, expect, vi } from "vitest";
import { requestDeadline, classifyDeadlineFailure } from "./request-deadline";

/**
 * A response, reduced to the one event this cares about.
 *
 * A fake rather than a real `ServerResponse`, because a real one needs a socket
 * and this file exists precisely so the timer can be driven without one.
 */
const fakeRes = () => {
  const listeners: Array<() => void> = [];
  return {
    on(_event: "close", listener: () => void) {
      listeners.push(listener);
      return this;
    },
    close() {
      for (const l of listeners) l();
    },
    listenerCount: () => listeners.length,
  };
};

describe("requestDeadline", () => {
  it("aborts once the time is up", () => {
    vi.useFakeTimers();
    try {
      const res = fakeRes();
      const { signal } = requestDeadline(res, 12_000);
      expect(signal.aborted).toBe(false);
      // One millisecond short, so an off-by-one in the wrong direction fails.
      vi.advanceTimersByTime(11_999);
      expect(signal.aborted).toBe(false);
      vi.advanceTimersByTime(2);
      expect(signal.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("aborts when the client goes away, before the time is up", () => {
    vi.useFakeTimers();
    try {
      const res = fakeRes();
      const { signal } = requestDeadline(res, 12_000);
      res.close();
      expect(signal.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  /**
   * WHICH END FIRED, because the caller has to answer that and could not.
   *
   * A timeout is a bounded wait on a third party: it belongs in the response and
   * in the log. A client going away is ordinary navigation, and it belongs in
   * neither. Before this the route saw only a bare abort, classified it as a
   * server fault, and every PM who left a report while the lookup was running
   * wrote an ERROR line plus a doomed write to a closed socket. On a jobsite
   * connection that is most of them, in the log that is the only place the
   * delivery pipeline's real faults surface.
   */
  it("reports a timeout as expired and not as the client leaving", () => {
    vi.useFakeTimers();
    try {
      const d = requestDeadline(fakeRes(), 12_000);
      expect(d.expired()).toBe(false);
      expect(d.clientGone()).toBe(false);
      vi.advanceTimersByTime(12_001);
      expect(d.expired()).toBe(true);
      expect(d.clientGone()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reports the client leaving as clientGone and not as expired", () => {
    const res = fakeRes();
    const d = requestDeadline(res, 12_000);
    res.close();
    expect(d.clientGone()).toBe(true);
    expect(d.expired()).toBe(false);
    d.done();
  });

  it("does not call a finished response's close event a disconnect", () => {
    const res = fakeRes();
    const d = requestDeadline(res, 12_000);
    // The ordinary success path: the work finishes, then the response ends and
    // fires the same `close` event a real disconnect does. Treating that as a
    // disconnect would suppress the log line on every successful request.
    d.done();
    res.close();
    expect(d.clientGone()).toBe(false);
    expect(d.expired()).toBe(false);
  });

  it("registers exactly one close listener", () => {
    const res = fakeRes();
    requestDeadline(res, 1_000);
    // A route that called this per attempt would accumulate listeners on one
    // response, which node warns about at ten and which leaks the controller.
    expect(res.listenerCount()).toBe(1);
  });

  it("stops the timer when the work finishes first", () => {
    vi.useFakeTimers();
    try {
      const res = fakeRes();
      const { signal, done } = requestDeadline(res, 12_000);
      done();
      vi.advanceTimersByTime(60_000);
      // NOT aborted: the work was over, so the deadline has nothing to say.
      // Without `done` clearing it, the controller stays referenced by a pending
      // timer for the whole budget after every single request.
      expect(signal.aborted).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});

/**
 * The verdict, driven directly, because the route's branches cannot be.
 *
 * Two of the five outcomes are structurally untestable through supertest: the
 * timer needs fake timers, which freeze the sockets supertest depends on, and
 * the abandoned branch deliberately writes NO response, so the request hangs and
 * the test times out rather than failing. A first attempt spied on this module's
 * namespace from the route test to force each verdict; ESM namespace spying
 * leaked and hung every test after it, which is worse than no test.
 */
describe("classifyDeadlineFailure", () => {
  const deadline = (
    over: { expired?: boolean; clientGone?: boolean } = {},
  ) => ({
    expired: () => over.expired ?? false,
    clientGone: () => over.clientGone ?? false,
  });
  const upstream = (e: unknown) => e === "UPSTREAM" || e === "PERMANENT";
  const unusable = (e: unknown) => e === "PERMANENT";

  it("calls an abandoned request abandoned, ahead of everything else", () => {
    // FIRST, and the order is the point: it is the only outcome with no
    // response to write, so checking it later means a doomed write to a closed
    // socket and an error line for ordinary navigation.
    expect(
      classifyDeadlineFailure(
        "UPSTREAM",
        deadline({ clientGone: true, expired: true }),
        upstream,
        unusable,
      ),
    ).toBe("abandoned");
  });

  it("calls our own timer a timeout, not a server fault", () => {
    // An abort carries no reason, so without this it was indistinguishable from
    // a server fault and a hung third party answered 500.
    expect(
      classifyDeadlineFailure(
        "whatever",
        deadline({ expired: true }),
        upstream,
        unusable,
      ),
    ).toBe("timeout");
  });

  it("calls an unusable stored value unusable, not an upstream failure", () => {
    // Reported THROUGH the third party's error type and still not its fault, so
    // the order between these two matters.
    expect(
      classifyDeadlineFailure("PERMANENT", deadline(), upstream, unusable),
    ).toBe("unusable");
  });

  it("calls a third-party failure upstream", () => {
    expect(
      classifyDeadlineFailure("UPSTREAM", deadline(), upstream, unusable),
    ).toBe("upstream");
  });

  it("calls anything else ours", () => {
    // The database, most likely. Before the split this was reported as the third
    // party being unavailable, and those are different retry decisions.
    expect(
      classifyDeadlineFailure(
        new Error("connection terminated"),
        deadline(),
        upstream,
        unusable,
      ),
    ).toBe("server");
  });
});
