/**
 * Ask the system to keep the screen awake, and treat failure as normal.
 *
 * Lifted out of `compression-lab.tsx`, which had the only copy, so the upload
 * screen can hold one too. WHAT IS SHARED IS THIS FUNCTION AND NOTHING ELSE:
 * the lab awaits it inside a run and releases when that run ends, so the lock's
 * lifetime there is the run's rather than the component's. Handing that page a
 * React hook with component lifetime would leave a jobsite phone's screen on
 * after the encode finished, and the lab deliberately pauses while hidden,
 * which a re-acquiring hook would undo.
 *
 * WHAT IT DOES NOT BUY, because the name oversells it: nothing against the
 * power button, nothing against an app switch, and nothing once the page is
 * hidden, since the system takes the lock back at that moment. What it defers
 * is the idle auto-lock while somebody is actually looking at the screen.
 */

/** The parts of the sentinel this app uses. Narrower than the DOM lib's. */
export type WakeLockSentinelLike = {
  release(): Promise<void>;
  addEventListener(type: "release", listener: () => void): void;
  removeEventListener(type: "release", listener: () => void): void;
};

type WakeLockCapableNavigator = Navigator & {
  wakeLock?: {
    request(type: "screen"): Promise<WakeLockSentinelLike>;
  };
};

/**
 * A sentinel, or null when this browser has no wake lock or refused to give
 * one.
 *
 * NULL IS AN ORDINARY ANSWER, not an error. Safari gained this late, several
 * browsers still lack it, and a request is rejected outright on a low battery
 * or outside a secure context. Every caller has to work without one, which is
 * why the failure is a value rather than a throw.
 */
export async function requestWakeLock(): Promise<WakeLockSentinelLike | null> {
  const nav = navigator as WakeLockCapableNavigator;
  try {
    if (!nav.wakeLock) return null;
    return await nav.wakeLock.request("screen");
  } catch {
    return null;
  }
}

/**
 * Let go of a sentinel without caring whether letting go worked.
 *
 * `release()` rejects if the system already took the lock back, which is the
 * common case rather than an exceptional one: it happens on every page hide.
 */
export function releaseWakeLock(sentinel: WakeLockSentinelLike): void {
  void sentinel.release().catch(() => {});
}
