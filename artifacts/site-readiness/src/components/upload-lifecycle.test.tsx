import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, act, waitFor } from "@testing-library/react";
import { UploadLifecycle, getWakeLockHeld } from "./upload-lifecycle";
import {
  beginUpload,
  settleUpload,
  clearUploadActivity,
} from "@/lib/upload-activity";

const started = (uploadId = 1) => ({
  uploadId,
  ownerId: 7,
  fileName: "walkthrough.mp4",
  projectLabel: "Willow Creek",
  startedAt: 1000,
});

/**
 * Did the browser get told to ask before leaving?
 *
 * A REAL EVENT, read through `defaultPrevented`, never a spy on
 * `addEventListener`. Asserting the listener was registered proves the wiring
 * and not the behaviour: a handler that registers and then declines to prevent
 * the default passes that assertion while shipping no dialog at all.
 * `report-editors.test.tsx` established this instrument for the editor guard.
 */
function unloadIsGuarded(): boolean {
  const event = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(event);
  return event.defaultPrevented;
}

/**
 * Did the handler call `preventDefault` ITSELF?
 *
 * Separate from `unloadIsGuarded` because the two cannot be told apart by
 * `defaultPrevented` alone: assigning `returnValue` also cancels the event, so
 * a handler that set only `returnValue` passes that check while shipping no
 * dialog in Chrome. Both lines are load bearing and each covers a different
 * half of the fleet, so each needs its own assertion. A mutation battery
 * proved the point: deleting `preventDefault()` left every other test green.
 */
function unloadPreventDefaultCalled(): boolean {
  const event = new Event("beforeunload", { cancelable: true });
  const spy = vi.spyOn(event, "preventDefault");
  window.dispatchEvent(event);
  return spy.mock.calls.length > 0;
}

type FakeSentinel = {
  release: ReturnType<typeof vi.fn>;
  addEventListener: (type: "release", listener: () => void) => void;
  removeEventListener: (type: "release", listener: () => void) => void;
  fireRelease: () => void;
};

function fakeSentinel(): FakeSentinel {
  const listeners = new Set<() => void>();
  return {
    release: vi.fn(() => Promise.resolve()),
    addEventListener: (_type, listener) => listeners.add(listener),
    removeEventListener: (_type, listener) => listeners.delete(listener),
    fireRelease: () => listeners.forEach((listener) => listener()),
  };
}

function stubWakeLock(request: () => Promise<unknown>) {
  Object.defineProperty(navigator, "wakeLock", {
    value: { request },
    configurable: true,
  });
}

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(document, "visibilityState", {
    value: state,
    configurable: true,
  });
  document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
  setVisibility("visible");
});

afterEach(() => {
  Reflect.deleteProperty(navigator, "wakeLock");
});

describe("the confirmation before leaving the page", () => {
  it("does NOT ask while nothing is uploading, which is the control", () => {
    // First, and deliberately. Without it the positive assertion below passes
    // against a guard that is armed permanently, which would put a dialog in
    // front of every ordinary reload of the dashboard.
    render(<UploadLifecycle />);
    expect(unloadIsGuarded()).toBe(false);
  });

  it("asks once a walkthrough is going out", () => {
    render(<UploadLifecycle />);
    act(() => beginUpload(started()));
    expect(unloadIsGuarded()).toBe(true);
  });

  it("cancels the event itself, which is what Chrome needs", () => {
    render(<UploadLifecycle />);
    expect(unloadPreventDefaultCalled()).toBe(false);
    act(() => beginUpload(started()));
    expect(unloadPreventDefaultCalled()).toBe(true);
  });

  it("stops asking once the upload settles", () => {
    render(<UploadLifecycle />);
    act(() => beginUpload(started()));
    act(() =>
      settleUpload(1, {
        kind: "accepted",
        duplicate: false,
        jobId: 9,
        status: "queued",
      }),
    );
    expect(unloadIsGuarded()).toBe(false);
  });

  it("STILL asks after the dashboard has unmounted and remounted", async () => {
    // The regression this component exists for. The guard used to be armed on
    // the upload hook's own `isBusy`, which is component state: navigating away
    // and back hands the returning screen a fresh idle hook while the previous
    // attempt is still on the wire. The project manager was then on the one
    // screen that says "still uploading", tapped reload, and nothing asked.
    const { unmount } = render(<UploadLifecycle />);
    act(() => beginUpload(started()));

    unmount();
    render(<UploadLifecycle />);

    await waitFor(() => expect(unloadIsGuarded()).toBe(true));
  });

  it("asks for an upload that was already in flight when it mounted", () => {
    // Mount order is not guaranteed against a restored session, so the initial
    // state is read rather than waited for.
    act(() => beginUpload(started()));
    render(<UploadLifecycle />);
    expect(unloadIsGuarded()).toBe(true);
  });

  it("stops asking when a sign out drops the upload record", () => {
    render(<UploadLifecycle />);
    act(() => beginUpload(started()));
    act(() => clearUploadActivity());
    expect(unloadIsGuarded()).toBe(false);
  });
});

