import { describe, it, expect, vi } from "vitest";
import { requestDeadline } from "./request-deadline";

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