describe("the screen wake lock", () => {
  it("is not held while nothing is uploading, which is the control", () => {
    stubWakeLock(() => Promise.resolve(fakeSentinel()));
    render(<UploadLifecycle />);
    expect(getWakeLockHeld()).toBe(false);
  });

  it("is held once a walkthrough is going out", async () => {
    stubWakeLock(() => Promise.resolve(fakeSentinel()));
    render(<UploadLifecycle />);
    act(() => beginUpload(started()));
    await waitFor(() => expect(getWakeLockHeld()).toBe(true));
  });

  it("is NOT claimed when the browser has no wake lock at all", async () => {
    // Several browsers still lack it. The screen must say nothing rather than
    // promise something the system never agreed to.
    render(<UploadLifecycle />);
    act(() => beginUpload(started()));
    await Promise.resolve();
    expect(getWakeLockHeld()).toBe(false);
  });

  it("is NOT claimed when the request is refused", async () => {
    // A low battery rejects outright.
    stubWakeLock(() => Promise.reject(new Error("denied")));
    render(<UploadLifecycle />);
    act(() => beginUpload(started()));
    await Promise.resolve();
    expect(getWakeLockHeld()).toBe(false);
  });

  it("stops claiming when the system takes the lock back on its own", async () => {
    // The sentinel announces this through its own `release` event, and it can
    // fire for reasons that are nothing to do with visibility. Reading the flag
    // off "we asked for one" instead of off the sentinel leaves the screen
    // promising to stay awake while it is already dimming.
    const sentinel = fakeSentinel();
    stubWakeLock(() => Promise.resolve(sentinel));
    render(<UploadLifecycle />);
    act(() => beginUpload(started()));
    await waitFor(() => expect(getWakeLockHeld()).toBe(true));

    act(() => sentinel.fireRelease());
    expect(getWakeLockHeld()).toBe(false);
  });

  it("re-acquires when the page becomes visible again", async () => {
    // The system releases the lock whenever the page hides, which is exactly
    // the app switch this card is about. Coming back has to restore it.
    const sentinels = [fakeSentinel(), fakeSentinel()];
    let issued = 0;
    stubWakeLock(() => Promise.resolve(sentinels[issued++]));
    render(<UploadLifecycle />);
    act(() => beginUpload(started()));
    await waitFor(() => expect(getWakeLockHeld()).toBe(true));

    act(() => setVisibility("hidden"));
    await waitFor(() => expect(getWakeLockHeld()).toBe(false));

    act(() => setVisibility("visible"));
    await waitFor(() => expect(getWakeLockHeld()).toBe(true));
    expect(issued).toBe(2);
  });

  it("releases a sentinel that arrives after the upload finished", async () => {
    // The request is asynchronous, so it can resolve after the settle. Without
    // the epoch fence that sentinel is held for the rest of the session with
    // nothing tracking it, and the phone never sleeps again.
    const sentinel = fakeSentinel();
    let resolveRequest: (value: unknown) => void = () => {};
    stubWakeLock(
      () =>
        new Promise((resolve) => {
          resolveRequest = resolve;
        }),
    );
    render(<UploadLifecycle />);
    act(() => beginUpload(started()));
    act(() => settleUpload(1, { kind: "failed" }));

    await act(async () => {
      resolveRequest(sentinel);
      await Promise.resolve();
    });

    expect(getWakeLockHeld()).toBe(false);
    expect(sentinel.release).toHaveBeenCalled();
  });

  it("does not claim a lock whose request resolved while the page was hidden", async () => {
    // Hiding while a request is pending used to leave the epoch untouched,
    // because the drop path returned early with no sentinel to let go of. The
    // request then resolved, passed the fence, and painted "your screen will
    // stay on" over a page the system had already stopped keeping awake.
    const sentinel = fakeSentinel();
    let resolveRequest: (value: unknown) => void = () => {};
    stubWakeLock(
      () =>
        new Promise((resolve) => {
          resolveRequest = resolve;
        }),
    );
    render(<UploadLifecycle />);
    act(() => beginUpload(started()));

    act(() => setVisibility("hidden"));
    await act(async () => {
      resolveRequest(sentinel);
      await Promise.resolve();
    });

    expect(getWakeLockHeld()).toBe(false);
    expect(sentinel.release).toHaveBeenCalled();
  });

  it("ignores a stale sentinel's release event", async () => {
    // One shared release callback let an old sentinel's event clear the flag
    // for a newer one that really was held, so the screen stopped claiming a
    // lock it still had.
    const first = fakeSentinel();
    const second = fakeSentinel();
    const queue = [first, second];
    stubWakeLock(() => Promise.resolve(queue.shift()));
    render(<UploadLifecycle />);
    act(() => beginUpload(started()));
    await waitFor(() => expect(getWakeLockHeld()).toBe(true));

    act(() => setVisibility("hidden"));
    act(() => setVisibility("visible"));
    await waitFor(() => expect(getWakeLockHeld()).toBe(true));

    // The first sentinel is long gone; its late event must change nothing.
    act(() => first.fireRelease());
    expect(getWakeLockHeld()).toBe(true);
  });

  it("releases the lock when the upload settles", async () => {
    const sentinel = fakeSentinel();
    stubWakeLock(() => Promise.resolve(sentinel));
    render(<UploadLifecycle />);
    act(() => beginUpload(started()));
    await waitFor(() => expect(getWakeLockHeld()).toBe(true));

    act(() =>
      settleUpload(1, {
        kind: "accepted",
        duplicate: false,
        jobId: 9,
        status: "queued",
      }),
    );
    await waitFor(() => expect(getWakeLockHeld()).toBe(false));
    expect(sentinel.release).toHaveBeenCalled();
  });
});
